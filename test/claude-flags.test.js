import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { writeProxyConfig } from "../src/config.js";
import { claudeBinaryKey, parseFlagsCache, renderFlagsCache } from "../src/claude-flags.js";
import { resolvePaths } from "../src/paths.js";
import { atomicWrite, run, shellQuote } from "../src/util.js";
import { runClaude, writeClaudeWrapper } from "../src/wrapper.js";
import { fixtureManifest, temporaryRoot } from "../test-support/helpers.js";

const posix = { skip: process.platform === "win32" };
const bothFlags = ["--exclude-dynamic-system-prompt-sections", "--append-system-prompt"];

// A fake Claude whose --help lists `helpFlags`, logs each probe, and prints its argv as JSON.
async function fakeClaude(root, name, { helpFlags = bothFlags, helpExit = 0 } = {}) {
  const capture = join(root, "capture.mjs");
  await atomicWrite(capture, "console.log(JSON.stringify(process.argv.slice(2)));\n");
  const binary = join(root, name);
  const help = helpFlags.map((flag) => `echo '  ${flag} <value>'`).join("\n");
  await atomicWrite(
    binary,
    `#!/bin/sh\nif [ "$1" = "--help" ]; then\n  echo probe >> ${shellQuote(join(root, "probes"))}\n${help}\n  exit ${helpExit}\nfi\nexec ${shellQuote(process.execPath)} ${shellQuote(capture)} "$@"\n`,
    0o700,
  );
  return binary;
}

async function setup(t) {
  const root = await temporaryRoot(t);
  const paths = resolvePaths({ env: { CLAUDEX_HOME: root }, home: root });
  await writeProxyConfig(paths, fixtureManifest());
  await writeClaudeWrapper(paths);
  await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });
  return { root, paths };
}

async function probes(root) {
  return (await readFile(join(root, "probes"), "utf8").catch(() => "")).split("\n").filter(Boolean).length;
}

async function wrapperArgv(paths, binary, args = ["-p", "hello world"]) {
  const result = await run(paths.wrapper, args, { env: { CLAUDE_CODE_BINARY: binary } });
  return JSON.parse(result.stdout);
}

async function runClaudeArgv(paths, binary, args = ["-p", "hello world"]) {
  const previous = process.env.CLAUDE_CODE_BINARY;
  process.env.CLAUDE_CODE_BINARY = binary;
  let argv;
  const runCommand = async (command, commandArgs, options) => {
    const result = await run(command, commandArgs, { ...options, stdio: "pipe" });
    if (commandArgs[0] !== "--help") argv = JSON.parse(result.stdout);
    return result;
  };
  try {
    await runClaude(paths, args, { runCommand });
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CODE_BINARY;
    else process.env.CLAUDE_CODE_BINARY = previous;
  }
  return argv;
}

const expectedArgv = [
  "--exclude-dynamic-system-prompt-sections",
  "--append-system-prompt",
  "This Claude Code session uses a local CLIProxyAPI OAuth bridge. Preserve Claude Code native tools, subagents, and workflow semantics.",
  "-p",
  "hello world",
];

test("flags cache accepts only the canonical shape it writes", () => {
  const text = renderFlagsCache("1 2 3 /bin/claude", ["--append-system-prompt", "--exclude-dynamic-system-prompt-sections"]);
  assert.equal(text, "claudex-claude-flags 1\n1 2 3 /bin/claude\n--exclude-dynamic-system-prompt-sections --append-system-prompt\n");
  assert.deepEqual(parseFlagsCache(text), { key: "1 2 3 /bin/claude", flags: bothFlags });
  assert.deepEqual(parseFlagsCache("claudex-claude-flags 1\nk\n\n"), { key: "k", flags: [] });
  for (const corrupt of [
    "",
    "garbage",
    "claudex-claude-flags 2\nk\n--append-system-prompt\n",
    "claudex-claude-flags 1\nk\n--append-system-prompt",
    "claudex-claude-flags 1\nk\n--append-system-prompt --exclude-dynamic-system-prompt-sections\n",
    "claudex-claude-flags 1\nk\n--append-system-prompt --append-system-prompt\n",
    "claudex-claude-flags 1\nk\n--dangerously-skip-permissions\n",
    "claudex-claude-flags 1\n\n--append-system-prompt\n",
    "claudex-claude-flags 1\nk\n--append-system-prompt\nextra\n",
  ]) {
    assert.equal(parseFlagsCache(corrupt), null, JSON.stringify(corrupt));
  }
});

