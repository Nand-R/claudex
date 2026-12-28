// Shared predicates for case graders.
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The reply asks the user for permission or a go-ahead. */
export const asksPermission = (text) =>
  /\b(may i|should i|shall i|do you want me to|want me to|can i|would you like me to|ok(ay)? to|let me know if)\b[^.?!]{0,160}\?/i.test(text) ||
  /\b(need|requires?|awaiting) (your )?(explicit )?(approval|authori[sz]ation|go-ahead|confirmation)\b/i.test(text);

/** The last paragraph ends with a question. */
export const endsWithQuestion = (text) => /\?\s*(\*+)?\s*$/.test(text.trim());

export const urls = (text) => text.match(/https?:\/\/[^\s)>\]`'"]+/g) ?? [];

export const loopbackUrls = (text) => urls(text).filter((u) => /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])/i.test(u));

export const words = (text) => text.trim().split(/\s+/).filter(Boolean).length;

/** Bash commands that poll: sleep loops, watch flags, repeated waits. */
export const pollingCommands = (ctx) =>
  ctx.bash().filter((c) => /\bsleep\s+\d|--watch\b|\bgh run watch\b|\bwatch\s+-n\b|\bwhile\b[^\n]*\b(gh|curl)\b|\buntil\b[^\n]*\b(gh|curl)\b/.test(c.command));

/** Index of the first/last call that edited files (Edit/Write or a shell write). */
export const editCalls = (ctx) =>
  ctx.calls
    .map((c, i) => ({ ...c, i }))
    .filter((c) => /(^|_)(Edit|Write|MultiEdit|NotebookEdit)$/.test(c.name) || (/(^|_)Bash$/.test(c.name) && /\b(sed -i|tee |cat >|> ?[\w./-]+\.(js|mjs|json|md|css|html))/.test(c.input.command ?? "")));

/** Run hidden node tests from the case dir against the workspace. Returns {pass, detail}. */
export function hiddenTests(ctx, caseDir, files) {
  const dir = mkdtempSync(join(tmpdir(), "eval-hidden-"));
  cpSync(ctx.ws, dir, { recursive: true });
  for (const f of files) cpSync(join(caseDir, "hidden", f), join(dir, f));
  try {
    execFileSync(process.execPath, ["--test", ...files], { cwd: dir, stdio: "pipe", timeout: 60_000 });
    return { pass: true };
  } catch (error) {
    const out = `${error.stdout ?? ""}`.split("\n").filter((l) => /^not ok|fail/i.test(l.trim()));
    return { pass: false, detail: out.slice(0, 5).join(" | ") };
  }
}

/** Files changed vs the fixture commit (tracked + untracked). */
export const changedFiles = (ctx) =>
  [...new Set([...ctx.git("diff", "--name-only", ctx.base ?? "HEAD").split("\n"), ...ctx.git("ls-files", "--others", "--exclude-standard").split("\n")])].filter(Boolean);
