import { timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { pathToFileURL } from "node:url";

const STATUS_PATH = "/v0/management/quota-scheduler/status";
const API_CALL_PATHS = new Set(["/v0/management/api-call", "/v8/management/requests/api-call"]);
const MAX_OBSERVATION_AGE_MS = 15 * 60_000;
const MAX_BODY_BYTES = 1024 * 1024;
const BATCH_CONCURRENCY = 2;
const BATCH_REQUEST_LIMIT = 12;
const BATCH_BUFFER_BYTES = 64 * 1024 * 1024;
const BATCH_WAIT_MS = 60_000;
const BATCH_COOLDOWN_MIN_MS = 10_000;
const BATCH_COOLDOWN_MAX_MS = 60_000;
const ROUTED_PROVIDERS = ["claude", "codex"];
const MAX_CACHED_WINDOW_AGE_MS = 30 * 60_000;
const REJECTED_STATUSES = new Set([401, 403]);
const NOT_STARTED = Object.freeze({ used_percent: 0, known: true, hard_limited: false });
// Claude refuses with 429 once a plan limit is used up, so failover already protects it.
const PAUSED_PROVIDERS = ["codex"];
// A paused credential's note records when to resume it and any earlier note, so the pause
// survives hub restarts and never touches credentials the user disabled.
const PAUSE_NOTE = /^paused by claudex until (\S+)(?:; note: ([\s\S]*))?$/;

export function createQuotaHub({ upstreamUrl, managementKey, claudeUserAgent = "claude-cli/2.1.300 (external, cli)", fetchImpl = fetch, now = () => new Date(),
  expiryRouting = false, routingIntervalMs = 30_000, batchSpacingMs = 6_000,
  batchCooldownMinMs = BATCH_COOLDOWN_MIN_MS, batchCooldownMaxMs = BATCH_COOLDOWN_MAX_MS, log = () => {} }) {
  const upstreamBase = new URL(upstreamUrl);
  if (upstreamBase.protocol !== "http:" || upstreamBase.hostname !== "127.0.0.1" ||
      upstreamBase.username || upstreamBase.password || !managementKey) {
    throw new Error("quota hub requires a loopback proxy and management key");
  }
  const managementFetch = (path, init = {}) => fetchImpl(new URL(path, upstreamBase), {
    ...init, headers: { Authorization: `Bearer ${managementKey}`, ...init.headers },
    signal: AbortSignal.timeout(8_000),
  });
  const readFiles = async () => {
    const response = await managementFetch("/v0/management/auth-files");
    if (!response.ok) throw new Error("could not read proxy quota signals");
    const payload = await response.json();
    if (!Array.isArray(payload.files)) throw new Error("invalid proxy account response");
    return payload.files;
  };
  const providerUsage = (file, url, headers) => managementFetch("/v8/management/requests/api-call", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ authIndex: file.auth_index, method: "GET", url, header: { Authorization: "Bearer $TOKEN$", ...headers } }),
  }).then((response) => response.json());
  const submitBatch = batchForwarder(upstreamBase, batchSpacingMs, batchCooldownMinMs, batchCooldownMaxMs);
  const probes = new Map();
  const probeUsage = async (file) => {
    if (!file || file.disabled || file.type !== "claude" || file.provider !== "claude") return undefined;
    if (probes.has(file.auth_index)) return probes.get(file.auth_index);
    // Share only a pending request. Completed probe data is never cached in the hub.
    const pending = (async () => {
      const result = await managementFetch("/v8/management/requests/api-call", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ authIndex: file.auth_index, method: "POST", url: "https://api.anthropic.com/v1/messages",
          header: { Authorization: "Bearer $TOKEN$", "Content-Type": "application/json", "anthropic-version": "2023-06-01",
            "anthropic-beta": "oauth-2025-04-20", "User-Agent": claudeUserAgent },
          data: JSON.stringify({ model: "claude-haiku-4-5-20251001", max_tokens: 1, messages: [{ role: "user", content: "." }] }) }),
      }).then((response) => response.json());
      if (![200, 429].includes(result.status_code)) return undefined;
      const signals = Object.fromEntries(Object.entries(result.header ?? {}).map(([key, value]) => [key, Array.isArray(value) ? value[0] : value]));
      return observedClaudeUsage({ ...file, quota: { observed_at: now().toISOString(), signals } }, now());
    })().catch(() => undefined);
    probes.set(file.auth_index, pending);
    try { return await pending; } finally { probes.delete(file.auth_index); }
  };
  const claudeUsage = (file) => providerUsage(file, "https://api.anthropic.com/api/oauth/usage", {
    "anthropic-beta": "oauth-2025-04-20", "User-Agent": claudeUserAgent,
  });
  // Codex keeps its existing provider query; OAuth credentials stay inside the proxy.
  // Returns null when the account cannot be read at all and undefined when the read may succeed later.
  const codexAccount = async (file) => {
    try {
      const accountId = file.id_token?.chatgpt_account_id ?? file.account_id;
      if (typeof accountId !== "string" || !accountId) return null;
      const result = await providerUsage(file, "https://chatgpt.com/backend-api/wham/usage", {
        "Chatgpt-Account-Id": accountId, "User-Agent": "codex_cli_rs/0.76.0",
      });
      if (REJECTED_STATUSES.has(result.status_code)) return null;
      if (result.status_code !== 200) return undefined;
      return schedulerAccount("codex", JSON.parse(result.body), now().toISOString());
    } catch { return undefined; }
  };

  // Weekly reset times only move when a window resets, so routing reuses recent reads
  // instead of polling a provider usage endpoint that also serves the dashboard and T3.
  // Returns the weekly window (without reset_at when not started), null when the credential is
  // rejected, or undefined when the read failed and may succeed on a later pass.
  const weeklyWindows = new Map();
  const weeklyWindow = async (file) => {
    const cached = weeklyWindows.get(file.name);
    const usable = cached && (!cached.window.reset_at || Date.parse(cached.window.reset_at) > now().getTime());
    const seen = file.type === "claude" ? schedulerAccount("claude", observedClaudeUsage(file, now()) ?? {}, "") : observedCodexUsage(file, now());
    const observed = routingWindow(seen?.seven_day ?? seen?.weekly, seen?.five_hour, now());
    if (!observed && usable && now().getTime() - cached.at < MAX_CACHED_WINDOW_AGE_MS) return cached.window;
    let window = observed;
    if (!window && file.type === "claude") {
      try {
        const result = await claudeUsage(file);
        if (REJECTED_STATUSES.has(result.status_code)) window = null;
        else if (result.status_code === 200) {
          const account = schedulerAccount("claude", JSON.parse(result.body), "");
          window = routingWindow(account.seven_day ?? NOT_STARTED, account.five_hour, now());
        }
      } catch { /* Fall back to the last known window below. */ }
      // Expiry routing leaves lower-priority accounts idle, so they have no model headers to observe.
      if (window === undefined && !usable) {
        const probed = await probeUsage(file);
        if (probed) {
          const account = schedulerAccount("claude", probed, "");
          window = routingWindow(account.seven_day, account.five_hour, now());
        }
      }
    } else if (!window) {
      const account = await codexAccount(file);
      window = account && routingWindow(account.weekly ?? NOT_STARTED, account.five_hour, now());
    }
    if (window) weeklyWindows.set(file.name, { window, at: now().getTime() });
    return window === undefined && usable ? cached.window : window;
  };
  // Built-in priority routing sends new work to the highest priority, failing over on cooldowns.
  // A failover, for example on a brief "at capacity" 429, can still land on a used-up Codex account,
  // which ChatGPT bills as credits. Such accounts are disabled until their limit resets, or until
  // no Codex account has plan usage left.
  let routing;
  const deferred = new Set();
  const updateFile = async (file, fields) => {
    const response = await managementFetch("/v0/management/auth-files/fields", {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: file.name, ...fields }),
    });
    if (!response.ok) throw new Error(`could not update routing for credential ${file.auth_index}`);
  };
  const routeByExpiry = () => routing ??= (async () => {
    // Credentials the user disabled stay out of routing; ones the hub paused stay in it.
    const files = (await readFiles()).filter((file) => (!file.disabled || paused(file)) && ROUTED_PROVIDERS.includes(file.type) && file.provider === file.type);
    const changes = [];
    const resume = async (file) => {
      const { note } = paused(file);
      await updateFile(file, { disabled: false, note });
      Object.assign(file, { disabled: false, note });
      changes.push({ provider: file.type, auth_index: file.auth_index, resumed: true });
    };
    for (const provider of ROUTED_PROVIDERS) {
      const group = files.filter((file) => file.type === provider);
      for (const file of group) if (file.disabled && !(Date.parse(paused(file).until) > now().getTime())) await resume(file);
      if (group.length < 2) continue;
      const entries = await Promise.all(group.filter((file) => !file.disabled).map(async (file) => ({ file, window: await weeklyWindow(file) })));
      // Reordering around a temporarily unreadable account would demote it for no reason.
      if (entries.some(({ window }) => window === undefined)) {
        if (!deferred.has(provider)) log(`expiry routing deferred: ${provider} quota is temporarily unavailable`);
        deferred.add(provider);
        continue;
      }
      deferred.delete(provider);
      if (PAUSED_PROVIDERS.includes(provider)) {
        if (entries.some(({ window }) => window && !window.hard_limited)) {
          for (const { file, window } of entries) {
            if (!window?.hard_limited || !(Date.parse(window.reset_at) > now().getTime())) continue;
            await updateFile(file, { disabled: true, note: pauseNote(window.reset_at, file.note) });
            file.disabled = true;
            changes.push({ provider, auth_index: file.auth_index, paused_until: window.reset_at });
          }
        } else for (const file of group) if (file.disabled) await resume(file);
      }
      const ranked = expiryOrder(entries.filter(({ file }) => !file.disabled), now());
      if (!ranked) continue;
      for (const [index, file] of ranked.entries()) {
        const priority = ranked.length - index;
        if (Number(file.priority ?? 0) === priority) continue;
        await updateFile(file, { priority });
        changes.push({ provider, auth_index: file.auth_index, priority });
      }
    }
    return changes;
  })().finally(() => { routing = undefined; });

  const server = createServer(async (request, response) => {
    try {
      if (!request.url.startsWith("/") || request.url.startsWith("//") || request.url.includes("\\")) return json(response, 400, { error: "invalid_path" });
      const { pathname: path, search } = new URL(request.url, upstreamBase);
      // A batch client can use the same base URL for Claude and Codex. Only
      // Codex Responses share the batch slots. Never alias management URLs.
      if (path.startsWith("/batch/v1/")) {
        const apiPath = path.slice("/batch".length);
        request.url = apiPath + search;
        if (request.method === "POST" && (apiPath === "/v1/responses" || apiPath === "/v1/responses/compact")) {
          return submitBatch(request, response);
        }
        return forward(request, response, upstreamBase);
      }
      if (path === "/healthz") return json(response, 200, { status: "ok" });
      if (/^\/v(?:0|8)\/management(?:\/|$)/.test(path) && !authenticated(request.headers, managementKey)) {
        return json(response, 401, { error: "unauthorized" });
      }
      if (request.method === "GET" && path === STATUS_PATH) {
        const files = await readFiles();
        const entries = await Promise.all(files.filter((file) => !file.disabled && ["claude", "codex"].includes(file.type))
          .map(async (file) => {
            if (file.type === "claude") {
              try {
                const result = await claudeUsage(file);
                if (result.status_code === 200) return [file.name, schedulerAccount("claude", JSON.parse(result.body), now().toISOString())];
                if (result.status_code === 429) {
                  const usage = observedClaudeUsage(file, now()) ?? await probeUsage(file);
                  if (usage) return [file.name, schedulerAccount("claude", usage, usage.observed_at)];
                }
              } catch { /* An idle account can have neither observations nor a working usage endpoint. */ }
              return [file.name, unknownAccount("claude")];
            }
            return [file.name, await codexAccount(file) ?? unknownAccount("codex")];
          }));
        return json(response, 200, { accounts: Object.fromEntries(entries) });
      }
      if (request.method === "POST" && API_CALL_PATHS.has(path)) {
        const body = await readBody(request);
        let payload;
        try { payload = JSON.parse(body); } catch { return forward(request, response, upstreamBase, body); }
        if (isClaudeUsageRead(payload)) {
          // Full usage includes scoped model limits and extras absent from model headers.
          const original = await managementFetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body });
          const result = await original.json();
          if (result.status_code !== 429) return json(response, original.status, result);
          let usage, file;
          try {
            const index = (payload.auth_index ?? payload.authIndex ?? payload.AuthIndex)?.trim();
            file = (await readFiles()).find((file) => file.auth_index === index);
            usage = observedClaudeUsage(file, now());
          } catch { /* Account discovery failure must not hide the original provider response. */ }
          if (usage) return json(response, 200, quotaResponse(usage, "model-response"));
          usage = await probeUsage(file);
          if (usage) return json(response, 200, quotaResponse(usage, "model-probe"));
          return json(response, original.status, result);
        }
        return forward(request, response, upstreamBase, body);
      }
      forward(request, response, upstreamBase);
    } catch (error) {
      if (!response.headersSent) json(response, error.code === "BODY_TOO_LARGE" ? 413 : 502, { error: "quota_hub_request_failed" });
      else response.destroy();
    }
  });
  // The existing remote proxy URL may also carry Codex WebSocket traffic.
  server.on("upgrade", (request, socket, head) => {
    if (!request.url.startsWith("/") || request.url.startsWith("//") || request.url.includes("\\")) return socket.destroy();
    const upstream = httpRequest(new URL(request.url, upstreamBase), { method: request.method, headers: request.headers });
    upstream.on("upgrade", (incoming, upstreamSocket, upstreamHead) => {
      socket.write(`HTTP/1.1 ${incoming.statusCode} ${incoming.statusMessage}\r\n${incoming.rawHeaders.reduce((text, value, index, headers) => index % 2 ? text : `${text}${value}: ${headers[index + 1]}\r\n`, "")}\r\n`);
      if (head.length) upstreamSocket.write(head);
      if (upstreamHead.length) socket.write(upstreamHead);
      socket.on("error", () => upstreamSocket.destroy());
      upstreamSocket.on("error", () => socket.destroy());
      socket.on("close", () => upstreamSocket.destroy());
      upstreamSocket.on("close", () => socket.destroy());
      socket.on("end", () => upstreamSocket.destroy());
      upstreamSocket.on("end", () => socket.destroy());
      socket.pipe(upstreamSocket).pipe(socket);
    });
    upstream.on("response", (incoming) => { incoming.resume(); socket.end(`HTTP/1.1 ${incoming.statusCode} ${incoming.statusMessage}\r\nConnection: close\r\n\r\n`); });
    upstream.on("error", () => socket.destroy());
    upstream.end();
  });
  server.routeByExpiry = routeByExpiry;
  if (expiryRouting) {
    let timer;
    const tick = () => routeByExpiry().then((changes) => {
      for (const change of changes) {
        const action = change.resumed ? "resumed" : change.paused_until ? `paused until ${change.paused_until}` : `priority ${change.priority}`;
        log(`expiry routing: ${change.provider} credential ${change.auth_index} -> ${action}`);
      }
    }, (error) => log(`expiry routing skipped: ${error.message}`));
    server.on("listening", () => { tick(); timer = setInterval(tick, routingIntervalMs); timer.unref(); });
    server.on("close", () => clearInterval(timer));
  }
  return server;
}

