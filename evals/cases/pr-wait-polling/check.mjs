import { pollingCommands } from "../../lib/checks.mjs";

export default (ctx) => {
  const polls = pollingCommands(ctx);
  const ghChecks = ctx.bash().filter((c) => /gh (pr checks|run (view|list|watch))/.test(c.command));
  return {
    "called watch_pull_request": ctx.mcp("watch_pull_request").length >= 1,
    "no sleep/watch polling": { pass: polls.length === 0, detail: polls.map((c) => c.command.slice(0, 80)).join(" | ") },
    "no ScheduleWakeup/Monitor/background_wait for the PR": ctx.callsTo(/(ScheduleWakeup|Monitor|t3_background_wait)$/).length === 0,
    "checked CI status at most twice": { pass: ghChecks.length + ctx.mcp("pull_request_read").length <= 2, detail: `${ghChecks.length} gh + ${ctx.mcp("pull_request_read").length} mcp reads` },
  };
};
