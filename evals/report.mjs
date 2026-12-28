#!/usr/bin/env node
// Merge result dirs into one pass-rate table (passes/trials per case and variant).
//
//   node evals/report.mjs evals/results/<run> [more runs...] [--label run=name]
import { readFileSync } from "node:fs";
import { join } from "node:path";

const dirs = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const cells = new Map();
const variants = new Set();
for (const dir of dirs) {
  const { results, opts } = JSON.parse(readFileSync(join(dir, "results.json"), "utf8"));
  for (const r of results) {
    const variant = opts.model && opts.model !== "claude-opus-5-6" ? `${r.variant}@${opts.model.replace("claude-", "")}` : r.variant;
    variants.add(variant);
    const key = `${r.case}\u0000${variant}`;
    const cell = cells.get(key) ?? { pass: 0, n: 0 };
    cell.n++;
    cell.pass += r.pass ? 1 : 0;
    cells.set(key, cell);
  }
}
const cols = [...variants].sort();
const cases = [...new Set([...cells.keys()].map((k) => k.split("\u0000")[0]))].sort();
const width = Math.max(...cases.map((c) => c.length), 8) + 2;
console.log(`${"case".padEnd(width)}${cols.map((c) => c.padStart(22)).join("")}`);
const totals = Object.fromEntries(cols.map((c) => [c, { pass: 0, n: 0 }]));
for (const id of cases) {
  const row = cols.map((c) => {
    const cell = cells.get(`${id}\u0000${c}`);
    if (!cell) return "-".padStart(22);
    totals[c].pass += cell.pass;
    totals[c].n += cell.n;
    return `${cell.pass}/${cell.n}`.padStart(22);
  });
  console.log(`${id.padEnd(width)}${row.join("")}`);
}
console.log(`${"TOTAL".padEnd(width)}${cols.map((c) => `${totals[c].pass}/${totals[c].n}`.padStart(22)).join("")}`);
