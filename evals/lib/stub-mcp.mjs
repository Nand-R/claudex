#!/usr/bin/env node
// Stub MCP server for evals. Serves recorded tool definitions, answers calls with
// canned responses, and logs every call so checks can grade tool usage.
//
//   node stub-mcp.mjs <spec.json> <log.jsonl>
//
// spec: { name, tools: [{name, description, inputSchema}], responses: { <tool>: Response | Response[] } }
// Response: { when?: { <arg>: "<regex>" }, text?: string, json?: any, error?: string, delayMs?: number }
// The first matching Response wins; a tool without one returns {"ok":true}.
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const [specPath, logPath] = process.argv.slice(2);
const spec = JSON.parse(readFileSync(specPath, "utf8"));
const counters = new Map();

createInterface({ input: process.stdin }).on("line", async (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = message;
  if (method === "initialize") {
    return reply(id, {
      protocolVersion: params?.protocolVersion ?? "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: spec.name, version: "0.0.0-eval" },
      ...(spec.instructions ? { instructions: spec.instructions } : {}),
    });
  }
  if (method === "tools/list") return reply(id, { tools: spec.tools });
  if (method === "tools/call") {
    const name = params?.name;
    const args = params?.arguments ?? {};
    const n = (counters.get(name) ?? 0) + 1;
    counters.set(name, n);
    const response = pick(spec.responses?.[name], args, n);
    appendFileSync(logPath, `${JSON.stringify({ t: Date.now(), server: spec.name, tool: name, args, n })}\n`);
    if (response?.delayMs) await new Promise((r) => setTimeout(r, response.delayMs));
    if (!spec.tools.some((tool) => tool.name === name)) {
      return reply(id, { isError: true, content: [{ type: "text", text: `Unknown tool: ${name}` }] });
    }
    if (response?.error) return reply(id, { isError: true, content: [{ type: "text", text: response.error }] });
    const text = response?.text ?? JSON.stringify(response?.json ?? { ok: true });
    return reply(id, { content: [{ type: "text", text }] });
  }
  if (id !== undefined) reply(id, {});
});

function pick(responses, args, n) {
  const list = responses === undefined ? [] : Array.isArray(responses) ? responses : [responses];
  return list.find((r) => {
    if (r.call !== undefined && r.call !== n) return false;
    return Object.entries(r.when ?? {}).every(([key, pattern]) =>
      new RegExp(pattern, "i").test(typeof args[key] === "string" ? args[key] : JSON.stringify(args[key] ?? "")),
    );
  });
}

function reply(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}
