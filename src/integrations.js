import { chmod, copyFile, readFile, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { atomicWrite, ensureDir, exists, readJson } from "./util.js";
import { claudeEnvironment, writeClaudeWrapper } from "./wrapper.js";
import { readProxyKey, readProxyOptions, readProxySummary, readQuotaHubConfig } from "./config.js";
import { managementEndpoint } from "./hub.js";
import { claudeModelAliases } from "./manifest.js";

const legacyModelOverrides = new Set([
  "ANTHROPIC_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL_NAME",
  "ANTHROPIC_DEFAULT_SONNET_MODEL_SUPPORTED_CAPABILITIES",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL_SUPPORTED_CAPABILITIES",
  "CLAUDE_CODE_MAX_CONTEXT_TOKENS",
  "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE",
]);

// Retired selectors, mapped to the native Claude model that replaced each one.
const retiredModels = new Map([
  ["claude-fable-5-1", "claude-fable-5-2"],
  ["gpt-6.1-sol", "claude-sonnet-5-5"],
  ["gpt-6-astra", "claude-sonnet-5-5"],
  ["gpt-6-sol", "claude-haiku-4-5-20251001"],
  ["gpt-5.6-sol", "claude-haiku-4-5-20251001"],
]);

export async function integrate(paths, manifest, target, { path, home = paths.userHome, includeHub = false, removeHub = false } = {}) {
  if (target === "codex") return [await integrateCodex(paths, path ?? join(home, ".codex", "config.toml"))];
  if (target !== "t3") throw new Error("integration target must be t3 or codex");
  return [await integrateT3(paths, manifest, path ?? join(home, ".t3", "userdata", "settings.json"), { includeHub, removeHub })];
}

// Sends Codex (CLI and T3's app-server) through the proxy, so every Codex account
// in the pool serves it and an exhausted one fails over like a Claude account.
export async function integrateCodex(paths, configPath) {
  const summary = await readProxySummary(paths.proxyConfig);
  const provider = [
    "[model_providers.claudex]",
    'name = "Claudex"',
    `base_url = ${JSON.stringify(`http://${summary.host}:${summary.port}/v1`)}`,
    'wire_api = "responses"',
    "supports_websockets = true",
    `experimental_bearer_token = ${JSON.stringify(await readProxyKey(paths.proxyConfig))}`,
  ];
  const text = await exists(configPath) ? await readFile(configPath, "utf8") : "";
  const lines = text.split("\n");
  const firstTable = lines.findIndex((line) => /^\s*\[/.test(line));
  const top = (firstTable < 0 ? lines : lines.slice(0, firstTable)).filter((line) => !/^\s*model_provider\s*=/.test(line));
  const tables = [];
  let ours = false;
  for (const line of firstTable < 0 ? [] : lines.slice(firstTable)) {
    if (/^\s*\[/.test(line)) ours = /^\s*\[\s*model_providers\.claudex\s*\]/.test(line);
    if (!ours) tables.push(line);
  }
  const body = [...top, ...tables].join("\n").trim();
  const next = `model_provider = "claudex"\n${body ? `${body}\n\n` : ""}${provider.join("\n")}\n`;
  const backup = await exists(configPath) ? await backupFile(paths, configPath) : undefined;
  await atomicWrite(configPath, next, 0o600);
  return { target: "codex", path: configPath, backup };
}

export async function integrateT3(paths, manifest, configPath, { includeHub = false, removeHub = false } = {}) {
  if (includeHub && removeHub) throw new Error("--with-hub and --without-hub cannot be used together");
  const config = await loadExistingConfig(configPath, "T3 Code");
  const original = structuredClone(config);
  // T3 still hydrates providers.<driver> when no explicit instance exists.
  // Materialize only Claude's instance, preserving its legacy settings and all other drivers.
  if (config.providerInstances === undefined && config.providers && typeof config.providers === "object" && !Array.isArray(config.providers)) {
    const legacy = config.providers.claudeAgent ?? {};
    if (!legacy || typeof legacy !== "object" || Array.isArray(legacy)) throw new Error("unsupported legacy T3 Claude settings");
    config.providerInstances = { claudeAgent: { driver: "claudeAgent", config: { ...legacy }, environment: [] } };
  }
  const provider = config?.providerInstances?.claudeAgent;
  if (!provider || typeof provider !== "object" || Array.isArray(provider)) {
    throw new Error("unsupported T3 Code config: providerInstances.claudeAgent is missing");
  }
  if (!Array.isArray(provider.environment)) {
    throw new Error("unsupported T3 Code config: Claude provider environment must be an array");
  }
  if (provider.environment.some((entry) => !entry || typeof entry.name !== "string")) {
    throw new Error("unsupported T3 Code config: malformed Claude environment entry");
  }
  if (provider.config !== undefined && (!provider.config || typeof provider.config !== "object" || Array.isArray(provider.config))) {
    throw new Error("unsupported T3 Code config: Claude provider config must be an object");
  }
  if (provider.config?.customModels !== undefined && (!Array.isArray(provider.config.customModels) || provider.config.customModels.some((model) => typeof model !== "string" || !model))) {
    throw new Error("unsupported T3 Code config: Claude customModels must contain model names");
  }
  const env = await claudeEnvironment(paths);
  const models = [
    ...Object.values(manifest.models).map((model) => model.upstream),
    ...claudeModelAliases(manifest).map((model) => model.alias),
  ];
  const customModels = (provider.config?.customModels ?? []).filter((model) => !retiredModels.has(model));
  provider.config = {
    ...(provider.config ?? {}),
    customModels: [...new Set([...customModels, ...models])],
  };
  const replacement = config.defaultModelSelection?.instanceId === "claudeAgent"
    ? retiredModels.get(config.defaultModelSelection.model) : undefined;
  if (replacement) config.defaultModelSelection.model = replacement;
  provider.environment = provider.environment.filter(({ name }) => !legacyModelOverrides.has(name));
  for (const [name, value] of Object.entries(env)) {
    if (name === "ANTHROPIC_AUTH_TOKEN") continue;
    provider.environment = upsertEnvironment(provider.environment, { name, value, sensitive: false });
  }
  for (const name of ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"]) {
    provider.environment = upsertEnvironment(
      provider.environment,
      await credentialEntry(configPath, name, env.ANTHROPIC_AUTH_TOKEN),
    );
  }
  if (includeHub || removeHub) {
    const sources = config.usageLimitSources;
    if (sources !== undefined && (!sources || typeof sources !== "object" || Array.isArray(sources))) {
      throw new Error("unsupported T3 Code config: usageLimitSources must be an object");
    }
    if (includeHub) {
      const options = await readProxyOptions(paths.proxyConfig);
      const endpoint = options.dashboard ? await managementEndpoint(paths) : undefined;
      const hub = options.dashboard
        ? { url: endpoint.url, managementKey: (await readFile(paths.dashboardKey, "utf8")).trim() }
        : await readQuotaHubConfig(paths.hubConfig);
      if (!hub.managementKey) throw new Error("missing dashboard management key");
      config.usageLimitSources = { ...sources, claudex: {
        kind: "cliproxy", label: "Claudex", url: hub.url ?? `http://${hub.host}:${hub.port}`, managementKey: hub.managementKey, enabled: true,
      } };
    } else if (sources) delete sources.claudex;
  }
  // T3 restarts every running Claude thread when these entries change, so leave a current file alone.
  const changed = !isDeepStrictEqual(config, original);
  let backup;
  if (changed) backup = await backupAndWrite(paths, configPath, config, 0o600);
  else if (process.platform !== "win32") await chmod(configPath, 0o600);
  // Shared clients cannot run `update`, so integration also refreshes the terminal wrapper.
  await writeClaudeWrapper(paths);
  return { target: "t3", path: configPath, backup, changed };
}

// T3 keeps sensitive values in its secret store and marks the entry `valueRedacted`.
// Refer to the stored key when it is current. Otherwise write the key inline, and T3
// moves it into the store the next time it saves settings.
async function credentialEntry(configPath, name, value) {
  const encode = (text) => Buffer.from(text, "utf8").toString("base64url");
  const secret = join(dirname(configPath), "secrets", `provider-env-${encode("claudeAgent")}-${encode(name)}.bin`);
  const stored = await readFile(secret, "utf8").catch(() => undefined);
  return stored === value
    ? { name, value: "", sensitive: true, valueRedacted: true }
    : { name, value, sensitive: true };
}

function upsertEnvironment(environment, entry) {
  const index = environment.findIndex(({ name }) => name === entry.name);
  if (index < 0) return [...environment, entry];
  // T3 ignores the inline value of a valueRedacted entry, so never carry the old marker over.
  const { valueRedacted, ...existing } = environment[index];
  return environment.with(index, { ...existing, ...entry });
}

async function loadExistingConfig(path, product) {
  if (!(await exists(path))) throw new Error(`${product} config not found: ${path}`);
  return readJson(path);
}

async function backupAndWrite(paths, path, value, outputMode) {
  const metadata = await stat(path);
  const backup = await backupFile(paths, path);
  await atomicWrite(path, `${JSON.stringify(value, null, 2)}\n`, outputMode ?? (metadata.mode & 0o777));
  return backup;
}

async function backupFile(paths, path) {
  const metadata = await stat(path);
  const suffix = new Date().toISOString().replaceAll(/[:.]/g, "-");
  const directory = join(paths.backupsDir, basename(dirname(path)));
  await ensureDir(directory);
  const backup = join(directory, `${basename(path)}.${suffix}.bak`);
  await copyFile(path, backup);
  if (process.platform !== "win32") {
    await chmod(backup, metadata.mode & 0o777);
  }
  return backup;
}
