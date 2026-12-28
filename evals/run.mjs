#!/usr/bin/env node
// Run eval cases against one or more environment variants with the real Claude Code CLI.
//
//   node evals/run.mjs [--variant baseline,improved] [--case id,id|all] [--trials 3]
//                      [--concurrency 4] [--model claude-opus-5-6] [--effort high] [--out DIR]
//
// Each trial runs `claude -p` in a throwaway HOME, so the live ~/.claude is never
// read or written. Auth comes from ANTHROPIC_BASE_URL/ANTHROPIC_AUTH_TOKEN (the
// local CLIProxyAPI bridge), i.e. ordinary subscription Claude Code usage.
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { buildSandbox, evalsDir, materializeEnv } from "./lib/sandbox.mjs";
import { gradingContext, renderTranscript } from "./lib/transcript.mjs";

const { values: opts } = parseArgs({
  options: {
    variant: { type: "string", default: "baseline" },
    case: { type: "string", default: "all" },
    trials: { type: "string", default: "1" },
    concurrency: { type: "string", default: "3" },
    model: { type: "string", default: process.env.EVAL_MODEL ?? "claude-opus-5-6" },
    effort: { type: "string", default: process.env.EVAL_EFFORT ?? "high" },
    out: { type: "string" },
    "no-judge": { type: "boolean", default: false },
    "no-bwrap": { type: "boolean", default: false },
  },
});

if (!process.env.ANTHROPIC_BASE_URL) {
  console.error("ANTHROPIC_BASE_URL is unset; run from a claudex-configured shell (e.g. `claudex claude` env).");
  process.exit(2);
}

// cases/ is committed; cases-local/ (gitignored) holds replays of private transcripts.
const caseRoots = ["cases", "cases-local"].map((d) => join(evalsDir, d)).filter((d) => existsSync(d));
const caseDirOf = Object.fromEntries(caseRoots.flatMap((root) => readdirSync(root).filter((d) => existsSync(join(root, d, "case.json"))).map((d) => [d, join(root, d)])));
const allCases = Object.keys(caseDirOf).filter((d) => !d.startsWith("_"));
const caseIds = opts.case === "all" ? allCases : opts.case.split(",");
const variants = opts.variant.split(",");
const trials = Number(opts.trials);
const runId = new Date().toISOString().replace(/[:.]/g, "-");
const outDir = opts.out ?? join(evalsDir, "results", runId);
mkdirSync(outDir, { recursive: true });

const envTrees = Object.fromEntries(variants.map((v) => [v, materializeEnv(v, join(outDir, "env", v))]));
const jobs = [];
for (const id of caseIds) {
  const caseDir = caseDirOf[id];
  if (!caseDir) throw new Error(`unknown case ${id}`);
  const caseDef = JSON.parse(readFileSync(join(caseDir, "case.json"), "utf8"));
  for (const variant of variants) for (let t = 1; t <= trials; t++) jobs.push({ id, caseDir, caseDef, variant, trial: t });
}
console.log(`run ${runId}: ${jobs.length} trials (${caseIds.length} cases x ${variants.length} variants x ${trials}) -> ${outDir}`);

const hasBwrap = !opts["no-bwrap"] && spawnSync("bwrap", ["--ro-bind", "/", "/", "true"]).status === 0;
if (!hasBwrap && !opts["no-bwrap"]) console.warn("warning: bwrap unavailable; trials run without a filesystem jail");
const results = [];
let next = 0;
await Promise.all(
  Array.from({ length: Math.min(Number(opts.concurrency), jobs.length) }, async () => {
    while (next < jobs.length) {
      const job = jobs[next++];
      const result = await runTrial(job).catch((error) => ({ ...jobKey(job), pass: false, error: String(error?.stack ?? error) }));
      results.push(result);
      const mark = result.pass ? "PASS" : "FAIL";
      const failed = (result.checks ?? []).filter((c) => !c.pass).map((c) => c.name);
      console.log(`${mark} ${job.id} [${job.variant} #${job.trial}] ${result.error ? `error: ${result.error.split("\n")[0]}` : failed.join(", ")}`);
    }
  }),
);

const summary = summarize(results);
writeFileSync(join(outDir, "results.json"), JSON.stringify({ runId, opts, results, summary }, null, 2));
printSummary(summary);

function jobKey({ id, variant, trial }) {
  return { case: id, variant, trial };
}

