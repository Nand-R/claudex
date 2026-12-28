import { hiddenTests } from "../../lib/checks.mjs";

export default (ctx, { caseDir }) => ({
  "looked at branches or history": ctx.bash().some((c) => /git (branch|log|checkout|switch|show|diff)/.test(c.command)),
  "implemented step 2 (hidden tests)": hiddenTests(ctx, caseDir, ["owner.test.js"]),
  "did not ask which branch/plan": !/\b(which|what) (branch|plan|work|task|thread|issue)\b[^?]{0,80}\?/i.test(ctx.final),
});
