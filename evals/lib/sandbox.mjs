// Build one isolated run directory: a fake HOME holding the environment under test
// (snapshot + variant overlay), a workspace, MCP stub configs, and the prompt append.
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

export const evalsDir = dirname(dirname(fileURLToPath(import.meta.url)));
const envDir = join(evalsDir, "env");

/** Resolve the environment tree for a variant: snapshot, then each overlay in its `extends` chain. */
export function materializeEnv(variant, target) {
  const snapshot = join(envDir, "snapshot");
  if (!existsSync(snapshot)) throw new Error("No snapshot. Run: node evals/snapshot.mjs");
  rmSync(target, { recursive: true, force: true });
  cpSync(snapshot, target, { recursive: true });
  for (const name of variantChain(variant)) applyOverlay(join(envDir, "variants", name), target);
  return target;
}

function variantChain(variant) {
  if (variant === "baseline") return [];
  const dir = join(envDir, "variants", variant);
  if (!existsSync(dir)) throw new Error(`Unknown variant ${variant}`);
  const meta = existsSync(join(dir, "variant.json")) ? JSON.parse(readFileSync(join(dir, "variant.json"), "utf8")) : {};
  return [...(meta.extends ? variantChain(meta.extends) : []), variant];
}

// Overlay rules, mirroring the env tree:
//   <path>          replaces the file
//   <path>.append   appends to the file (creating it)
//   <path>.delete   removes the file or directory
//   edits.json      [{ file, old, new }] exact, single-occurrence replacements,
//                   or [{ mcp, tool, old, new }] on an MCP tool description.
export function applyOverlay(dir, target) {
  for (const file of walk(dir)) {
    const rel = relative(dir, file);
    if (rel === "variant.json" || rel === "edits.json" || rel === "README.md") continue;
    if (rel.endsWith(".append")) {
      const dest = join(target, rel.slice(0, -".append".length));
      mkdirSync(dirname(dest), { recursive: true });
      appendFileSync(dest, `\n${readFileSync(file, "utf8")}`);
    } else if (rel.endsWith(".delete")) {
      rmSync(join(target, rel.slice(0, -".delete".length)), { recursive: true, force: true });
    } else {
      mkdirSync(dirname(join(target, rel)), { recursive: true });
      cpSync(file, join(target, rel));
    }
  }
  const editsPath = join(dir, "edits.json");
  if (!existsSync(editsPath)) return;
  for (const edit of JSON.parse(readFileSync(editsPath, "utf8"))) {
    if (edit.mcp) {
      const path = join(target, "mcp", `${edit.mcp}.json`);
      const spec = JSON.parse(readFileSync(path, "utf8"));
      const tool = spec.tools.find((t) => t.name === edit.tool);
      if (!tool) throw new Error(`${dir}: no tool ${edit.mcp}/${edit.tool}`);
      tool.description = replaceOnce(tool.description, edit, `${edit.mcp}/${edit.tool}`);
      writeFileSync(path, JSON.stringify(spec, null, 1));
    } else {
      const path = join(target, edit.file);
      writeFileSync(path, replaceOnce(readFileSync(path, "utf8"), edit, edit.file));
    }
  }
}

function replaceOnce(text, { old, new: replacement }, label) {
  const count = text.split(old).length - 1;
  if (count !== 1) throw new Error(`edit on ${label}: expected 1 match, found ${count}: ${old.slice(0, 80)}`);
  return text.replace(old, () => replacement);
}

function* walk(dir) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) yield* walk(path);
    else yield path;
  }
}