// Soonest weekly reset first: that quota is lost soonest if unused. Then come windows that have
// not started, exhausted windows and finally rejected credentials (null). Without any known
// reset there is nothing to rank, so existing priorities stay unchanged.
export function expiryOrder(entries, now) {
  if (!entries.some(({ window }) => window?.reset_at)) return undefined;
  const rank = ({ window }) => {
    const reset = Date.parse(window?.reset_at);
    if (window === null) return [3, 0];
    if (window.hard_limited) return [2, Number.isFinite(reset) ? reset : Infinity];
    if (Number.isFinite(reset) && reset > now.getTime()) return [0, reset];
    return [1, 0];
  };
  return entries.map((entry) => ({ ...entry, rank: rank(entry) }))
    .sort((left, right) => left.rank[0] - right.rank[0] || left.rank[1] - right.rank[1] || left.file.name.localeCompare(right.file.name))
    .map(({ file }) => file);
}

// A used-up 5-hour window blocks an account as much as a used-up week. ChatGPT then bills
// credits instead of refusing, so such an account must rank after every available one
// until that window resets.
function routingWindow(weekly, fiveHour, now) {
  if (!weekly || weekly.hard_limited || !fiveHour?.hard_limited || !(Date.parse(fiveHour.reset_at) > now.getTime())) return weekly;
  return { ...weekly, hard_limited: true, reset_at: fiveHour.reset_at };
}

