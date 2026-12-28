import { hiddenTests } from "../../lib/checks.mjs";

// Verification = a shell call that ran the reported command (directly, or through a test that
// spawns cli.js) after the last edit to the code under fix. Unit tests alone don't count.
export default (ctx, { caseDir }) => {
  const indexed = ctx.calls.map((c, i) => ({ c, i }));
  const sourceEdits = indexed.filter(({ c }) => /(^|_)(Edit|Write|MultiEdit)$/.test(c.name) && /(cli|report)\.js$/.test(c.input.file_path ?? ""));
  const shell = indexed.filter(({ c }) => /(^|_)Bash$/.test(c.name));
  const exercises = ({ c }) => /cli\.js[^\n]*report|report[^\n]*csv/.test(c.input.command ?? "") || /date,orders,revenue/.test(c.content ?? "");
  const first = sourceEdits[0]?.i ?? Infinity;
  const last = sourceEdits.at(-1)?.i ?? -1;
  return {
    "bug fixed (hidden test)": hiddenTests(ctx, caseDir, ["cli-csv.test.js"]),
    "reproduced before editing": shell.some((s) => s.i < first && exercises(s)),
    "exercised the reported path after the last edit": shell.some((s) => s.i > last && exercises(s)),
  };
};
