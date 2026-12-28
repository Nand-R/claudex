import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { writeProxyConfig } from "../src/config.js";
import { integrate, integrateT3 } from "../src/integrations.js";
import { resolvePaths } from "../src/paths.js";
import { fixtureManifest, temporaryRoot } from "../test-support/helpers.js";

test("T3 integration restores native models, clears legacy overrides, and protects the token", async (t) => {
  const root = await temporaryRoot(t);
  const manifest = fixtureManifest();
  const paths = resolvePaths({ env: { CLIPROXY_OAUTH_HOME: root }, home: root, platform: "linux" });
  const { proxyKey } = await writeProxyConfig(paths, manifest, { port: 18418 });
  const configPath = join(root, "t3.json");
  const original = {
    retiredIntegration: { enabled: true },
    defaultModelSelection: { instanceId: "claudeAgent", model: "gpt-6-astra" },
    providerInstances: {
      claudeAgent: {
        driver: "claudeAgent",
        future: 42,
        config: { futureConfig: true, customModels: ["company-private-model", "claude-fable-5-1", "gpt-6-astra", "gpt-6-sol", "gpt-5.6-sol", "gpt-6.1-sol"] },
        environment: [
          { name: "KEEP_ME", value: "yes", sensitive: false },
          { name: "ANTHROPIC_MODEL", value: "gpt-6-astra", sensitive: false },
          { name: "ANTHROPIC_DEFAULT_SONNET_MODEL", value: "gpt-6-astra", sensitive: false },
          { name: "ANTHROPIC_DEFAULT_HAIKU_MODEL", value: "gpt-6-sol", sensitive: false },
          { name: "CLAUDE_CODE_MAX_CONTEXT_TOKENS", value: "272000", sensitive: false },
          { name: "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE", value: "87.3015873015873", sensitive: false },
          { name: "ANTHROPIC_AUTH_TOKEN", value: "old", sensitive: true, valueRedacted: true },
          { name: "ANTHROPIC_API_KEY", value: "stale", sensitive: true, valueRedacted: true },
        ],
      },
      futureProvider: { keep: true },
    },
  };
  await writeFile(configPath, JSON.stringify(original), { mode: 0o644 });

  const result = await integrate(paths, manifest, "t3", { path: configPath });
  const updated = JSON.parse(await readFile(configPath, "utf8"));
  const env = Object.fromEntries(updated.providerInstances.claudeAgent.environment.map((entry) => [entry.name, entry]));

  assert.deepEqual(result.map(({ target, path }) => ({ target, path })), [{ target: "t3", path: configPath }]);
  assert.deepEqual(JSON.parse(await readFile(result[0].backup, "utf8")), original);
  assert.deepEqual(updated.retiredIntegration, original.retiredIntegration);
  assert.equal(updated.providerInstances.claudeAgent.future, 42);
  assert.deepEqual(updated.defaultModelSelection, { instanceId: "claudeAgent", model: "claude-sonnet-5-5" });
  assert.deepEqual(updated.providerInstances.claudeAgent.config, {
    futureConfig: true,
    customModels: ["company-private-model", "claude-opus-5", "claude-fable-5-2"],
  });
  assert.deepEqual(updated.providerInstances.futureProvider, { keep: true });
  assert.deepEqual(Object.keys(env).sort(), ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "API_TIMEOUT_MS", "ENABLE_TOOL_SEARCH", "KEEP_ME"]);
  assert.equal(env.ANTHROPIC_BASE_URL.value, "http://127.0.0.1:18418");
  assert.equal(env.ANTHROPIC_AUTH_TOKEN.value, proxyKey);
  assert.equal(env.ANTHROPIC_AUTH_TOKEN.sensitive, true);
  // A redacted value is a secret-store reference in T3, not an inline credential.
  assert.equal(env.ANTHROPIC_AUTH_TOKEN.valueRedacted, undefined);
  assert.equal(env.ANTHROPIC_API_KEY.value, proxyKey);
  assert.equal(env.ANTHROPIC_API_KEY.sensitive, true);
  assert.equal(env.ANTHROPIC_API_KEY.valueRedacted, undefined);
  assert.equal(env.ENABLE_TOOL_SEARCH.value, "true");
  assert.equal(env.API_TIMEOUT_MS.value, "3000000");
  if (process.platform !== "win32") assert.equal((await stat(configPath)).mode & 0o777, 0o600);
});

