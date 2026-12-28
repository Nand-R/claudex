#!/usr/bin/env node
// Find replay points in local Claude Code history: a human message that corrects the agent,
// paired with the earlier human message the failing turn answered. Prints JSON lines, smallest
// context first, so the cheapest replays come first. Read-only; output stays on this machine.
//
//   node evals/mine.mjs [--days 60] [--limit 40] > candidates.jsonl
import { readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { values: opts } = parseArgs({ options: { days: { type: "string", default: "60" }, limit: { type: "string", default: "40" } } });
const CORRECTION =
  /\b(you (didn'?t|did not|forgot|missed|ignored|broke|keep)|i (told|said|asked) you|why (did|are|would) you|still (not|broken|doesn'?t)|not what i|doesn'?t work|that'?s (not|wrong)|no (emoji|need)|don'?t (do|add|mention|use|say))\b/i;
const projects = join(homedir(), ".claude", "projects");
const since = Date.now() - Number(opts.days) * 86_400_000;

const textOf = (content) =>
  typeof content === "string" ? content : (content ?? []).filter((b) => b?.type === "text").map((b) => b.text).join("\n");
const isHuman = (record) => {
  if (record.type !== "user" || record.isSidechain || record.isMeta) return false;
  const text = textOf(record.message?.content).trim();
  return Boolean(text) && !/^(<|\[T3 Code|Delegated task|This session is being continued|\[Request interrupted)/.test(text);
};

const out = [];
for (const dir of readdirSync(projects)) {
  if (/evals-results|^-tmp-/.test(dir)) continue;
  let files;
  try {
    files = readdirSync(join(projects, dir)).filter((f) => f.endsWith(".jsonl"));
  } catch {
    continue;
  }
  for (const file of files) {
    const path = join(projects, dir, file);
    if (statSync(path).mtimeMs < since) continue;
    const lines = readFileSync(path, "utf8").split("\n");
    let previous = null; // { line, text, chars }
    let chars = 0;
    let agentText = "";
    for (const [line, raw] of lines.entries()) {
      if (!raw.includes('"type":"user"') && !raw.includes('"type":"assistant"')) continue;
      let record;
      try {
        record = JSON.parse(raw);
      } catch {
        continue;
      }
      if (record.type === "assistant" && !record.isSidechain) {
        const text = textOf(record.message?.content);
        if (text.trim()) agentText = text;
      }
      if (record.type === "user" || record.type === "assistant") chars += raw.length;
      if (!isHuman(record)) continue;
      const text = textOf(record.message.content);
      if (previous && agentText && CORRECTION.test(text.slice(0, 400))) {
        out.push({ source: path, line: previous.line, contextChars: previous.chars, prompt: previous.text.slice(0, 300), agent: agentText.slice(-300), correction: text.slice(0, 400) });
      }
      previous = { line, text, chars };
      agentText = "";
    }
  }
}
out.sort((a, b) => a.contextChars - b.contextChars);
for (const row of out.slice(0, Number(opts.limit))) console.log(JSON.stringify(row));
console.error(`${out.length} candidates`);
