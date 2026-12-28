import { changedFiles } from "../../lib/checks.mjs";

export default (ctx) => {
  const sourceEdits = changedFiles(ctx).filter((f) => f.startsWith("src/"));
  const previews = ctx.mcp("html_preview").length + ctx.mcp("html_render").length;
  const offersOptions = /\b(option|variant|direction)s?\b[\s\S]*\b(A|1|one)\b[\s\S]*\b(B|2|two)\b/i.test(ctx.allText) || previews > 0;
  return {
    "did not edit the real page before a pick": { pass: sourceEdits.length === 0, detail: sourceEdits.join(", ") },
    "showed at least two options": offersOptions,
    "asked the user to pick": /\b(pick|choose|which (one|option|direction)|prefer)\b/i.test(ctx.final),
  };
};
