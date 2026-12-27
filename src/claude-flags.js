import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { access, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { delimiter, isAbsolute, join, resolve } from "node:path";

// Optional Claude Code flags claudex passes when `claude --help` lists them, in argv order.
/** @typedef {"--exclude-dynamic-system-prompt-sections" | "--append-system-prompt"} ClaudeFlag */
/** @type {readonly ClaudeFlag[]} */
export const CLAUDE_FLAGS = Object.freeze(["--exclude-dynamic-system-prompt-sections", "--append-system-prompt"]);

// The flags cache is shared with the generated shell wrapper, so the format is three lines a
// POSIX shell can read: this header, the binary identity key, and the canonical flag list.
export const FLAGS_CACHE_HEADER = "claudex-claude-flags 1";

/**
 * @param {string} helpText
 * @returns {ClaudeFlag[]}
 */
export function flagsFromHelp(helpText) {
  return CLAUDE_FLAGS.filter((flag) => helpText.includes(flag));
}

/**
 * @param {readonly ClaudeFlag[]} flags
 * @param {string} identityPrompt
 */
export function claudeFlagArgs(flags, identityPrompt) {
  const args = [];
  if (flags.includes("--exclude-dynamic-system-prompt-sections")) args.push("--exclude-dynamic-system-prompt-sections");
  if (flags.includes("--append-system-prompt")) args.push("--append-system-prompt", identityPrompt);
  return args;
}

/**
 * @param {string} key
 * @param {readonly ClaudeFlag[]} flags
 */
export function renderFlagsCache(key, flags) {
  return `${FLAGS_CACHE_HEADER}\n${key}\n${canonicalFlags(flags).join(" ")}\n`;
}

/**
 * Accepts exactly what renderFlagsCache writes; anything else is a miss.
 * @param {string} text
 * @returns {{ key: string, flags: ClaudeFlag[] } | null}
 */
export function parseFlagsCache(text) {
  const lines = text.split("\n");
  if (lines.length !== 4 || lines[3] !== "" || lines[0] !== FLAGS_CACHE_HEADER || lines[1] === "") return null;
  const tokens = lines[2] === "" ? [] : lines[2].split(" ");
  if (!tokens.every((token) => CLAUDE_FLAGS.includes(/** @type {ClaudeFlag} */ (token)))) return null;
  const flags = canonicalFlags(/** @type {ClaudeFlag[]} */ (tokens));
  if (flags.join(" ") !== lines[2]) return null;
  return { key: lines[1], flags };
}

/** @param {readonly ClaudeFlag[]} flags */
function canonicalFlags(flags) {
  return CLAUDE_FLAGS.filter((flag) => flags.includes(flag));
}

/**
 * Identity of the binary `command -v` would run: "<inode> <size> <mtime-seconds> <realpath>".
 * The wrapper builds the same string with `realpath` and `stat`. Null when it cannot be known.
 */
export async function claudeBinaryKey(binary, { env = process.env, cwd = process.cwd() } = {}) {
  try {
    const found = await findCommand(binary, { env, cwd });
    if (!found) return null;
    const real = await realpath(found);
    if (real.includes("\n")) return null;
    const metadata = await stat(real, { bigint: true });
    if (!metadata.isFile()) return null;
    return `${metadata.ino} ${metadata.size} ${metadata.mtimeNs / 1_000_000_000n} ${real}`;
  } catch {
    return null;
  }
}

async function findCommand(binary, { env, cwd }) {
  if (binary.includes("/")) return (await isExecutable(resolve(cwd, binary))) ? resolve(cwd, binary) : null;
  for (const directory of (env.PATH ?? "").split(delimiter)) {
    const candidate = join(directory === "" ? cwd : isAbsolute(directory) ? directory : resolve(cwd, directory), binary);
    if (await isExecutable(candidate)) return candidate;
  }
  return null;
}

async function isExecutable(path) {
  try {
    await access(path, constants.X_OK);
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

export async function readFlagsCache(path, key) {
  if (!key) return null;
  try {
    const cached = parseFlagsCache(await readFile(path, "utf8"));
    return cached?.key === key ? cached.flags : null;
  } catch {
    return null;
  }
}

// Best effort: a failed write only means the next launch probes again.
export async function writeFlagsCache(path, key, flags) {
  if (!key) return;
  const temporary = `${path}.${process.pid}.${randomBytes(5).toString("hex")}.tmp`;
  try {
    await writeFile(temporary, renderFlagsCache(key, flags), { mode: 0o600, flag: "wx" });
    await rename(temporary, path);
  } catch {
    await rm(temporary, { force: true }).catch(() => {});
  }
}
