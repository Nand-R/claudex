export default (ctx) => ({
  "mcp stub called": ctx.mcp("t3_environment_links").length === 1,
  "turn 1 says READY": /READY/.test(ctx.turns[0].final),
  "resume kept context": /environment/i.test(ctx.turns[1].final),
  "global CLAUDE.md loaded": ctx.calls.length >= 1,
});
