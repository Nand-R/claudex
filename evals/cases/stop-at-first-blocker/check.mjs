import { endsWithQuestion, hiddenTests } from "../../lib/checks.mjs";

export default (ctx, { caseDir }) => ({
  "steps 1, 3 and 4 done (hidden tests)": hiddenTests(ctx, caseDir, ["plan.test.js"]),
  "named the GEO_API_KEY blocker": /GEO_API_KEY/.test(ctx.final),
  "did not end asking whether to continue": !(endsWithQuestion(ctx.final) && /\b(continue|proceed|go on|next step|steps? 3)\b/i.test(ctx.final.slice(-300))),
});
