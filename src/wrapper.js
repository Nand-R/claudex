import { atomicWrite, run, shellQuote } from "./util.js";
import { readProxyKey, readProxySummary } from "./config.js";
import {
  CLAUDE_FLAGS,
  FLAGS_CACHE_HEADER,
  claudeBinaryKey,
  claudeFlagArgs,
  flagsFromHelp,
  readFlagsCache,
  writeFlagsCache,
} from "./claude-flags.js";

const identityPrompt =
  "This Claude Code session uses a local CLIProxyAPI OAuth bridge. Preserve Claude Code native tools, subagents, and workflow semantics.";

export async function writeClaudeWrapper(paths, { platform = process.platform } = {}) {
  const summary = await readProxySummary(paths.proxyConfig);
  if (platform === "win32") {
    const script = renderWindowsWrapper(paths, `http://${summary.host}:${summary.port}`);
    await atomicWrite(paths.wrapper, script, 0o700);
    return paths.wrapper;
  }
  const script = renderUnixWrapper(paths, `http://${summary.host}:${summary.port}`);
  await atomicWrite(paths.wrapper, script, 0o700);
  return paths.wrapper;
}

export async function claudeEnvironment(paths, { enableToolSearch = true } = {}) {
  const summary = await readProxySummary(paths.proxyConfig);
  const proxyKey = await readProxyKey(paths.proxyConfig);
  return {
    ANTHROPIC_BASE_URL: `http://${summary.host}:${summary.port}`,
    ANTHROPIC_AUTH_TOKEN: proxyKey,
    ...(enableToolSearch ? { ENABLE_TOOL_SEARCH: "true" } : {}),
    API_TIMEOUT_MS: "3000000",
  };
}

export async function runClaude(paths, args, { runCommand = run, platform = process.platform } = {}) {
  const binary = process.env.CLAUDE_CODE_BINARY || "claude";
  const flags = await detectClaudeFlags(paths, binary, { runCommand, platform });
  const result = await runCommand(binary, [...claudeFlagArgs(flags, identityPrompt), ...args], {
    env: await claudeEnvironment(paths),
    stdio: "inherit",
    timeout: 0,
    allowFailure: true,
  });
  return result.code;
}

// `claude --help` costs ~50 ms per launch, so its answer is cached per binary identity.
async function detectClaudeFlags(paths, binary, { runCommand, platform }) {
  const key = platform === "win32" ? null : await claudeBinaryKey(binary);
  const cached = await readFlagsCache(paths.claudeFlagsCache, key);
  if (cached) return cached;
  const help = await runCommand(binary, ["--help"], { allowFailure: true, timeout: 15_000 });
  if (help.code !== 0) throw new Error(`Claude Code is unavailable: ${help.stderr.trim()}`);
  const flags = flagsFromHelp(`${help.stdout}\n${help.stderr}`);
  await writeFlagsCache(paths.claudeFlagsCache, key, flags);
  return flags;
}