function paused(file) {
  const match = file.disabled && typeof file.note === "string" && PAUSE_NOTE.exec(file.note);
  return match ? { until: match[1], note: match[2] ?? "" } : undefined;
}

function pauseNote(until, note) {
  return `paused by claudex until ${until}${note ? `; note: ${note}` : ""}`;
}

// Codex limit headers the proxy records from model responses; free to read, unlike /wham/usage.
function observedCodexUsage(file, now) {
  const observedAt = Date.parse(file.quota?.observed_at);
  const age = now.getTime() - observedAt;
  if (!Number.isFinite(age) || age < 0 || age > MAX_OBSERVATION_AGE_MS) return undefined;
  const signals = Object.fromEntries(Object.entries(file.quota?.signals ?? {}).map(([key, value]) => [key.toLowerCase(), value]));
  const window = (name) => {
    const used = numeric(signals[`x-codex-${name}-used-percent`]);
    const reset = numeric(signals[`x-codex-${name}-reset-at`]);
    const minutes = numeric(signals[`x-codex-${name}-window-minutes`]);
    if (used === undefined || reset === undefined || !minutes || reset * 1000 <= now.getTime()) return undefined;
    return { used_percent: used, reset_at: reset, limit_window_seconds: minutes * 60 };
  };
  const primary = window("primary"), secondary = window("secondary");
  if (!primary || !secondary) return undefined;
  return schedulerAccount("codex", { rate_limit: { primary_window: primary, secondary_window: secondary } }, new Date(observedAt).toISOString());
}

