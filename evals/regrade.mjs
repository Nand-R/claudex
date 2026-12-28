#!/usr/bin/env node
// Re-run deterministic checks on saved trials (no new Claude runs), e.g. after fixing a grader.
// Judge verdicts are kept from the original run.
//
//   node evals/regrade.mjs evals/results/<run> [more runs...]
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { evalsDir } from "./lib/sandbox.mjs";
import { gradingContext } from "./lib/transcript.mjs";

const caseDirOf = Object.fromEntries(
  ["cases", "cases-local"]
    .map((d) => join(evalsDir, d))
    .filter(existsSync)
    .flatMap((root) => readdirSync(root).map((d) => [d, join(root, d)])),
);

for (const runDir of process.argv.slice(2)) {
  const file = join(runDir, "results.json");
  if (!existsSync(file)) continue;
  const run = JSON.parse(readFileSync(file, "utf8"));
  for (const result of run.results) {
    if (!result.runDir || result.error) continue;
    const caseDir = caseDirOf[result.case];
    const caseDef = JSON.parse(readFileSync(join(caseDir, "case.json"), "utf8"));
    const turns = readdirSync(result.runDir)
      .filter((f) => /^turn\d+\.jsonl$/.test(f))
      .sort((a, b) => parseInt(a.slice(4)) - parseInt(b.slice(4)))
      .map((f) => ({ events: readFileSync(join(result.runDir, f), "utf8").split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l)) }));
    const ws = existsSync(join(result.runDir, "ws")) ? join(result.runDir, "ws") : JSON.parse(readFileSync(caseDef.replay.source, "utf8").split("\n")[caseDef.replay.line]).cwd;
    const ctx = gradingContext({ turns, ws, mcpLog: join(result.runDir, "mcp-calls.jsonl"), home: join(result.runDir, "home"), base: result.base ?? fixtureCommit(ws) });
    const { default: check } = await import(`${pathToFileURL(join(caseDir, "check.mjs")).href}?t=${Date.now()}`);
    const out = await check(ctx, { caseDef, caseDir, box: { ws, runDir: result.runDir } });
    const checks = (Array.isArray(out) ? out : Object.entries(out).map(([name, v]) => (typeof v === "object" ? { name, ...v } : { name, pass: v }))).map((c) => ({ name: c.name, pass: Boolean(c.pass), detail: c.detail ?? "" }));
    const judge = result.checks?.find((c) => c.name === "judge");
    if (judge) checks.push(judge);
    const before = result.pass;
    Object.assign(result, { checks, pass: checks.every((c) => c.pass), score: checks.filter((c) => c.pass).length / checks.length, regraded: true });
    writeFileSync(join(result.runDir, "result.json"), JSON.stringify(result, null, 2));
    if (before !== result.pass) console.log(`${result.case} [${result.variant} #${result.trial}]: ${before ? "PASS" : "FAIL"} -> ${result.pass ? "PASS" : "FAIL"}`);
  }
  writeFileSync(file, JSON.stringify(run, null, 2));
}

function fixtureCommit(ws) {
  try {
    return execFileSync("git", ["rev-list", "--max-parents=0", "HEAD"], { cwd: ws, encoding: "utf8" }).trim().split("\n")[0];
  } catch {
    return null;
  }
}