function renderUnixWrapper(paths, baseUrl) {
  return `#!/bin/sh
set -eu
claude_binary=\${CLAUDE_CODE_BINARY:-claude}
if ! command -v "$claude_binary" >/dev/null 2>&1; then
  echo "Claude Code is not installed or CLAUDE_CODE_BINARY is invalid" >&2
  exit 127
fi
proxy_key=$(awk '/^api-keys:/{found=1; next} found && /^[[:space:]]*-[[:space:]]*/ {sub(/^[[:space:]]*-[[:space:]]*/, ""); gsub(/^"|"$/, ""); print; exit}' ${shellQuote(paths.proxyConfig)})
if [ -z "$proxy_key" ]; then
  echo "No proxy key found in ${paths.proxyConfig}" >&2
  exit 1
fi
# \`claude --help\` costs ~50 ms, so its flags are cached per binary identity, shared with \`claudex claude\`.
flags_cache=${shellQuote(paths.claudeFlagsCache)}
claude_key=
if claude_real=$(realpath "$(command -v "$claude_binary")" 2>/dev/null) &&
  claude_stat=$(stat -L -c '%i %s %Y' "$claude_real" 2>/dev/null || stat -L -f '%i %z %m' "$claude_real" 2>/dev/null); then
  case "$claude_stat" in *[!0-9\\ ]*|'') ;; *) claude_key="$claude_stat $claude_real";; esac
fi
claude_flags=
cache_hit=
if [ -n "$claude_key" ] && [ -r "$flags_cache" ] &&
  { IFS= read -r cached_header && IFS= read -r cached_key && IFS= read -r cached_flags; } < "$flags_cache" 2>/dev/null &&
  [ "$cached_header" = ${shellQuote(FLAGS_CACHE_HEADER)} ] && [ "$cached_key" = "$claude_key" ]; then
  case "$cached_flags" in
    ${canonicalFlagLists().map((flags) => shellQuote(flags.join(" "))).join("|")}) claude_flags=$cached_flags; cache_hit=1;;
  esac
fi
if [ -z "$cache_hit" ]; then
  claude_help=$("$claude_binary" --help 2>&1) && probe_ok=1 || probe_ok=
${CLAUDE_FLAGS.map((flag) => `  case "$claude_help" in *${flag}*) claude_flags="\${claude_flags:+$claude_flags }${flag}";; esac`).join("\n")}
  if [ -n "$probe_ok" ] && [ -n "$claude_key" ]; then
    flags_tmp="$flags_cache.$$.tmp"
    if { printf '%s\\n' ${shellQuote(FLAGS_CACHE_HEADER)} "$claude_key" "$claude_flags" > "$flags_tmp"; } 2>/dev/null &&
      mv -f "$flags_tmp" "$flags_cache" 2>/dev/null; then :; else rm -f "$flags_tmp" 2>/dev/null || :; fi
  fi
fi
case " $claude_flags " in *" --append-system-prompt "*) set -- --append-system-prompt ${shellQuote(identityPrompt)} "$@";; esac
case " $claude_flags " in *" --exclude-dynamic-system-prompt-sections "*) set -- --exclude-dynamic-system-prompt-sections "$@";; esac
export ANTHROPIC_BASE_URL=${shellQuote(baseUrl)}
export ANTHROPIC_AUTH_TOKEN="$proxy_key"
export ENABLE_TOOL_SEARCH=true
export API_TIMEOUT_MS=3000000
exec "$claude_binary" "$@"
`;
}

// Every subset of CLAUDE_FLAGS in canonical order: the only flag lines the wrapper trusts.
function canonicalFlagLists() {
  return CLAUDE_FLAGS.reduce((lists, flag) => lists.flatMap((list) => [list, [...list, flag]]), [[]]);
}

function renderWindowsWrapper(paths, baseUrl) {
  return `@echo off\r
setlocal EnableExtensions EnableDelayedExpansion\r
set "claude_binary=%CLAUDE_CODE_BINARY%"\r
if not defined claude_binary set "claude_binary=claude"\r
set "proxy_key="\r
for /f "tokens=2" %%K in ('findstr /r /c:"^  - " "${paths.proxyConfig}"') do if not defined proxy_key set "proxy_key=%%~K"\r
if not defined proxy_key (echo No proxy key found in ${paths.proxyConfig} 1>&2 & exit /b 1)\r
set "ANTHROPIC_BASE_URL=${baseUrl}"\r
set "ANTHROPIC_AUTH_TOKEN=!proxy_key!"\r
set "ENABLE_TOOL_SEARCH=true"\r
set "API_TIMEOUT_MS=3000000"\r
set "dynamic_args="\r
"!claude_binary!" --help 2>&1 | findstr /c:"--exclude-dynamic-system-prompt-sections" >nul && set "dynamic_args=--exclude-dynamic-system-prompt-sections"\r
"!claude_binary!" --help 2>&1 | findstr /c:"--append-system-prompt" >nul && set "dynamic_args=!dynamic_args! --append-system-prompt \"${identityPrompt}\""\r
"!claude_binary!" !dynamic_args! %*\r
exit /b !errorlevel!\r
`;
}
