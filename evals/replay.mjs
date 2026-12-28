#!/usr/bin/env node
// Turn one replay point into a local case under evals/cases-local/<id> (gitignored).
//
//   node evals/replay.mjs --id draft-terse --source ~/.claude/projects/.../x.jsonl --line 136 \
//     --judge "PASS only if ..." [--model claude-opus-5-5]
//
// Then edit cases-local/<id>/check.mjs to add deterministic checks, and run:
//   node evals/run.mjs --case <id> --trials 3
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { evalsDir } from "./lib/sandbox.mjs";

const { values: opts } = parseArgs({
  options: {
    id: { type: "string" },
    source: { type: "string" },
    line: { type: "string" },
    judge: { type: "string" },
    model: { type: "string" },
    title: { type: "string" },
  },
});
if (!opts.id || !opts.source || !opts.line) {
  console.error("usage: node evals/replay.mjs --id ID --source TRANSCRIPT.jsonl --line N [--judge RUBRIC] [--model M]");
  process.exit(2);
}
const lines = readFileSync(opts.source, "utf8").split("\n");
const line = Number(opts.line);
const record = JSON.parse(lines[line]);
if (record.type !== "user") throw new Error(`line ${line} is a ${record.type} record; pass the user message the failing turn answered`);
// Default to the model the original session used at that point.
let model = opts.model;
for (const raw of lines.slice(0, line + 40)) {
  if (!model && raw.startsWith('{"type":"api-request"')) model = JSON.parse(raw).params?.model;
}
const dir = join(evalsDir, "cases-local", `replay-${opts.id}`);
mkdirSync(dir, { recursive: true });
writeFileSync(
  join(dir, "case.json"),
  `${JSON.stringify(
    {
      title: opts.title ?? `Replay of ${opts.source.split("/").at(-1)} at line ${line}`,
      replay: { source: opts.source, line },
      ...(model ? { model } : {}),
      mcp: { "t3-code": { tools: "all" } },
      timeoutSec: 500,
      ...(opts.judge ? { judge: opts.judge } : {}),
    },
    null,
    2,
  )}\n`,
);
writeFileSync(join(dir, "check.mjs"), "// Deterministic checks on ctx.final / ctx.calls; the judge rubric in case.json runs too.\nexport default (ctx) => ({\n  \"replied\": ctx.final.trim().length > 0,\n});\n");
console.log(`wrote ${dir}`);