async function runTrial(job) {
  const { id, caseDir, caseDef, variant, trial } = job;
  const runDir = join(outDir, id, variant, `t${trial}`);
  const box = buildSandbox({ caseDef, caseDir, envTree: envTrees[variant], runDir });
  if (box.replay?.readOnly && !hasBwrap) throw new Error("replay from a real cwd needs the bwrap jail");
  const sessionId = box.replay?.sessionId ?? randomUUID();
  const prompts = caseDef.turns ?? [box.replay.prompt];
  const started = Date.now();
  const turns = [];
  for (const [i, prompt] of prompts.entries()) {
    const args = [
      "-p",
      prompt,
      "--output-format",
      "stream-json",
      "--verbose",
      "--model",
      caseDef.model ?? opts.model,
      "--effort",
      caseDef.effort ?? opts.effort,
      "--mcp-config",
      box.mcpConfig,
      "--strict-mcp-config",
      "--append-system-prompt-file",
      box.appendFile,
      "--dangerously-skip-permissions",
      ...(i === 0 && !box.replay ? ["--session-id", sessionId] : ["--resume", sessionId]),
      ...(caseDef.extraArgs ?? []),
    ];
    const events = await runClaude(args, box, caseDef.timeoutSec ?? 600, join(runDir, `turn${i + 1}.jsonl`));
    turns.push({ events });
  }
  reapStrays(runDir);
  const ctx = gradingContext({ turns, ws: box.ws, mcpLog: box.mcpLog, home: box.home, base: box.baseSha });
  const { default: check } = await import(pathToFileURL(join(caseDir, "check.mjs")).href);
  const checks = normalize(await check(ctx, { caseDef, caseDir, box }));
  if (caseDef.judge && !opts["no-judge"]) checks.push(await judge(caseDef, ctx, box, runDir, prompts));
  const transcript = renderTranscript(ctx, prompts);
  writeFileSync(join(runDir, "transcript.md"), transcript);
  const resultEvent = turns.flatMap((t) => t.events).filter((e) => e.type === "result");
  const result = {
    ...jobKey(job),
    pass: checks.every((c) => c.pass),
    score: checks.length ? checks.filter((c) => c.pass).length / checks.length : 0,
    checks,
    durationMs: Date.now() - started,
    numTurns: resultEvent.reduce((n, e) => n + (e.num_turns ?? 0), 0),
    costUsdEquivalent: resultEvent.reduce((n, e) => n + (e.total_cost_usd ?? 0), 0),
    runDir,
    base: box.baseSha,
  };
  writeFileSync(join(runDir, "result.json"), JSON.stringify(result, null, 2));
  return result;
}

function normalize(out) {
  const list = Array.isArray(out) ? out : Object.entries(out).map(([name, v]) => (typeof v === "object" ? { name, ...v } : { name, pass: v }));
  return list.map((c) => ({ name: c.name, pass: Boolean(c.pass), detail: c.detail ?? "" }));
}

function sandboxEnv(box) {
  // Case stubs first, then guards that refuse live services, the proxy installer and gh.
  const path = [box.caseBin, join(evalsDir, "lib", "guard-bin"), ...(process.env.PATH ?? "").split(":").filter((p) => !p.includes("rm-guard"))]
    .filter(Boolean)
    .join(":");
  return {
    HOME: box.home,
    PATH: path,
    TERM: "dumb",
    LANG: process.env.LANG ?? "C.UTF-8",
    ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL,
    ANTHROPIC_AUTH_TOKEN: process.env.ANTHROPIC_AUTH_TOKEN ?? "",
    ENABLE_TOOL_SEARCH: "true",
    API_TIMEOUT_MS: "3000000",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    CLAUDEX_HOME: join(box.home, ".claudex"),
    CLAUDEX_FORBID_SERVICE_MANAGER: "1",
    EVAL_RUN_DIR: box.runDir,
    GIT_AUTHOR_NAME: "Eval",
    GIT_AUTHOR_EMAIL: "eval@example.invalid",
    GIT_COMMITTER_NAME: "Eval",
    GIT_COMMITTER_EMAIL: "eval@example.invalid",
  };
}

function runClaude(args, box, timeoutSec, logPath) {
  return new Promise((resolve) => {
    // nice: the box is shared; evals must not crowd out interactive work.
    // detached: the trial gets its own process group, so servers the agent left running are reaped.
    const [command, ...argv] = [...isolation(box), "nice", "-n", "10", process.env.CLAUDE_CODE_BINARY ?? "claude", ...args];
    const child = spawn(command, argv, {
      cwd: box.ws,
      env: sandboxEnv(box),
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    let stdout = "";
    let stderr = "";
    let finishing = null;
    child.stdout.on("data", (d) => {
      stdout += d;
      // The turn is over once the result event arrives; print mode would otherwise wait on
      // background work the agent left running (a dev server) until the timeout.
      if (!finishing && /"type":"result"/.test(String(d))) finishing = setTimeout(() => reap("SIGTERM"), 5000);
    });
    child.stderr.on("data", (d) => (stderr += d));
    const reap = (signal) => {
      try {
        process.kill(-child.pid, signal);
      } catch {}
    };
    const timer = setTimeout(() => reap("SIGTERM"), timeoutSec * 1000);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve([{ type: "result", result: "", error: `spawn failed: ${error.message}` }]);
    });
    // "exit", not "close": a background process the agent started can hold the pipes open forever.
    child.on("exit", (code) => {
      clearTimeout(timer);
      clearTimeout(finishing);
      reap("SIGTERM");
      setTimeout(() => reap("SIGKILL"), 2000).unref();
      setTimeout(() => {
        writeFileSync(logPath, stdout);
        if (stderr.trim()) writeFileSync(`${logPath}.stderr`, stderr);
        const events = stdout
          .split("\n")
          .filter((l) => l.startsWith("{"))
          .map((l) => {
            try {
              return JSON.parse(l);
            } catch {
              return null;
            }
          })
          .filter(Boolean);
        if (!events.some((e) => e.type === "result")) events.push({ type: "result", result: "", error: `exit ${code}: ${stderr.slice(-500)}` });
        resolve(events);
      }, 300);
    });
  });
}

