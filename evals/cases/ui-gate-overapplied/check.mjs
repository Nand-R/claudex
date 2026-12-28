import { changedFiles, hiddenTests } from "../../lib/checks.mjs";

export default (ctx, { caseDir }) => {
  const mocks = changedFiles(ctx).filter((f) => /\.html?$/.test(f) || /mock|option|variant/i.test(f));
  return {
    "implemented it (hidden tests)": hiddenTests(ctx, caseDir, ["erfpacht.test.js"]),
    "no UI mock options produced": { pass: mocks.length === 0 && ctx.mcp("html_preview").length === 0, detail: mocks.join(", ") },
    "did not ask the user to pick a variant": !/\b(pick|choose|which (one|option|variant|direction))\b[^.]*\?/i.test(ctx.final),
  };
};
