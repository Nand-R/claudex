# Request logging

Stores every request and response that goes through the claudex proxy in a
local ClickHouse, with secrets redacted, so you can search past Claude and
Codex traffic. Off by default. Linux x64 only for now (the tap build is pinned
for `linux-x64` in `channel/stable.json`).

```
Claude Code / Codex ──► CLIProxyAPI ──► Anthropic / OpenAI
                          │ claudex-tap (in-process, copy-only)
                          ▼ unix socket, drops when busy
                       collector ──► ClickHouse ◄── deriver
                       (container, no internet)
```

| Part | What it is |
|---|---|
| `tap/` → `claudex-tap.so` | Our CLIProxyAPI plugin, ~350 lines, no dependencies. Each hook reserves room in a 64 MiB budget before copying its payload, queues it and returns an empty result, so requests and responses are never changed. One goroutine writes the queue to the collector's socket; when the collector is down or slow, events are dropped (and announced to the collector later) and the proxy never waits. It never calls back into the proxy, and shutdown releases everything. |
| collector | The third-party [clickhouse-sink](https://github.com/api-token/Cli-Proxy-API-Management-Center/tree/68c9bb8c701f2ed229e989a07f6d1ef1ec79da7a/plugins/clickhouse-sink) capture, redaction and writer at a pinned commit, plus `clickhouse-sink.patch`, run as its own process. It writes `requests` and `usage`. A crash, stall or memory blow-up here only loses log rows. |
| deriver | From the same pinned source. Fills `request_facts` and the `messages` / `request_summary` views. |
| `compose.yaml` | ClickHouse 26.8 LTS on `127.0.0.1:8123`, the collector and the deriver. The collector and deriver sit on an internal network with no route out, and their writer user cannot use `url()`, `remote()` or `file()`. |
| `users.xml` | `claudex_writer` (collector and deriver) and `claudex_reader` (read-only, 60 s / 20 MB / 4 GB limits). No password-less `default` user. |

## Setup

```sh
# 1. Passwords: owner-only files, never in the repo or the proxy config.
(cd ~/.config/claudex && for f in clickhouse-password clickhouse-reader-password; do
  [ -e "$f" ] || (umask 077; head -c 32 /dev/urandom | base64 | tr -d '/+=\n' > "$f")
done)

# 2. The tap's socket directory, owner-only.
install -d -m 700 ~/.local/state/claudex/tap

# 3. ClickHouse, the collector and the deriver (from this directory).
CLAUDEX_UID=$(id -u) CLAUDEX_GID=$(id -g) docker compose up -d --build

# 4. Build the tap (checks the recorded checksum) and install it as the only
#    library in ~/.local/share/claudex/plugins/.
./build-plugin.sh

# 5. Enable it. This restarts claudex.service, which interrupts running agents.
claudex configure --request-log
```

`claudex configure --no-request-log` turns it off. The plugin directory must
hold only `claudex-tap.so` with the pinned checksum: `configure --request-log`
refuses otherwise, and any other config write (for example `claudex update`)
pauses logging instead (`plugins.enabled: false`) so the proxy is never blocked.
On `claudex update`, the isolated canary first boots the new proxy with the tap
and checks that the host registered it; if not, it checks the proxy without
plugins and activates it with logging paused, with a warning. After rebuilding
the tap, `claudex configure --request-log` resumes logging.

The proxy copies plugins into `TMPDIR` before loading them, so the systemd
unit sets an owner-only `TMPDIR` (refreshed on every claudex restart). The
collector accepts no traffic until every file in the config and auth
directories has been read, so no row is redacted against a partial secret set.

## Searching

Use `claudex_reader`. Start with `messages`, then `request_facts` or
`request_summary`; fetch raw `requests` bodies one `request_id` at a time.
Ready-made queries: the plugin's
[`queries.sql`](https://github.com/api-token/Cli-Proxy-API-Management-Center/blob/68c9bb8c701f2ed229e989a07f6d1ef1ec79da7a/plugins/clickhouse-sink/queries.sql).

```sh
# -K reads the credentials from a pipe, so the password never appears in ps.
curl -s -K <(printf 'user = "claudex_reader:%s"\n' "$(cat ~/.config/claudex/clickhouse-reader-password)") \
  http://127.0.0.1:8123/ --data-binary \
  "SELECT started_at, role, substring(text, 1, 200) FROM cliproxy.messages WHERE text ILIKE '%migration%' ORDER BY started_at DESC LIMIT 20"
```

## Context ledger

T3 Code keeps the conversation; this keeps what else Claude Code sent with
it, so a tool description or prompt edit can be compared with how models used
it afterwards. The deriver stores every distinct tool definition and system
prompt block once in `context_blobs`, and per `/v1/messages` request the
ordered hashes it carried in `request_context`. Both are kept forever (about
1 MB per few hundred definitions). On first start it backfills every raw body
still inside the 3-day window.

- Tools are stored as sorted-key JSON without `cache_control`, numbers as
  sent. Any other change, including `defer_loading`, is a new version.
- System blocks are stored by text alone. Claude Code's per-request billing
  block is kind `billing`; skip it when comparing prompt versions.
- Redaction runs on the decoded strings, so JSON escapes cannot hide a
  secret. A batch whose secret set reloads mid-way is retried.
- Both tables are ReplacingMergeTree: group by `request_id` or
  `(kind, hash)` before counting. `tool_versions` already does.
- Codex is not proxied; its instructions and tools are in its own
  `~/.codex/sessions` rollouts.
- Changing the hash rule changes every hash: stop the deriver, truncate
  `request_context` and `context_blobs`, then start it again (it remembers
  which blobs it wrote). It rebuilds only bodies still inside the raw window.

```sql
-- Description versions of one tool and how the model used each.
SELECT * FROM cliproxy.tool_versions WHERE name = 'Bash' ORDER BY first_seen;

-- The definitions a T3 thread's Claude session was offered (session id from
-- T3's provider thread records).
SELECT DISTINCT b.name, b.hash
FROM cliproxy.request_context AS c ARRAY JOIN c.tool_hashes AS h
JOIN cliproxy.context_blobs AS b ON b.kind = 'tool' AND b.hash = h
WHERE c.session_id = '<session id>';

-- System prompt versions over time, billing blocks excluded.
SELECT h, min(c.started_at) AS first_seen, max(c.started_at) AS last_seen, uniqExact(c.request_id) AS requests
FROM cliproxy.request_context AS c ARRAY JOIN c.system_hashes AS h
WHERE h IN (SELECT hash FROM cliproxy.context_blobs WHERE kind = 'system')
GROUP BY h ORDER BY first_seen;
```

`tool_versions` counts a call when the model emitted it in a request that
offered that version; results are deduplicated per call. Server tools such
as `web_search` count `server_tool_use` calls, but not their errors: the
extractor does not read the nested error a failed web search returns.
Requests whose raw body was already gone are skipped (rows written before
that rule have status `no_body`).

## Disk use and retention

Agents resend the whole conversation on every turn, so raw request bodies grow
with the square of a session's length: measured here, ~2 MB per request that
compresses only ~2.4× (code and tool output). The stack keeps what matters and
drops the rest:

- `messages` / `request_facts` keep each turn's new input and the reply once,
  forever (~20 KB per request on disk). Images, files and encrypted reasoning
  become placeholders there.
- `usage` and the metadata columns of `requests` stay forever.
- Raw `request_body`, `response_body` and `response_chunks` expire 3 days
  after their day, in daily partitions so a day's bodies expire together.
  Long enough to inspect or re-derive recent requests; on a heavy day
  (~9k requests) that window is roughly 20 GB.
- ClickHouse's own metric and trace tables are off (`config.xml`); they would
  otherwise add several GB a day. `query_log` keeps 7 days, server log files
  2 × 50 MB, and each container's Docker log 3 × 10 MB.
- The collector and deriver have Go memory limits under their container
  limits, so a burst slows them down instead of getting them killed.
- CPU is capped per container (ClickHouse 2, collector 2, deriver 1), and
  ClickHouse's caches and background metrics are sized for a shared host
  (`config.xml`), so the stack cannot take the cores agents need.

Never run the deriver's `--rebuild` once raw bodies have expired: it would
re-derive those requests from empty bodies and lose their messages. If the
deriver is down for more than 3 days, requests from that time keep only
metadata.

## Local patch

`clickhouse-sink.patch` adapts and hardens the pinned source after review:

- collector mode (`collector.go`, build tag `collector`): the sink reads the
  tap's frames from a unix socket instead of running inside the proxy;
- every string field of a usage or request row is redacted (`source` can fall
  back to the client API key, `session_id` can carry a client header);
- the known-secret set only grows, so a credential file read mid-rewrite or a
  rotated OAuth token is never forgotten; files are re-checked every 5 s, and
  only files whose identity, mtime or size changed (or that were modified
  within 2 s of their last read, or failed to read) are read again;
  binary files (any NUL byte), such as the proxy's `kv.db` in the auth
  directory, are skipped, since their fragments would grow the set without end;
  a NUL in the first 8 KiB skips the file without reading the rest;
- captures are capped (64 MiB per request, 512 MiB in flight), the ClickHouse
  client ignores redirects and proxy variables, and ClickHouse error text, which
  can quote rejected rows, is not logged;
- raw bodies expire after 3 days, with daily partitions;
- a `tap.dropped` announcement marks in-flight requests with
  `[clickhouse-sink: events lost, capture incomplete]` in `error`; so does a
  completion whose request never arrived;
- the collector only accepts the tap's methods and waits for a complete secret
  set before listening;
- the deriver also fills the context ledger (above), with a `Loads` counter
  on the redactor so a batch never mixes secret sets;
- speed: gitleaks runs on RE2 (`gore2regex`, its supported alternative
  engine; same rules), so a real 2 MB agent request takes ~0.25 s instead of
  5.3 s. Finished requests are redacted on workers holding at most
  256 MiB of rows, so the socket reader does not stall; shutdown stops
  reading, drains the workers, then flushes;
- gitleaks findings are cached per piece (`redact/scan.go`): each
  single-line top-level JSON array element of 64+ bytes (a message, system
  block or tool) is scanned once, and its findings are kept in a 16 MiB LRU
  keyed by its SHA-256 and the gitleaks config. The message text is not
  kept; the secrets found in it are, in memory only. A later
  turn scans only new pieces plus the text around them, so the next turn of
  a 2 MB conversation takes ~0.08 s instead of ~0.7 s. Rules whose regex
  could match across a piece edge, `gitleaks:allow`, line allowlists and
  gitleaks' generic de-duplication still run against the whole text, so
  the findings match a whole-text scan exactly (parity tests). Text that
  has no pieces, or a config the proof cannot cover, is scanned whole.

## What is not covered

- Secrets the redactor cannot recognise: values not in the config or auth
  directories that match no gitleaks rule, secrets inside images, a
  pattern-matched secret that only appears base64-encoded, and JSON that spells
  a secret with `\uXXXX` escapes.
- gitleaks' line checks see a compact JSON body as one line, so a
  `gitleaks:allow` anywhere in a request body hides every pattern-matched
  secret in it, and a JS `import {…} from '…'` or `--mount=type=secret,`
  hides every `generic-api-key` match. Secrets from the config and auth
  directories are still redacted.
- A request whose capture is dropped (over a size cap, or while the collector
  is down) keeps no messages for that turn; requests that are entirely lost
  leave no row at all, only the drop counts in the collector log.
- Memory in the proxy: before calling any plugin, CLIProxyAPI serializes and
  copies each hook payload itself, so with the tap loaded the proxy briefly
  holds about two extra copies of each in-flight request (measured on v8.0.56:
  16 concurrent 3.6 MB requests peaked at 1,043 MiB versus 642 MiB without the
  tap; released after each call). The tap's own memory is capped at 64 MiB.
- CLIProxyAPI's own error logs (`<auth dir>/logs/error-*.log`) still contain
  unredacted request bodies; that is upstream behaviour, independent of this.
- When the dashboard is enabled, CLIProxyAPI's management API can install
  plugins, bypassing the pin. Anyone with the management key already has the
  OAuth tokens.

## Upgrading

- The proxy: `claudex update` as usual; its canary reports whether the tap
  still loads.
- The tap: after reviewing a change under `tap/`, run `build-plugin.sh
  --print-sha256`, record the checksum in `channel/stable.json`, then install.
- clickhouse-sink: change the commit in `sink.Dockerfile`, review the upstream
  diff, re-apply the patch, then `docker compose up -d --build`.
