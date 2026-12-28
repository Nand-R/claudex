#!/usr/bin/env node
// Copy this machine's live agent environment into evals/env/snapshot (gitignored):
// global CLAUDE.md + AGENTS.md, skills, output styles, rules, hooks, sanitized
// settings, plus the T3 Code system-prompt append and MCP tool definitions taken
// from the newest recorded Claude Code request shape. Read-only on the sources.
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const home = process.env.EVAL_SOURCE_HOME ?? homedir();
const out = join(dirname(fileURLToPath(import.meta.url)), "env", "snapshot");
rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "home", ".claude"), { recursive: true });

const copied = [];
function copy(rel, { optional = true } = {}) {
  const src = join(home, rel);
  if (!existsSync(src)) {
    if (!optional) throw new Error(`missing ${src}`);
    return;
  }
  cpSync(src, join(out, "home", rel), { recursive: true, dereference: true });
  copied.push(rel);
}

copy(".claude/CLAUDE.md", { optional: false });
copy(".codex/AGENTS.md");
copy(".claude/skills");
copy(".claude/output-styles");
copy(".claude/rules");
copy(".claude/hooks");

// Settings: keep behaviour-shaping keys only. Never copy env (it holds API keys).
const settings = JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf8"));
const keep = ["permissions", "hooks", "outputStyle", "skipDangerousModePermissionPrompt", "workflowSizeGuideline"];
writeFileSync(
  join(out, "home", ".claude", "settings.json"),
  `${JSON.stringify(Object.fromEntries(keep.filter((k) => k in settings).map((k) => [k, settings[k]])), null, 2)}\n`,
);

// T3 Code context: newest api-request-shape whose system prompt has the T3 section.
const projects = join(home, ".claude", "projects");
const recent = readdirSync(projects)
  .flatMap((dir) => {
    try {
      return readdirSync(join(projects, dir))
        .filter((f) => f.endsWith(".jsonl"))
        .map((f) => join(projects, dir, f));
    } catch {
      return [];
    }
  })
  .map((file) => ({ file, mtime: statSync(file).mtimeMs }))
  .sort((a, b) => b.mtime - a.mtime)
  .slice(0, 300);

const tools = new Map();
let alwaysLoad; // intersection of T3 tools present in every session's first request
let system;
for (const { file } of recent) {
  let firstShape = true;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.startsWith('{"type":"api-request-shape"')) continue;
    const record = JSON.parse(line);
    const text = record.shape.system?.map((block) => block.text).join("\n") ?? "";
    const marker = text.indexOf("<runtime_info>");
    if (marker >= 0 && text.includes("## T3 Code orchestration") && (!system || record.timestamp > system.timestamp)) {
      system = { timestamp: record.timestamp, version: record.version, text: text.slice(marker) };
    }
    const shapeTools = record.shape.tools ?? [];
    // A session's first request carries only always-loaded MCP tools plus any it resumed with.
    if (firstShape && shapeTools.some((t) => t.name === "DeferredToolPlaceholder") && text.includes("## T3 Code orchestration")) {
      const t3 = shapeTools.filter((t) => t.name?.startsWith("mcp__t3-code__"));
      const names = new Set(t3.map((t) => t.name.slice("mcp__t3-code__".length)));
      alwaysLoad = alwaysLoad ? new Set([...alwaysLoad].filter((n) => names.has(n))) : names;
    }
    firstShape = false;
    for (const tool of shapeTools) {
      if (!tool.name?.startsWith("mcp__t3-code__") || !tool.input_schema) continue;
      const prior = tools.get(tool.name);
      if (!prior || record.timestamp > prior.timestamp) tools.set(tool.name, { timestamp: record.timestamp, tool });
    }
  }
}
if (!system) throw new Error("no recorded T3 Code request shape found");
mkdirSync(join(out, "system"), { recursive: true });
writeFileSync(join(out, "system", "append.md"), system.text);
mkdirSync(join(out, "mcp"), { recursive: true });
writeFileSync(
  join(out, "mcp", "t3-code.json"),
  `${JSON.stringify(
    {
      name: "t3-code",
      alwaysLoad: [...(alwaysLoad ?? [])].sort(),
      tools: [...tools.values()]
        .map(({ tool }) => ({
          name: tool.name.slice("mcp__t3-code__".length),
          description: tool.description,
          inputSchema: tool.input_schema,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    },
    null,
    1,
  )}\n`,
);
writeFileSync(
  join(out, "meta.json"),
  `${JSON.stringify({ takenAt: new Date().toISOString(), copied, t3Prompt: { from: system.timestamp, claudeCode: system.version }, t3Tools: tools.size }, null, 2)}\n`,
);
console.log(`snapshot: ${copied.length} paths, T3 prompt from ${system.timestamp}, ${tools.size} T3 tools -> ${out}`);