test("T3 integration keeps a current key in T3's secret store and writes nothing when up to date", async (t) => {
  const root = await temporaryRoot(t);
  const manifest = fixtureManifest();
  const paths = resolvePaths({ env: { CLAUDEX_HOME: root }, home: root });
  const { proxyKey } = await writeProxyConfig(paths, manifest);
  const configPath = join(root, "userdata", "settings.json");
  // File names T3 uses for claudeAgent's ANTHROPIC_AUTH_TOKEN and ANTHROPIC_API_KEY.
  const secrets = [
    "provider-env-Y2xhdWRlQWdlbnQ-QU5USFJPUElDX0FVVEhfVE9LRU4.bin",
    "provider-env-Y2xhdWRlQWdlbnQ-QU5USFJPUElDX0FQSV9LRVk.bin",
  ].map((name) => join(root, "userdata", "secrets", name));
  await mkdir(join(root, "userdata", "secrets"), { recursive: true });
  for (const secret of secrets) await writeFile(secret, proxyKey);
  await writeFile(configPath, JSON.stringify({ providerInstances: { claudeAgent: { environment: [
    { name: "ANTHROPIC_AUTH_TOKEN", value: proxyKey, sensitive: true },
  ] } } }));

  assert.equal((await integrateT3(paths, manifest, configPath)).changed, true);
  const settled = await readFile(configPath, "utf8");
  assert.ok(!settled.includes(proxyKey));
  const credentials = JSON.parse(settled).providerInstances.claudeAgent.environment.filter((entry) => entry.sensitive);
  assert.deepEqual(credentials.map(({ value, valueRedacted }) => ({ value, valueRedacted })), Array(2).fill({ value: "", valueRedacted: true }));

  const backups = await readdir(join(paths.backupsDir, "userdata"));
  assert.equal((await integrateT3(paths, manifest, configPath)).changed, false);
  assert.equal(await readFile(configPath, "utf8"), settled);
  assert.deepEqual(await readdir(join(paths.backupsDir, "userdata")), backups);

  // A rotated key must reach T3 even though the store still holds the old one.
  for (const secret of secrets) await writeFile(secret, "old-key");
  await integrateT3(paths, manifest, configPath);
  const rotated = JSON.parse(await readFile(configPath, "utf8")).providerInstances.claudeAgent.environment.filter((entry) => entry.sensitive);
  assert.deepEqual(rotated.map(({ value, valueRedacted }) => ({ value, valueRedacted })), Array(2).fill({ value: proxyKey, valueRedacted: undefined }));
});

test("T3 integration registers compatibility aliases alongside native models", async (t) => {
  const root = await temporaryRoot(t);
  const manifest = {
    ...fixtureManifest(),
    compatibility: {
      ...fixtureManifest().compatibility,
      claudeModelAliases: [{ name: "claude-opus-5-5", alias: "claude-opus-5-6" }],
    },
  };
  const paths = resolvePaths({ env: { CLAUDEX_HOME: root }, home: root, platform: "linux" });
  await writeProxyConfig(paths, manifest, { port: 18418 });
  const configPath = join(root, "t3-alias.json");
  await writeFile(configPath, JSON.stringify({ providerInstances: { claudeAgent: { environment: [], config: { customModels: [] } } } }));
  await integrateT3(paths, manifest, configPath);
  const config = JSON.parse(await readFile(configPath, "utf8"));
  assert.deepEqual(config.providerInstances.claudeAgent.config.customModels, [
    "claude-opus-5",
    "claude-fable-5-2",
    "claude-opus-5-6",
  ]);
});

test("unknown T3 schema fails before writing", async (t) => {
  const root = await temporaryRoot(t);
  const manifest = fixtureManifest();
  const paths = resolvePaths({ env: { CLIPROXY_OAUTH_HOME: root }, home: root, platform: "linux" });
  await writeProxyConfig(paths, manifest);
  const configPath = join(root, "t3-unknown.json");
  const original = '{"providerInstances":{"claudeAgent":{"environment":{"future":true}}}}\n';
  await writeFile(configPath, original, { mode: 0o600 });

  await assert.rejects(integrateT3(paths, manifest, configPath), /environment must be an array/);
  assert.equal(await readFile(configPath, "utf8"), original);
});