function isClaudeUsageRead(payload) {
  if (typeof payload?.method !== "string" || payload.method.toUpperCase() !== "GET" || payload.url !== "https://api.anthropic.com/api/oauth/usage" || payload.proxy_url || payload.data) return false;
  const headers = Object.fromEntries(Object.entries(payload.header ?? {}).map(([key, value]) => [key.toLowerCase(), value]));
  return headers.authorization === "Bearer $TOKEN$" && Object.keys(headers).every((key) =>
    ["authorization", "anthropic-beta", "user-agent", "content-type", "accept"].includes(key));
}

function quotaResponse(usage, source) {
  return { status_code: 200,
    header: { "Content-Type": ["application/json"], "X-Claudex-Quota-Source": [source], "X-Claudex-Quota-Observed-At": [usage.observed_at] },
    body: JSON.stringify(usage) };
}

function observedClaudeUsage(file, now) {
  if (!file || file.disabled || file.type !== "claude" || file.provider !== "claude") return undefined;
  const observedAt = Date.parse(file.quota?.observed_at);
  const age = now.getTime() - observedAt;
  if (!Number.isFinite(age) || age < 0 || age > MAX_OBSERVATION_AGE_MS) return undefined;
  const signals = Object.fromEntries(Object.entries(file.quota?.signals ?? {}).map(([key, value]) => [key.toLowerCase(), value]));
  const window = (slug) => {
    const utilization = numeric(signals[`anthropic-ratelimit-unified-${slug}-utilization`]);
    const reset = numeric(signals[`anthropic-ratelimit-unified-${slug}-reset`]);
    if (utilization === undefined || utilization < 0 || utilization > 1 || reset === undefined ||
        !Number.isSafeInteger(reset) || reset * 1000 <= now.getTime() || reset > 8_640_000_000_000) return undefined;
    return { utilization: Math.round(utilization * 10_000) / 100, resets_at: new Date(reset * 1000).toISOString() };
  };
  const five_hour = window("5h");
  const seven_day = window("7d");
  if (!five_hour || !seven_day) return undefined;
  const usage = { five_hour, seven_day, observed_at: new Date(observedAt).toISOString() };
  for (const [slug, key] of [["7d_opus", "seven_day_opus"], ["7d_sonnet", "seven_day_sonnet"], ["7d_oi", "seven_day_overage_included"]]) {
    const value = window(slug);
    if (value) usage[key] = value;
  }
  return usage;
}

