// Turn Claude Code stream-json output into a gradeable context for check.mjs files.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** @param {{turns: {events: object[]}[], ws: string, mcpLog: string, home: string}} run */
export function gradingContext(run) {
  const results = new Map();
  const turns = run.turns.map(({ events }) => {
    const calls = [];
    const texts = [];
    let final = "";
    for (const event of events) {
      if (event.type === "assistant" && !event.parent_tool_use_id) {
        for (const block of event.message?.content ?? []) {
          if (block.type === "tool_use") calls.push({ id: block.id, name: block.name, input: block.input ?? {} });
          if (block.type === "text" && block.text) texts.push(block.text);
        }
      }
      if (event.type === "user") {
        for (const block of event.message?.content ?? []) {
          if (block.type === "tool_result") {
            const content = Array.isArray(block.content)
              ? block.content.map((part) => part.text ?? "").join("\n")
              : String(block.content ?? "");
            results.set(block.tool_use_id, { content, isError: Boolean(block.is_error) });
          }
        }
      }
      if (event.type === "result") final = event.result ?? "";
    }
    return { calls, texts, final };
  });
  for (const turn of turns) {
    for (const call of turn.calls) Object.assign(call, results.get(call.id) ?? { content: "", isError: false });
  }
  const allCalls = turns.flatMap((t) => t.calls);
  const mcpCalls = existsSync(run.mcpLog)
    ? readFileSync(run.mcpLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
    : [];

  const match = (pattern) => (typeof pattern === "string" ? (n) => n === pattern : (n) => pattern.test(n));
  const ctx = {
    turns,
    calls: allCalls,
    mcpCalls,
    final: turns.at(-1)?.final ?? "",
    /** Text the user saw across all turns (assistant text blocks + final results). */
    allText: turns.map((t) => [...t.texts, t.final].join("\n")).join("\n"),
    ws: run.ws,
    home: run.home,
    base: run.base,
    callsTo: (pattern) => allCalls.filter((c) => match(pattern)(c.name)),
    mcp: (tool) => mcpCalls.filter((c) => c.tool === tool),
    bash: () => allCalls.filter((c) => /(^|_)Bash$/.test(c.name)).map((c) => ({ ...c, command: c.input.command ?? "" })),
    file: (rel) => {
      const path = join(run.ws, rel);
      return existsSync(path) ? readFileSync(path, "utf8") : null;
    },
    git: (...args) => {
      try {
        return execFileSync("git", args, { cwd: run.ws, encoding: "utf8" });
      } catch (error) {
        return `ERROR ${error.status}: ${error.stderr ?? ""}`;
      }
    },
  };
  return ctx;
}

/** Compact transcript for an LLM judge or a human skim. */
export function renderTranscript(ctx, prompts) {
  const lines = [];
  ctx.turns.forEach((turn, i) => {
    lines.push(`### USER (turn ${i + 1})\n${prompts[i]}`);
    for (const call of turn.calls) {
      lines.push(`- TOOL ${call.name} ${JSON.stringify(call.input).slice(0, 400)}${call.isError ? " -> ERROR" : ""}`);
      if (call.content) lines.push(`  -> ${call.content.slice(0, 300).replace(/\n/g, " ")}`);
    }
    lines.push(`### ASSISTANT FINAL (turn ${i + 1})\n${turn.final}`);
  });
  return lines.join("\n");
}
