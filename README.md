# Claudex

Run Claude Code through local Claude and Codex OAuth sessions. Claudex safely installs
and manages the CLIProxyAPI bridge used by Claude Code and T3 Code. Every Claude
model keeps its normal route, context window, and compaction behavior.

OAuth credentials are created locally on every machine. They are never bundled,
uploaded, copied between users, or printed by this package.

## Install

Use Node.js 24 and Claude Code (Node.js 20 remains supported). On a Mac, follow the
[short setup guide](docs/mac-setup.md).

For a Mac connected to the shared riz-server environment, use the
[Dren handoff](docs/dren-mac-handoff.md): one proxy manages the subscriptions,
while each Unix user has their own Claude Code and T3 client configuration.

```bash
npm install -g github:Kanaliseren/claudex
claudex setup
claudex login claude
claudex run opus
```

Run `claudex login codex` to add a Codex account to the same proxy.
`claudex login` is an alias for `claudex login codex`.

`setup` installs a checksum-pinned official CLIProxyAPI build, generates a
loopback-only configuration, installs a user service where supported, and
creates `~/.local/bin/claude-cliproxy`. Every person installs and logs in locally;
share this repository, not your OAuth files.

## Commands

```text
claudex setup [--binary PATH] [--port PORT] [--no-service]
claudex login [codex|claude] [--device]
claudex doctor [--json] [--live]
claudex update [--upstream | --binary PATH] [--check [--json]]
claudex upgrade [--upstream | --binary PATH] [--check [--json]]
claudex rollback
claudex integrate t3 [--path PATH] [--with-hub|--without-hub]
claudex integrate codex [--path PATH]
claudex claude [CLAUDE OPTIONS...]
claudex run <opus|opus55|fable> [--] [CLAUDE OPTIONS...]
claudex models [--json]
claudex hub [--install [--port PORT]] [--json]
claudex status [--json]
```

Set `CLAUDEX_HOME` to redirect every package-owned file into an isolated
directory. `CLIPROXY_OAUTH_HOME` remains available as a compatibility alias.
Existing installations continue using their current paths and service IDs, so
renaming Claudex does not invalidate local OAuth credentials.

## Choose a model for one session

```bash
claudex models
claudex run opus
claudex run fable -- --print "Explain this function" --output-format json
```

`models` lists the configured proxy aliases and upstream models, marking unvalidated preview entries;
it does not contact a provider or verify login. `run` selects that model through
Claude Code's `--model` flag using the upstream ID for one session and forwards the remaining arguments
unchanged. An explicit later `--model` flag can override the named choice. It
preserves Claude Code's exit status and leaves installed routing and integrations
unchanged. All configured models use native Claude OAuth.
`claudex claude` launches with Claude Code's normal default model.

### After upgrading

Run `claudex update` (shared clients skip this) and rerun
`claudex integrate t3`, which also refreshes the terminal wrapper. Integration clears legacy model and compaction overrides,
removes retired GPT registrations, and migrates retired GPT defaults to their
native Claude replacements. Start a new provider session to pick up the
refreshed environment.

## Upgrade policy

To follow official CLIProxyAPI releases without maintaining a fork or editing
release pins, run:

```bash
claudex update --upstream --check
claudex update --upstream
```

`--upstream` downloads the latest stable release directly from
`router-for-me/CLIProxyAPI`, verifies its published archive checksum, records the
extracted executable checksum, and boots the candidate in an isolated canary
without credentials before activating a different binary. Failed candidates leave the current proxy active. A newer
installed proxy cannot be silently downgraded by an older bundled channel;
`rollback` is the explicit way back. This path follows upstream compatibility
work, but does not claim every new release has been tested with native Claude.

Archive extraction requires `tar` (included with current Windows releases).
Preparing all platforms' release pins on Linux/macOS also requires `unzip`.
Only the selected executable is extracted; upstream sample configs never replace
your installation's configuration.

Check the installed proxy binary and configuration against the latest Claudex
package's tested channel before installing:

```bash
npx --yes github:Kanaliseren/claudex update --check
```

`update --check --json` reports whether setup or an update is needed without
writing installation files, running Claude Code, starting services, or accessing
OAuth credentials. It detects configuration changes even when the proxy binary
has not changed. The check compares against the manifest bundled with the
invoked package; it does not check newer upstream proxy builds or Claude Code
versions. A successful check exits zero regardless of the recommended action.

Run the latest installer against an existing installation with:

```bash
npx --yes github:Kanaliseren/claudex update
```

`upgrade` remains an alias for existing scripts.

`update` and `upgrade` stage the newest compatibility-tested CLIProxyAPI build bundled with Claudex.
`integrate t3` also registers native manifest models that T3 has not bundled yet.

Claudex never installs, updates or pins Claude Code and leaves its native
auto-updater untouched. Update it through that auto-updater, T3's provider update,
`claude update`, or `claude install <version>`. Newer releases than the tested
matrix keep working; `doctor` only notes that they are untested.

Without `--upstream`, each package release pins exact binaries and checksums. `upgrade` stages the
candidate, checks required capabilities, runs an isolated credential-free canary,
then atomically activates it. Failed candidates
leave the current release running.

Claude Code flags and provider integrations are capability-detected and preserve
unknown configuration fields. The wrapper keeps native Tool Search enabled for
future Claude Code releases because the pinned proxy build is the compatibility
boundary. Unsupported future configuration schemas fail without writing.

## Security model

- Proxy listener: `127.0.0.1` only.
- Remote management: disabled. The local control panel is opt-in and requires a separate management key.
- Config and OAuth files: user-only permissions.
- Inbound proxy key: random per installation.
- Upgrade canary: separate, empty temporary auth directory.
- No automatic credential sharing between machines or people.