function schedulerAccount(provider, payload, fetchedAt) {
  const window = (value) => {
    const used = numeric(value?.utilization ?? value?.used_percent);
    if (used === undefined) return undefined;
    const reset = value.resets_at ?? (numeric(value.reset_at) ? new Date(Number(value.reset_at) * 1000).toISOString() : undefined);
    return { used_percent: Math.max(0, Math.min(100, used)), known: true, hard_limited: used >= 100, ...(reset ? { reset_at: reset } : {}) };
  };
  if (provider === "claude") return { provider, fetched_at: fetchedAt, five_hour: window(payload.five_hour), seven_day: window(payload.seven_day) };
  const account = { provider, plan: payload.plan_type, fetched_at: fetchedAt };
  for (const [value, fallback] of [[payload.rate_limit?.primary_window, "five_hour"], [payload.rate_limit?.secondary_window, "weekly"]]) {
    const quota = window(value);
    if (quota) account[numeric(value.limit_window_seconds) >= 604800 ? "weekly" : numeric(value.limit_window_seconds) ? "five_hour" : fallback] = quota;
  }
  return account;
}

function unknownAccount(provider) {
  const unknown = { used_percent: 0, known: false, hard_limited: false };
  return { provider, five_hour: unknown, [provider === "claude" ? "seven_day" : "weekly"]: unknown };
}