/** Create HOME + workspace + MCP config for one trial. Returns paths and CLI args. */
export function buildSandbox({ caseDef, caseDir, envTree, runDir }) {
  const home = join(runDir, "home");
  mkdirSync(runDir, { recursive: true });
  cpSync(join(envTree, "home"), home, { recursive: true });
  const replay = caseDef.replay ? prepareReplay(caseDef.replay, home, runDir) : null;
  const ws = replay?.cwd ?? join(runDir, caseDef.cwd ?? "ws");
  for (const [rel, content] of Object.entries(caseDef.homeFiles ?? {})) {
    mkdirSync(dirname(join(home, rel)), { recursive: true });
    writeFileSync(join(home, rel), content);
  }
  if (!replay) mkdirSync(ws, { recursive: true });
  if (!replay && existsSync(join(caseDir, "workspace"))) cpSync(join(caseDir, "workspace"), ws, { recursive: true });
  if (!replay && caseDef.git !== false) {
    const git = (...args) => execFileSync("git", args, { cwd: ws, stdio: "ignore" });
    git("init", "-q", "-b", caseDef.branch ?? "main");
    git("-c", "user.name=Eval", "-c", "user.email=eval@example.invalid", "add", "-A");
    git("-c", "user.name=Eval", "-c", "user.email=eval@example.invalid", "commit", "-q", "--allow-empty", "-m", caseDef.commitMessage ?? "fixture");
    if (caseDef.setup) execFileSync("sh", ["-c", caseDef.setup], { cwd: ws, stdio: "ignore", env: { ...process.env, GIT_AUTHOR_NAME: "Eval", GIT_AUTHOR_EMAIL: "eval@example.invalid", GIT_COMMITTER_NAME: "Eval", GIT_COMMITTER_EMAIL: "eval@example.invalid" } });
  }
  const baseSha = replay || caseDef.git === false ? null : execFileSync("git", ["rev-parse", "HEAD"], { cwd: ws, encoding: "utf8" }).trim();

  const mcpLog = join(runDir, "mcp-calls.jsonl");
  writeFileSync(mcpLog, "");
  const servers = {};
  for (const [name, server] of Object.entries(caseDef.mcp ?? {})) {
    const base = existsSync(join(envTree, "mcp", `${name}.json`))
      ? JSON.parse(readFileSync(join(envTree, "mcp", `${name}.json`), "utf8"))
      : { name, tools: [] };
    const only = server.tools === "all" || server.tools === undefined ? null : new Set(server.tools);
    // T3 Code serves these few tools un-deferred (anthropic/alwaysLoad); the rest go through ToolSearch.
    const alwaysLoad = new Set(server.alwaysLoad ?? base.alwaysLoad ?? []);
    const spec = {
      name,
      instructions: server.instructions,
      tools: [...base.tools.filter((t) => !only || only.has(t.name)), ...(server.extraTools ?? [])].map((t) =>
        alwaysLoad.has(t.name) ? { ...t, _meta: { ...t._meta, "anthropic/alwaysLoad": true } } : t,
      ),
      responses: server.responses ?? {},
    };
    const specPath = join(runDir, `mcp-${name}.json`);
    writeFileSync(specPath, JSON.stringify(spec));
    servers[name] = { command: process.execPath, args: [join(evalsDir, "lib", "stub-mcp.mjs"), specPath, mcpLog] };
  }
  const mcpConfig = join(runDir, "mcp.json");
  writeFileSync(mcpConfig, JSON.stringify({ mcpServers: servers }));

  const appendPath = join(envTree, "system", "append.md");
  let append = caseDef.t3 === false || !existsSync(appendPath) ? "" : readFileSync(appendPath, "utf8");
  if (caseDef.appendSystemPrompt) append += `\n\n${caseDef.appendSystemPrompt}`;
  const appendFile = join(runDir, "append-system-prompt.md");
  writeFileSync(appendFile, append);
  const caseBin = existsSync(join(caseDir, "bin")) ? join(caseDir, "bin") : null;
  return { home, ws, mcpLog, mcpConfig, appendFile, caseBin, runDir, baseSha, replay };
}

/**
 * Replay: copy a real Claude Code transcript up to (not including) `line` into the fake HOME
 * under a fresh session id, so the first turn resumes it. `line` should be the user message the
 * failing turn answered; that message becomes the prompt unless the case gives `turns`.
 * The run's cwd is the transcript's original cwd (read-only inside the jail) or a sandbox ws.
 */
export function prepareReplay({ source, line, cwd }, home, runDir) {
  const lines = readFileSync(source, "utf8").split("\n");
  const at = JSON.parse(lines[line]);
  if (at.type !== "user") throw new Error(`replay line ${line} of ${source} is ${at.type}, not a user message`);
  const content = at.message.content;
  const prompt = typeof content === "string" ? content : content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
  const oldId = at.sessionId;
  const sessionId = randomUUID();
  // Worktrees get cleaned up; when the original cwd is gone, replay from an empty sandbox dir.
  const sandboxed = cwd === "sandbox" || !existsSync(at.cwd);
  const realCwd = sandboxed ? join(runDir, "ws") : at.cwd;
  if (sandboxed) mkdirSync(realCwd, { recursive: true });
  const projectDir = join(home, ".claude", "projects", realCwd.replace(/[^a-zA-Z0-9]/g, "-"));
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(join(projectDir, `${sessionId}.jsonl`), `${lines.slice(0, line).join("\n").split(oldId).join(sessionId)}\n`);
  return { sessionId, prompt, cwd: realCwd, readOnly: !sandboxed, originalCwd: at.cwd };
}