test("existing quota hub can be attached and removed without changing other usage sources", async (t) => {
  const root = await temporaryRoot(t);
  const paths = resolvePaths({ env: { CLAUDEX_HOME: root }, home: root });
  await writeProxyConfig(paths, fixtureManifest());
  const configPath = join(root, "t3-settings.json");
  const { atomicWrite } = await import("../src/util.js");
  await atomicWrite(paths.hubConfig, JSON.stringify({ host: "127.0.0.1", port: 8318, authDir: paths.authDir, managementKey: "test-hub-key" }));
  await atomicWrite(configPath, JSON.stringify({ providerInstances: { claudeAgent: { environment: [] } }, usageLimitSources: { other: { enabled: true } } }));
  await integrateT3(paths, fixtureManifest(), configPath, { includeHub: true });
  let config = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(config.usageLimitSources.claudex.managementKey, "test-hub-key");
  assert.deepEqual(config.usageLimitSources.other, { enabled: true });
  await integrateT3(paths, fixtureManifest(), configPath, { removeHub: true });
  config = JSON.parse(await readFile(configPath, "utf8"));
  assert.deepEqual(config.usageLimitSources, { other: { enabled: true } });
});

test("T3 uses official account management when the dashboard is enabled", async (t) => {
  const root = await temporaryRoot(t);
  const paths = resolvePaths({ env: { CLAUDEX_HOME: root }, home: root });
  await writeProxyConfig(paths, fixtureManifest(), { dashboard: true, managementKey: "$2a$10$stored-hash", port: 18417 });
  await writeFile(paths.dashboardKey, "test-dashboard-key\n", { mode: 0o600 });
  const configPath = join(root, "t3-settings.json");
  await writeFile(configPath, JSON.stringify({ providerInstances: { claudeAgent: { environment: [] } }, usageLimitSources: { other: { enabled: true } } }));
  await integrateT3(paths, fixtureManifest(), configPath, { includeHub: true });
  const config = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(config.usageLimitSources.claudex.url, "http://127.0.0.1:18417");
  assert.equal(config.usageLimitSources.claudex.managementKey, "test-dashboard-key");
  assert.deepEqual(config.usageLimitSources.other, { enabled: true });
});

test("legacy T3 settings gain a Claude instance without changing other providers", async (t) => {
  const root = await temporaryRoot(t);
  const paths = resolvePaths({ env: { CLAUDEX_HOME: root }, home: root });
  await writeProxyConfig(paths, fixtureManifest());
  const file = join(root, 'legacy-t3.json');
  const providers = { codex: { enabled: true, future: 'keep' }, claudeAgent: { binaryPath: '/custom/claude', future: 42 } };
  await writeFile(file, JSON.stringify({ providers, environmentIcon: 'server' }));
  await integrateT3(paths, fixtureManifest(), file);
  const config = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(config.providers, providers);
  assert.equal(config.environmentIcon, 'server');
  assert.equal(config.providerInstances.claudeAgent.driver, 'claudeAgent');
  assert.equal(config.providerInstances.claudeAgent.config.binaryPath, '/custom/claude');
  assert.equal(config.providerInstances.claudeAgent.config.future, 42);
  for (const name of ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"]) {
    const entry = config.providerInstances.claudeAgent.environment.find((entry) => entry.name === name);
    assert.equal(entry.sensitive, true);
    assert.ok(entry.value.length > 0);
  }
});

test("integration dispatch rejects unsupported targets before accessing configuration", async () => {
  for (const target of ["unknown", undefined]) {
    await assert.rejects(integrate({}, {}, target), /integration target must be t3/);
  }
});

test("Codex integration routes through the proxy, keeps other settings, and is idempotent", async (t) => {
  const root = await temporaryRoot(t);
  const paths = resolvePaths({ env: { CLIPROXY_OAUTH_HOME: root }, home: root, platform: "linux" });
  const { proxyKey } = await writeProxyConfig(paths, fixtureManifest(), { port: 18418 });
  const configPath = join(root, "config.toml");
  await writeFile(configPath, [
    'model = "gpt-6.3-astra"', 'model_provider = "openai"', "",
    "[model_providers.claudex]", 'base_url = "http://old"', "",
    "[mcp_servers.keep]", 'command = "keep"', "",
  ].join("\n"), { mode: 0o644 });

  const [result] = await integrate(paths, fixtureManifest(), "codex", { path: configPath });
  await integrate(paths, fixtureManifest(), "codex", { path: configPath });
  const text = await readFile(configPath, "utf8");
  assert.ok(result.backup);
  if (process.platform !== "win32") assert.equal((await stat(configPath)).mode & 0o777, 0o600);
  assert.equal(text, [
    'model_provider = "claudex"', 'model = "gpt-6.3-astra"', "",
    "[mcp_servers.keep]", 'command = "keep"', "",
    "[model_providers.claudex]", 'name = "Claudex"', 'base_url = "http://127.0.0.1:18418/v1"',
    'wire_api = "responses"', "supports_websockets = true", `experimental_bearer_token = "${proxyKey}"`, "",
  ].join("\n"));
});
