import { readFile, readdir } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { platformKey } from "./paths.js";
import { claudeModelAliases } from "./manifest.js";
import { atomicWrite, ensureDir, exists, randomSecret, sha256File } from "./util.js";

export async function writeProxyConfig(paths, manifest, { port = 8317, ...overrides } = {}) {
  const proxyKeys = await exists(paths.proxyConfig) ? await readProxyKeys(paths.proxyConfig) : [randomSecret()];
  const options = { ...(await readProxyOptions(paths.proxyConfig)), ...overrides };
  // A missing or changed tap pauses logging rather than blocking the proxy.
  if (options.requestLog && !options.tapPaused && !(await tapVerified(paths, manifest))) options.tapPaused = true;
  const yaml = renderProxyConfig({ paths, manifest, port, proxyKeys, ...options });
  await atomicWrite(paths.proxyConfig, yaml, 0o600);
  return { proxyKey: proxyKeys[0], port, requestLog: options.requestLog ? (options.tapPaused ? "paused" : "active") : "off" };
}

export async function tapVerified(paths, manifest) {
  try {
    await verifyTap(paths, manifest);
    return true;
  } catch {
    return false;
  }
}

// The proxy loads every library under its plugin directory in-process, next
// to the OAuth tokens, so only the reviewed tap build pinned in the channel
// may be there. The proxy keeps its own copies of loaded plugins in `.shadow/`
// and never loads from there, so that cache is not a second library.
export async function verifyTap(paths, manifest) {
  const expected = manifest.plugins?.["claudex-tap"]?.assets?.[platformKey()]?.sha256;
  if (!expected) throw new Error(`no reviewed claudex-tap build is pinned for ${platformKey()}`);
  const libraries = (await exists(paths.pluginsDir))
    ? (await readdir(paths.pluginsDir, { recursive: true }))
      .filter((name) => /\.(so|dylib|dll)$/i.test(name) && name.split(sep)[0] !== ".shadow")
    : [];
  if (libraries.length !== 1 || libraries[0] !== "claudex-tap.so") {
    throw new Error(`${paths.pluginsDir} must hold only claudex-tap.so (build it with deploy/clickhouse/build-plugin.sh); found: ${libraries.join(", ") || "nothing"}`);
  }
  const actual = await sha256File(join(paths.pluginsDir, "claudex-tap.so"));
  if (actual !== expected) throw new Error(`claudex-tap checksum mismatch: expected ${expected}, got ${actual}`);
  await ensureDir(dirname(paths.tapSocket));
}

export function renderProxyConfig({ paths, manifest, port, proxyKeys, dashboard = false, managementKey = "", sessionAffinity = false, strategy = "round-robin", requestLog = false, tapPaused = false, serverId }) {
  if (dashboard && !managementKey) throw new Error("dashboard requires a management key");
  if (!["round-robin", "fill-first"].includes(strategy)) throw new Error("unsupported routing strategy");
  const claudeCodeVersion = manifest.compatibility.claudeCode.tested.at(-1);
  const modelAliases = claudeModelAliases(manifest);
  const server = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(serverId)
    ? `\nserver:\n  server-id: ${serverId}\n` : "";
  return `# Managed by Claudex. Edit through the package, not in place.
host: "127.0.0.1"
port: ${Number(port)}

tls:
  enable: false
  cert: ""
  key: ""

remote-management:
  allow-remote: false
  secret-key: ${yamlString(dashboard ? managementKey : "")}
  disable-control-panel: ${!dashboard}

auth-dir: ${yamlString(paths.authDir)}

api-keys:
${proxyKeys.map((key) => `  - ${yamlString(key)}`).join("\n")}

debug: false
logging-to-file: false
request-log: false
transient-error-cooldown-seconds: -1

# Let provider calls retry one transient failure and honor its cooldown.
# The pause is bounded so one exhausted credential cannot stall all clients.
request-retry: 1
max-retry-interval: 60

routing:
  strategy: ${yamlString(strategy)}
  session-affinity: ${Boolean(sessionAffinity)}
  session-affinity-ttl: "1h"

claude-header-defaults:
  user-agent: ${yamlString(`claude-cli/${claudeCodeVersion} (external, cli)`)}
${renderClaudeModelAliases(modelAliases)}${requestLog ? renderRequestLog(paths, !tapPaused) : ""}${server}`;
}

