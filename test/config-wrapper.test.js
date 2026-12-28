import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { readProxyKey, readProxyKeys, readProxySummary, renderProxyConfig, writeProxyConfig } from "../src/config.js";
import { resolvePaths } from "../src/paths.js";
import { atomicWrite, run, shellQuote } from "../src/util.js";
import { claudeEnvironment, runClaude, writeClaudeWrapper } from "../src/wrapper.js";
import { fixtureManifest, temporaryRoot } from "../test-support/helpers.js";

const manifest = fixtureManifest();

test("proxy config publishes compatibility aliases for new Claude model names", async (t) => {
  const root = await temporaryRoot(t);
  const aliasedManifest = {
    ...manifest,
    compatibility: {
      ...manifest.compatibility,
      claudeModelAliases: [{ name: "claude-opus-5-5", alias: "claude-opus-5-6", displayName: "Claude Opus 5.6 (compatibility route)" }],
    },
  };
  const paths = resolvePaths({ env: { CLAUDEX_HOME: root }, home: root, platform: "linux" });
  await writeProxyConfig(paths, aliasedManifest);
  const config = await readFile(paths.proxyConfig, "utf8");
  assert.ok(config.includes(`oauth:
  model-alias:
    claude:
      - name: "claude-opus-5-5"
        alias: "claude-opus-5-6"
        fork: true`));
  assert.match(config, /display-name: "Claude Opus 5.6 \(compatibility route\)"/);
});

test("setup config is loopback-only and preserves its generated key", async (t) => {
  const root = await temporaryRoot(t);
  const paths = resolvePaths({ env: { CLIPROXY_OAUTH_HOME: root }, home: root, platform: "linux" });
  const first = await writeProxyConfig(paths, manifest, { port: 18417 });
  const second = await writeProxyConfig(paths, manifest, { port: 18418 });
  const summary = await readProxySummary(paths.proxyConfig);

  assert.equal(first.proxyKey, second.proxyKey);
  assert.equal(await readProxyKey(paths.proxyConfig), first.proxyKey);
  assert.deepEqual(summary, {
    host: "127.0.0.1",
    port: 18418,
    authDir: paths.authDir,
    remoteManagementDisabled: true,
    tlsDisabled: true,
  });
});

test("rewriting the config keeps every access key and refuses to guess at one it cannot read", async (t) => {
  const root = await temporaryRoot(t);
  const paths = resolvePaths({ env: { CLAUDEX_HOME: root }, home: root, platform: "linux" });
  await writeProxyConfig(paths, manifest);
  const withKeys = async (entries) => (await readFile(paths.proxyConfig, "utf8")).replace(/^api-keys:\n(?: .*\n)+/m, `api-keys:\n${entries}`);

  await atomicWrite(paths.proxyConfig, await withKeys(`  - "first"\n\n# second client\n  - 'it''s'\n- plain # third\n`));
  assert.equal((await writeProxyConfig(paths, manifest, { sessionAffinity: true })).proxyKey, "first");
  assert.deepEqual(await readProxyKeys(paths.proxyConfig), ["first", "it's", "plain"]);

  const unreadable = await withKeys('  - "first"\n  - "unclosed\n');
  await atomicWrite(paths.proxyConfig, unreadable);
  await assert.rejects(writeProxyConfig(paths, manifest), /unreadable entry under api-keys/);
  assert.equal(await readFile(paths.proxyConfig, "utf8"), unreadable);
});

test("config summary decodes a quoted Windows auth path", async (t) => {
  const root = await temporaryRoot(t);
  const configPath = `${root}/windows.yaml`;
  const authDir = "C:\\Users\\example\\AppData\\Local\\cliproxy-oauth\\auth";
  const yaml = renderProxyConfig({
    paths: { authDir },
    manifest,
    port: 18417,
    proxyKeys: ["test-key"],
  });
  await atomicWrite(configPath, yaml);

  assert.equal((await readProxySummary(configPath)).authDir, authDir);
});

test("Claude wrapper feature-detects flags and never embeds the proxy key", async (t) => {
  const root = await temporaryRoot(t);
  const paths = resolvePaths({ env: { CLIPROXY_OAUTH_HOME: root }, home: root, platform: "linux" });
  await writeProxyConfig(paths, manifest, { port: 19223 });
  await writeClaudeWrapper(paths, { platform: "linux" });
  const wrapper = await readFile(paths.wrapper, "utf8");

  assert.match(wrapper, /--exclude-dynamic-system-prompt-sections/);
  assert.match(wrapper, /--append-system-prompt/);
  assert.doesNotMatch(wrapper, /local-[a-f0-9]{64}/);
});

test("Claude command hands the proxy bridge environment to Claude", async (t) => {
  const root = await temporaryRoot(t);
  const paths = resolvePaths({ env: { CLIPROXY_OAUTH_HOME: root }, home: root, platform: "linux" });
  await writeProxyConfig(paths, manifest, { port: 19224 });
  let invocation;
  const runCommand = async (_binary, args, options) => {
    if (args[0] === "--help") {
      return { code: 0, stdout: "--append-system-prompt --exclude-dynamic-system-prompt-sections", stderr: "" };
    }
    invocation = { args, options };
    return { code: 0, stdout: "", stderr: "" };
  };

  assert.equal(await runClaude(paths, ["-p", "hello"], { runCommand }), 0);
  assert.deepEqual(invocation.options.env, {
    ANTHROPIC_BASE_URL: "http://127.0.0.1:19224",
    ANTHROPIC_AUTH_TOKEN: await readProxyKey(paths.proxyConfig),
    ENABLE_TOOL_SEARCH: "true",
    API_TIMEOUT_MS: "3000000",
  });
  assert.deepEqual(invocation.args.slice(-2), ["-p", "hello"]);
});

test("installed wrappers pass the same bridge environment as direct launches", { skip: process.platform === "win32" }, async (t) => {
  const root = await temporaryRoot(t);
  const paths = resolvePaths({ env: { CLAUDEX_HOME: root }, home: root });
  await writeProxyConfig(paths, manifest);
  const expected = await claudeEnvironment(paths);
  const fake = `${root}/claude`;
  const capture = `${root}/capture.mjs`;
  await atomicWrite(capture, `console.log(JSON.stringify(Object.fromEntries(${JSON.stringify(Object.keys(expected))}.map(name => [name, process.env[name]]))));\n`);
  await atomicWrite(fake, `#!/bin/sh\nif [ "$1" = "--help" ]; then exit 0; fi\nexec ${shellQuote(process.execPath)} ${shellQuote(capture)}\n`, 0o700);
  await writeClaudeWrapper(paths);
  const result = await run(paths.wrapper, [], { env: { CLAUDE_CODE_BINARY: fake } });
  assert.deepEqual(JSON.parse(result.stdout), expected);

  await writeClaudeWrapper(paths, { platform: "win32" });
  const windows = await readFile(paths.wrapper, "utf8");
  for (const name of ["ANTHROPIC_BASE_URL", "ENABLE_TOOL_SEARCH", "API_TIMEOUT_MS"]) {
    assert.ok(windows.includes(`set "${name}=${expected[name]}"`), name);
  }
});