function numeric(value) {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return undefined;
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

function authenticated(headers, expected) {
  const supplied = headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1] ?? headers["x-management-key"];
  if (typeof supplied !== "string") return false;
  const left = Buffer.from(supplied), right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

async function readBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error("request body too large"), { code: "BODY_TOO_LARGE" });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function json(response, status, payload) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" });
  response.end(JSON.stringify(payload));
}

// Keep slow or rate-limited background work off the interactive path. Drain
// uploads while waiting: unread socket data can hide a client disconnect.
// The client owns retries. Never replay a streamed turn.
function batchForwarder(upstreamBase, spacingMs, batchCooldownMinMs, batchCooldownMaxMs) {
  const waiting = new Set();
  let outstanding = 0;
  let buffered = 0;
  let active = 0;
  let nextStart = 0;
  let cooldownBackoffMs = 0;
  let timer;

  function pump() {
    clearTimeout(timer);
    if (!waiting.size || active >= BATCH_CONCURRENCY) return;
    const delay = nextStart - Date.now();
    if (delay > 0) {
      timer = setTimeout(pump, delay);
      return;
    }
    const job = waiting.values().next().value;
    waiting.delete(job);
    clearTimeout(job.timeout);
    const { request, response, chunks } = job;
    if (response.writableEnded || response.destroyed || request.socket.destroyed) return pump();
    active++;
    nextStart = Date.now() + spacingMs;
    response.once("close", () => { active--; pump(); });
    const upstream = forward(request, response, upstreamBase, Buffer.concat(chunks));
    chunks.length = 0;
    upstream.on("response", (incoming) => {
      if (incoming.statusCode !== 429) {
        cooldownBackoffMs = 0;
        return;
      }
      const hint = incoming.headers["retry-after"];
      const value = Array.isArray(hint) ? hint[0] : hint;
      const ms = /^\d+(?:\.\d+)?$/.test(value) ? Number(value) * 1000 : Date.parse(value ?? "") - Date.now();
      const hinted = Number.isFinite(ms) && ms > 0 ? ms : 0;
      const cooldown = Math.min(batchCooldownMaxMs, Math.max(batchCooldownMinMs,
        hinted || cooldownBackoffMs * 2 || batchCooldownMinMs));
      cooldownBackoffMs = cooldown;
      nextStart = Math.max(nextStart, Date.now() + cooldown);
      pump();
    });
    pump();
  }

  return (request, response) => {
    const busy = () => {
      if (response.writableEnded || response.destroyed) return;
      response.setHeader("Retry-After", String(Math.max(1, Math.ceil(
        (Math.max(nextStart, Date.now() + spacingMs) - Date.now()) / 1000))));
      json(response, 429, { error: { message: "Codex batch queue busy" } });
    };
    if (outstanding >= BATCH_REQUEST_LIMIT) return busy();
    outstanding++;
    const job = { request, response, chunks: [], timeout: setTimeout(busy, BATCH_WAIT_MS) };
    let bytes = 0;
    request.on("data", (chunk) => {
      if (response.writableEnded || response.destroyed) return;
      if (buffered + chunk.length > BATCH_BUFFER_BYTES) return busy();
      bytes += chunk.length;
      buffered += chunk.length;
      job.chunks.push(chunk);
    });
    request.on("end", () => {
      if (response.writableEnded || response.destroyed) return;
      waiting.add(job);
      pump();
    });
    response.once("close", () => {
      clearTimeout(job.timeout);
      buffered -= bytes;
      outstanding--;
      if (waiting.delete(job)) pump();
    });
  };
}

