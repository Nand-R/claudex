import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { applyOverlay, prepareReplay } from "../evals/lib/sandbox.mjs";
import { gradingContext } from "../evals/lib/transcript.mjs";

const stub = fileURLToPath(new URL("../evals/lib/stub-mcp.mjs", import.meta.url));

function tree(files) {
  const root = mkdtempSync(join(tmpdir(), "evals-"));
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(root, rel, ".."), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  return root;
}

test("overlay replaces, appends, deletes and edits", () => {
  const target = tree({
    "home/.claude/CLAUDE.md": "base rules\n",
    "home/.claude/skills/old/SKILL.md": "old",
    "system/append.md": "Call tools by name.",
    "mcp/t3-code.json": JSON.stringify({ name: "t3-code", tools: [{ name: "wait", description: "Waits for ids." }] }),
  });
  const overlay = tree({
    "home/.claude/CLAUDE.md.append": "extra rule\n",
    "home/.claude/skills/old.delete": "",
    "home/.claude/skills/new/SKILL.md": "new",
    "edits.json": JSON.stringify([
      { file: "system/append.md", old: "by name", new: "by exact name" },
      { mcp: "t3-code", tool: "wait", old: "ids", new: "task ids returned by this server" },
    ]),
  });
  applyOverlay(overlay, target);
  assert.equal(readFileSync(join(target, "home/.claude/CLAUDE.md"), "utf8"), "base rules\n\nextra rule\n");
  assert.equal(readFileSync(join(target, "home/.claude/skills/new/SKILL.md"), "utf8"), "new");
  assert.throws(() => readFileSync(join(target, "home/.claude/skills/old/SKILL.md")));
  assert.equal(readFileSync(join(target, "system/append.md"), "utf8"), "Call tools by exact name.");
  const spec = JSON.parse(readFileSync(join(target, "mcp/t3-code.json"), "utf8"));
  assert.equal(spec.tools[0].description, "Waits for task ids returned by this server.");
});

test("overlay edit fails loudly when the snapshot drifted", () => {
  const target = tree({ "system/append.md": "text" });
  const overlay = tree({ "edits.json": JSON.stringify([{ file: "system/append.md", old: "missing", new: "x" }]) });
  assert.throws(() => applyOverlay(overlay, target), /expected 1 match, found 0/);
});

test("stub MCP serves tools, matches canned responses and logs calls", async () => {
  const dir = mkdtempSync(join(tmpdir(), "evals-stub-"));
  const spec = join(dir, "spec.json");
  const log = join(dir, "log.jsonl");
  writeFileSync(
    spec,
    JSON.stringify({
      name: "t3-code",
      tools: [{ name: "task_status", description: "d", inputSchema: { type: "object" }, _meta: { "anthropic/alwaysLoad": true } }],
      responses: { task_status: [{ when: { taskId: "^task-1$" }, json: { state: "running" } }, { error: "task_not_found" }] },
    }),
  );
  writeFileSync(log, "");
  const child = spawn(process.execPath, [stub, spec, log], { stdio: ["pipe", "pipe", "inherit"] });
  const replies = [];
  child.stdout.on("data", (d) => replies.push(...String(d).trim().split("\n").map((l) => JSON.parse(l))));
  const send = (msg) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
  send({ id: 1, method: "tools/list" });
  send({ id: 2, method: "tools/call", params: { name: "task_status", arguments: { taskId: "task-1" } } });
  send({ id: 3, method: "tools/call", params: { name: "task_status", arguments: { taskId: "b123" } } });
  send({ id: 4, method: "tools/call", params: { name: "nope", arguments: {} } });
  while (replies.length < 4) await new Promise((r) => setTimeout(r, 20));
  child.kill();
  const byId = Object.fromEntries(replies.map((r) => [r.id, r.result]));
  assert.equal(byId[1].tools[0]._meta["anthropic/alwaysLoad"], true);
  assert.equal(byId[2].content[0].text, '{"state":"running"}');
  assert.equal(byId[3].isError, true);
  assert.equal(byId[4].isError, true);
  const calls = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(calls.map((c) => [c.tool, c.n]), [["task_status", 1], ["task_status", 2], ["nope", 1]]);
});

test("grading context pairs tool calls with results across turns", () => {
  const ws = mkdtempSync(join(tmpdir(), "evals-ws-"));
  writeFileSync(join(ws, "a.txt"), "hello");
  const turn = (id, name, input, result, isError, final) => ({
    events: [
      { type: "assistant", message: { content: [{ type: "text", text: "working" }, { type: "tool_use", id, name, input }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: result, is_error: isError }] } },
      { type: "assistant", parent_tool_use_id: "sub", message: { content: [{ type: "tool_use", id: "x", name: "Ignored" }] } },
      { type: "result", result: final },
    ],
  });
  const ctx = gradingContext({
    turns: [turn("1", "Bash", { command: "ls" }, "a.txt", false, "done"), turn("2", "mcp__t3-code__task_status", {}, [{ type: "text", text: "nf" }], true, "bye")],
    ws,
    mcpLog: join(ws, "missing.jsonl"),
    home: ws,
  });
  assert.equal(ctx.calls.length, 2);
  assert.equal(ctx.bash()[0].command, "ls");
  assert.equal(ctx.callsTo(/task_status$/)[0].isError, true);
  assert.equal(ctx.callsTo(/task_status$/)[0].content, "nf");
  assert.equal(ctx.final, "bye");
  assert.match(ctx.allText, /working[\s\S]*done[\s\S]*bye/);
  assert.equal(ctx.file("a.txt"), "hello");
  assert.equal(ctx.file("b.txt"), null);
});

test("replay copies the transcript prefix under a new session id", () => {
  const dir = mkdtempSync(join(tmpdir(), "evals-replay-"));
  const old = "11111111-1111-1111-1111-111111111111";
  const rec = (type, content) => JSON.stringify({ type, sessionId: old, cwd: "/nonexistent/worktree", message: { role: type, content } });
  const source = join(dir, "src.jsonl");
  writeFileSync(source, [rec("user", "first ask"), rec("assistant", [{ type: "text", text: "answer" }]), rec("user", "the ask the bad turn answered"), rec("assistant", [{ type: "text", text: "bad" }])].join("\n"));
  const home = join(dir, "home");
  const replay = prepareReplay({ source, line: 2 }, home, dir);
  assert.equal(replay.prompt, "the ask the bad turn answered");
  assert.equal(replay.readOnly, false, "missing worktree falls back to a sandbox dir");
  assert.equal(replay.cwd, join(dir, "ws"));
  const copied = readFileSync(join(home, ".claude/projects", replay.cwd.replace(/[^a-zA-Z0-9]/g, "-"), `${replay.sessionId}.jsonl`), "utf8");
  assert.equal(copied.trim().split("\n").length, 2);
  assert.ok(!copied.includes(old) && copied.includes(replay.sessionId));
  assert.throws(() => prepareReplay({ source, line: 1 }, home, dir), /not a user message/);
});