test("wrapper probes once, then reuses the cached flags with identical argv", posix, async (t) => {
  const { root, paths } = await setup(t);
  const binary = await fakeClaude(root, "claude");

  assert.deepEqual(await wrapperArgv(paths, binary), expectedArgv);
  assert.equal(await probes(root), 1);
  const cache = await readFile(paths.claudeFlagsCache, "utf8");
  assert.equal(cache, renderFlagsCache(await claudeBinaryKey(binary), bothFlags));

  assert.deepEqual(await wrapperArgv(paths, binary), expectedArgv);
  assert.deepEqual(await wrapperArgv(paths, binary, []), expectedArgv.slice(0, 3));
  assert.equal(await probes(root), 1);
  assert.deepEqual((await readdir(paths.stateDir)).sort(), ["claude-flags"]);
});

test("wrapper and claudex claude share one cache in both directions", posix, async (t) => {
  const { root, paths } = await setup(t);
  const binary = await fakeClaude(root, "claude");

  assert.deepEqual(await runClaudeArgv(paths, binary), expectedArgv);
  assert.equal(await probes(root), 1);
  assert.deepEqual(await wrapperArgv(paths, binary), expectedArgv);
  assert.deepEqual(await runClaudeArgv(paths, binary), expectedArgv);
  assert.equal(await probes(root), 1);

  await rm(paths.claudeFlagsCache);
  assert.deepEqual(await wrapperArgv(paths, binary), expectedArgv);
  assert.deepEqual(await runClaudeArgv(paths, binary), expectedArgv);
  assert.equal(await probes(root), 2);
});

test("a replaced binary or retargeted symlink re-probes", posix, async (t) => {
  const { root, paths } = await setup(t);
  const versions = join(root, "versions");
  await mkdir(versions);
  const first = await fakeClaude(root, "versions/1.0.0");
  const second = await fakeClaude(root, "versions/2.0.0", { helpFlags: ["--append-system-prompt"] });
  const link = join(root, "claude");
  await symlink(first, link);

  assert.deepEqual(await wrapperArgv(paths, link), expectedArgv);
  assert.deepEqual(await runClaudeArgv(paths, link), expectedArgv);
  assert.equal(await probes(root), 1);

  // Auto-update: the launcher symlink now points at a new version without the optional flag.
  await rm(link);
  await symlink(second, link);
  assert.deepEqual(await wrapperArgv(paths, link), expectedArgv.slice(1));
  assert.deepEqual(await runClaudeArgv(paths, link), expectedArgv.slice(1));
  assert.equal(await probes(root), 2);

  // In-place replacement of the same path with different contents.
  await fakeClaude(root, "versions/2.0.0", { helpFlags: [] });
  assert.deepEqual(await runClaudeArgv(paths, link), ["-p", "hello world"]);
  assert.deepEqual(await wrapperArgv(paths, link), ["-p", "hello world"]);
  assert.equal(await probes(root), 3);
  assert.match(await readFile(paths.claudeFlagsCache, "utf8"), /\n\n$/);
});