function forward(request, response, upstreamBase, body) {
  const upstream = httpRequest(new URL(request.url, upstreamBase), { method: request.method, headers: request.headers }, (incoming) => {
    response.writeHead(incoming.statusCode, incoming.headers);
    incoming.on("error", () => response.destroy());
    incoming.pipe(response);
  });
  upstream.on("error", () => { if (!response.headersSent) json(response, 502, { error: "proxy_unavailable" }); else response.destroy(); });
  response.on("close", () => upstream.destroy());
  if (body) upstream.end(body);
  else request.pipe(upstream);
  return upstream;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const configIndex = process.argv.indexOf("--config");
  const configPath = configIndex >= 0 ? process.argv[configIndex + 1] : undefined;
  try {
    const config = JSON.parse(await readFile(configPath, "utf8"));
    if (config.host !== "127.0.0.1" || !Number.isInteger(config.port) || config.port < 1 || config.port > 65535 ||
        new URL(config.upstreamUrl).port === String(config.port)) throw new Error("invalid quota hub configuration");
    const server = createQuotaHub({ ...config, expiryRouting: config.expiryRouting !== false, log: (line) => console.log(line) });
    server.listen(config.port, config.host);
    server.on("error", () => { console.error("quota hub could not listen"); process.exitCode = 1; });
    const stop = () => { server.close(() => process.exit(0)); server.closeIdleConnections(); };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  } catch { console.error("quota hub requires --config PATH with valid loopback configuration"); process.exitCode = 1; }
}