function renderClaudeModelAliases(aliases) {
  if (aliases.length === 0) return "";
  return `
oauth:
  model-alias:
    claude:
${aliases.map(({ name, alias, displayName }) => `      - name: ${yamlString(name)}
        alias: ${yamlString(alias)}
        fork: true${displayName ? `
        display-name: ${yamlString(displayName)}` : ""}`).join("\n")}
`;
}

// claudex-tap only copies traffic to the collector's socket and never changes
// it; redaction and storage happen outside the proxy (deploy/clickhouse).
// While paused the block stays, so the choice survives, but nothing loads.
function renderRequestLog(paths, active) {
  return `
plugins:
  enabled: ${active}
  dir: ${yamlString(paths.pluginsDir)}
  configs:
    claudex-tap:
      enabled: true
      socket: ${yamlString(paths.tapSocket)}
`;
}

// Claudex's own clients use the first key.
export async function readProxyKey(path) {
  return (await readProxyKeys(path))[0];
}

// Each client may have its own key, so rewriting the config must keep them all.
// An entry this cannot read is an error: skipping it would lock that client out.
export async function readProxyKeys(path) {
  const lines = (await readFile(path, "utf8")).split(/\r?\n/);
  const start = lines.findIndex((line) => /^api-keys:\s*(?:#.*)?$/.test(line));
  const keys = [];
  for (const line of start < 0 ? [] : lines.slice(start + 1)) {
    if (/^\s*(?:#.*)?$/.test(line)) continue;
    if (/^[^\s-]/.test(line)) break;
    const value = line.match(/^\s*-\s+("(?:[^"\\]|\\.)+"|'(?:[^']|'')+'|[^\s"'#]\S*)\s*(?:#.*)?$/)?.[1];
    if (!value) throw new Error(`unreadable entry under api-keys in ${path}`);
    keys.push(parseYamlScalar(value));
  }
  if (keys.length === 0) throw new Error(`no inbound API key found in ${path}`);
  return keys;
}

export async function readProxySummary(path) {
  const text = await readFile(path, "utf8");
  return {
    host: parseYamlScalar(scalar(text, "host")),
    port: Number(scalar(text, "port")),
    authDir: parseYamlScalar(scalar(text, "auth-dir")),
    remoteManagementDisabled: /allow-remote:\s*false/.test(text),
    tlsDisabled: /tls:\s*\n(?:\s+.*\n)*?\s+enable:\s*false/m.test(text),
  };
}

export async function readQuotaHubConfig(path) {
  const config = JSON.parse(await readFile(path, "utf8"));
  if (config?.host !== "127.0.0.1" || !Number.isInteger(config.port) || config.port < 1 || config.port > 65535 ||
      typeof config.authDir !== "string" || !config.authDir || typeof config.managementKey !== "string" || !config.managementKey) {
    throw new Error("invalid existing quota hub configuration");
  }
  return config;
}

function parseYamlScalar(value) {
  if (value === undefined) return undefined;
  if (value.startsWith('"') && value.endsWith('"')) return JSON.parse(value);
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replaceAll("''", "'");
  return value;
}

function scalar(text, name) {
  return text.match(new RegExp(`^${name}:\\s*(.+?)\\s*$`, "m"))?.[1];
}

function yamlString(value) {
  return JSON.stringify(String(value));
}

// Preserve supported local choices and the key hash and server identity written by CLIProxyAPI.
export async function readProxyOptions(path) {
  if (!(await exists(path))) return {};
  const text = await readFile(path, "utf8");
  const blockValue = (block, name) => {
    const contents = text.match(new RegExp(`^${block}:\\s*\\n((?:^[ \t]+.*\\n?)*)`, "m"))?.[1] ?? "";
    return parseYamlScalar(contents.match(new RegExp(`^[ \t]+${name}:\\s*(.+?)\\s*$`, "m"))?.[1]);
  };
  return {
    dashboard: blockValue("remote-management", "disable-control-panel") === "false",
    managementKey: blockValue("remote-management", "secret-key") ?? "",
    sessionAffinity: blockValue("routing", "session-affinity") === "true",
    strategy: blockValue("routing", "strategy") ?? "round-robin",
    requestLog: blockValue("plugins", "socket") !== undefined,
    tapPaused: blockValue("plugins", "enabled") === "false",
    serverId: blockValue("server", "server-id"),
  };
}