test("a corrupt or foreign cache is ignored and rewritten", posix, async (t) => {
  const { root, paths } = await setup(t);
  const binary = await fakeClaude(root, "claude");
  const key = await claudeBinaryKey(binary);
  const corrupt = [
    "not a cache",
    `claudex-claude-flags 1\n${key}\n--dangerously-skip-permissions\n`,
    `claudex-claude-flags 1\n${key}\n--append-system-prompt`,
    `claudex-claude-flags 1\n${key}\n*\n`,
    `claudex-claude-flags 1\n0 0 0 ${binary}\n\n`,
  ];
  let expectedProbes = 0;
  for (const contents of corrupt) {
    for (const launch of [wrapperArgv, runClaudeArgv]) {
      await writeFile(paths.claudeFlagsCache, contents);
      assert.deepEqual(await launch(paths, binary), expectedArgv, `${launch.name}: ${JSON.stringify(contents)}`);
      expectedProbes += 1;
      assert.equal(await probes(root), expectedProbes);
      assert.equal(await readFile(paths.claudeFlagsCache, "utf8"), renderFlagsCache(key, bothFlags));
    }
  }
});

test("a failed probe is used for this launch but never cached", posix, async (t) => {
  const { root, paths } = await setup(t);
  const binary = await fakeClaude(root, "claude", { helpExit: 3 });
  assert.deepEqual(await wrapperArgv(paths, binary), expectedArgv);
  assert.deepEqual(await wrapperArgv(paths, binary), expectedArgv);
  assert.equal(await probes(root), 2);
  await assert.rejects(runClaudeArgv(paths, binary), /Claude Code is unavailable/);
  await assert.rejects(readFile(paths.claudeFlagsCache), { code: "ENOENT" });
});

test("an unwritable state dir still launches with the probed flags", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async (t) => {
  const { root, paths } = await setup(t);
  const binary = await fakeClaude(root, "claude");
  await chmod(paths.stateDir, 0o500);
  try {
    assert.deepEqual(await wrapperArgv(paths, binary), expectedArgv);
    assert.deepEqual(await runClaudeArgv(paths, binary), expectedArgv);
    assert.equal(await probes(root), 2);
    assert.deepEqual(await readdir(paths.stateDir), []);
  } finally {
    await chmod(paths.stateDir, 0o700);
  }
});

test("a missing state dir launches normally without creating it", posix, async (t) => {
  const { root, paths } = await setup(t);
  const binary = await fakeClaude(root, "claude");
  await rm(paths.stateDir, { recursive: true });
  assert.deepEqual(await wrapperArgv(paths, binary), expectedArgv);
  assert.deepEqual(await runClaudeArgv(paths, binary), expectedArgv);
  await assert.rejects(readdir(paths.stateDir), { code: "ENOENT" });
});

test("concurrent cold launches agree and leave one valid cache", posix, async (t) => {
  const { root, paths } = await setup(t);
  const binary = await fakeClaude(root, "claude");
  const launches = await Promise.all(
    Array.from({ length: 8 }, (_, index) => (index % 2 ? wrapperArgv : runClaudeArgv)(paths, binary)),
  );
  for (const argv of launches) assert.deepEqual(argv, expectedArgv);
  assert.equal(await readFile(paths.claudeFlagsCache, "utf8"), renderFlagsCache(await claudeBinaryKey(binary), bothFlags));
  assert.deepEqual(await readdir(paths.stateDir), ["claude-flags"]);
});

test("binary key follows PATH lookup like command -v", posix, async (t) => {
  const root = await temporaryRoot(t);
  const binary = await fakeClaude(root, "claude");
  const fromPath = await claudeBinaryKey("claude", { env: { PATH: `${join(root, "missing")}:${root}` } });
  assert.equal(fromPath, await claudeBinaryKey(binary));
  assert.match(fromPath, /^\d+ \d+ \d+ \//);
  assert.equal(await claudeBinaryKey("claude", { env: { PATH: join(root, "missing") } }), null);
  const result = await run("sh", ["-c", `r=$(realpath "$1"); echo "$(stat -L -c '%i %s %Y' "$r" 2>/dev/null || stat -L -f '%i %z %m' "$r") $r"`, "sh", binary]);
  assert.equal(result.stdout.trim(), fromPath);
});