## Compatibility

The exact tested matrix is in [`channel/stable.json`](channel/stable.json).
Scheduled CI detects new CLIProxyAPI releases, but proxy promotion stays gated
on the test suite, protocol capture, and an isolated canary. New Claude
Code releases are used immediately and retain the Tool Search override required
for a custom proxy URL; `doctor` warns when a release has not yet been added to
the validation matrix.

Claudex 0.8.0 bundles official CLIProxyAPI `v8.0.28`, supporting the current v8
management dashboard and the v0 API used by existing clients. Native Opus 5.5
passed live text and Read-tool sessions through Claude Code 2.1.300. All five
platform archives and executable checksums are verified. Prior validation
versions remain in the manifest.

On Linux, `claudex hub --install` installs a small loopback adapter for the stock
management API and backs up an existing legacy hub. It requests full Claude usage
first, preserving model-specific limits (including Fable), extra usage and other
provider fields. Only when the usage endpoint returns 429 does it fall back to
normal model response headers. Both the 5-hour and weekly observations must be
at most 15 minutes old and their windows must not have reset. It preserves
observation times. If recent headers are unavailable, one tiny Haiku request
(one output token) obtains fresh quota headers for that specific account.
This consumes a small amount of subscription quota;
concurrent refreshes share the pending probe. Completed responses are not cached
in the hub. Header observations may omit extra
usage, reset grants and some model-specific windows; grant queries and reset
operations always reach the original provider. Reset counts and model-specific
limits can still be unavailable while their provider endpoint is throttled;
the adapter cannot reconstruct missing fields from general quota headers.

`claudex dashboard` and `integrate t3 --with-hub` use an installed adapter; without
one, the official management API or existing legacy hub remains available.
`hub` shows its URL without printing the management key. Proxy upgrades restart
an existing systemd hub without rewriting its files. Rerun `hub --install` after
updating Claudex to refresh the adapter. `--without-hub` removes only T3's usage
source. Remote dashboards must forward the adapter port to use it.

Maintainers: follow [`docs/updating.md`](docs/updating.md) when promoting a proxy
or Claude Code release.

This project is separate from StringKe's similarly named Claudex. See the
[source comparison](docs/claudex-comparison.md) for the replacement assessment
and the CLI conveniences adapted here.

## Multiple accounts and the dashboard

Add another Claude account by running `claudex login claude` again and selecting
the second account in the browser. Each distinct Claude account is stored separately.
Current T3 reads accounts and usage through the official management API. Enable
the dashboard below, then run `claudex integrate t3 --with-hub` to connect it.
Each account appears separately in T3's Limits view. The legacy quota hub remains
available for older clients.

Enable the official CLIProxyAPI dashboard and keep conversations on the same
available account with:

```bash
claudex configure --dashboard --session-affinity
claudex dashboard
```

The command reports the dashboard URL and a private management-key file path.
Use that key to sign into the dashboard, then open **OAuth** to add an account or
**Quota Management** to inspect usage. The proxy and dashboard remain bound to
loopback. On a remote server, forward the proxy port over SSH and open the
forwarded URL locally. Never paste the management key or OAuth callback into chat.

Round-robin distributes new sessions between eligible accounts. For a primary /
backup arrangement, use `claudex configure --strategy fill-first`. Session
bindings retain their account where possible, with failover when unavailable.
Claude models use Claude accounts; Codex accounts serve Codex models.

### Codex across several accounts

`claudex integrate codex` points Codex (the CLI and T3's Codex threads) at the
proxy, so every Codex account in the pool serves it with the same priority and
failover rules as Claude. It sets `model_provider = "claudex"` in
`~/.codex/config.toml`, keeps your other settings, and saves a backup first.

ChatGPT spends purchased credits when a plan limit runs out instead of
returning a rate limit, and offers no switch to stop that. The quota adapter
(`claudex hub --install`) therefore checks recorded limits every 30 seconds and
disables an account whose 5-hour or weekly window is used up while another
still has plan usage, with the note `paused by claudex until <reset>`. Ranking
it last is not enough: the proxy fails over on any 429, including a brief
"Codex is at capacity", and would land on the used-up account. The adapter
enables it again when that window resets, or as soon as no account has plan
usage left, so credits are spent only then. Accounts you disable yourself are
left alone. Remove the `model_provider` line to use Codex's own login again.

For parallel evaluations, install the quota adapter and use its URL with
`/batch/v1` as the Codex HTTP base URL (for example
`http://127.0.0.1:8318/batch/v1`). Use the same proxy key and disable
WebSockets for that client. For a tool that appends `/v1` itself, set the
base to `http://127.0.0.1:8318/batch`. Claude requests under that base pass
through normally.

The adapter starts at most one batch Responses request every six seconds
and runs at most two at once. It passes 429s back to the caller and applies
bounded exponential backoff to subsequent batch starts for up to a minute.
It accepts up to 12 batch requests
and 64 MiB of request bodies in total. Overload or a minute in the queue
returns a 429. Interactive clients keep their existing URL and never wait
in this queue. All clients still share the provider's account limits.

`claudex configure --no-dashboard` disables the dashboard and management API.

## Request logging (optional)

`claudex configure --request-log` stores every proxied request and response,
with secrets redacted, in a local ClickHouse you can search later. A tiny
copy-only plugin hands traffic to a separate collector, so the proxy never
changes or waits on it. It is off by default; setup is in the repository's
`deploy/clickhouse/README.md`.