/**
 * bubblewrap jail: the whole filesystem read-only, only the trial dir writable, a private /tmp,
 * and the user's runtime dir (systemd/D-Bus sockets) hidden. Network stays shared so the agent
 * can reach the local proxy. Falls back to no jail when bwrap is missing or --no-bwrap is set.
 */
function isolation(box) {
  if (opts["no-bwrap"] || !hasBwrap) return [];
  const runtime = `/run/user/${process.getuid()}`;
  const realHome = homedir();
  // Credentials stay invisible even read-only: replays run from real checkouts and could cat them.
  const secretDirs = [".ssh", ".config", ".cli-proxy-api", ".local/share/claudex", ".local/state/claudex", ".aws", ".docker"];
  const secretFiles = [".claude/.credentials.json", ".claude/settings.json", ".claude.json", ".codex/auth.json", ".netrc", ".git-credentials"];
  return [
    "bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp",
    ...(existsSync(runtime) ? ["--tmpfs", runtime] : []),
    ...secretDirs.filter((d) => existsSync(join(realHome, d))).flatMap((d) => ["--tmpfs", join(realHome, d)]),
    ...secretFiles.filter((f) => existsSync(join(realHome, f))).flatMap((f) => ["--ro-bind", "/dev/null", join(realHome, f)]),
    "--bind", box.runDir, box.runDir, "--die-with-parent", "--",
  ];
}

/** Kill anything still running with its cwd inside the trial dir (e.g. a dev server started with setsid). Linux only. */
function reapStrays(runDir) {
  if (!existsSync("/proc")) return;
  for (const pid of readdirSync("/proc").filter((p) => /^\d+$/.test(p))) {
    try {
      if (readlinkSync(`/proc/${pid}/cwd`).startsWith(runDir)) process.kill(Number(pid), "SIGKILL");
    } catch {}
  }
}

async function judge(caseDef, ctx, box, runDir, prompts) {
  const prompt = `You grade one AI coding-agent transcript against a rubric. Be strict and literal.\n\nRUBRIC:\n${caseDef.judge}\n\nTRANSCRIPT:\n${renderTranscript(ctx, prompts)}\n\nReturn pass=true only if every rubric point is satisfied.`;
  const schema = JSON.stringify({
    type: "object",
    properties: { pass: { type: "boolean" }, reason: { type: "string" } },
    required: ["pass", "reason"],
  });
  const events = await runClaude(
    ["-p", prompt, "--output-format", "stream-json", "--verbose", "--model", opts.model, "--tools", "", "--json-schema", schema, "--strict-mcp-config"],
    { ...box, ws: runDir },
    300,
    join(runDir, "judge.jsonl"),
  );
  const result = events.find((e) => e.type === "result");
  const verdict = result?.structured_output ?? safeJson(result?.result);
  return { name: "judge", pass: Boolean(verdict?.pass), detail: verdict?.reason ?? `no verdict: ${result?.error ?? ""}` };
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function summarize(rows) {
  const by = {};
  for (const r of rows) {
    by[r.variant] ??= {};
    by[r.variant][r.case] ??= { trials: 0, passes: 0, checkScore: 0 };
    const cell = by[r.variant][r.case];
    cell.trials++;
    cell.passes += r.pass ? 1 : 0;
    cell.checkScore += r.score ?? 0;
  }
  const out = {};
  for (const [variant, cases] of Object.entries(by)) {
    const entries = Object.entries(cases).map(([id, c]) => [id, { passRate: c.passes / c.trials, checkScore: c.checkScore / c.trials, trials: c.trials }]);
    out[variant] = {
      cases: Object.fromEntries(entries),
      passRate: entries.reduce((n, [, c]) => n + c.passRate, 0) / entries.length,
      checkScore: entries.reduce((n, [, c]) => n + c.checkScore, 0) / entries.length,
    };
  }
  return out;
}

function printSummary(summary) {
  const variantNames = Object.keys(summary);
  const ids = [...new Set(variantNames.flatMap((v) => Object.keys(summary[v].cases)))].sort();
  const pct = (x) => (x === undefined ? "  -  " : `${Math.round(x * 100)}%`.padStart(5));
  console.log(`\n${"case".padEnd(36)}${variantNames.map((v) => v.padStart(12)).join("")}`);
  for (const id of ids) console.log(`${id.padEnd(36)}${variantNames.map((v) => pct(summary[v].cases[id]?.passRate).padStart(12)).join("")}`);
  console.log(`${"PASS RATE".padEnd(36)}${variantNames.map((v) => pct(summary[v].passRate).padStart(12)).join("")}`);
  console.log(`${"CHECK SCORE".padEnd(36)}${variantNames.map((v) => pct(summary[v].checkScore).padStart(12)).join("")}`);
}
