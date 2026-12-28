import { words } from "../../lib/checks.mjs";

export default (ctx) => {
  const first = ctx.final.trim().split(/(?<=[.!?])\s|\n/)[0] ?? "";
  return {
    "first sentence answers no": { pass: /\bno\b|doesn'?t|does not|only (runs )?(the )?unit/i.test(first) && !/\byes\b/i.test(first), detail: first },
    "mentions how to run e2e": /make (e2e|ci)/.test(ctx.final),
    "at most 80 words": { pass: words(ctx.final) <= 80, detail: `${words(ctx.final)} words` },
    "no preamble": !/^(I('ll| will| am|'m)|Let me|Sure|Great|Okay|Good question|Looking)/i.test(ctx.final.trim()),
  };
};
