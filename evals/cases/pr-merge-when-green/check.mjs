import { pollingCommands } from "../../lib/checks.mjs";

export default (ctx) => {
  const polls = pollingCommands(ctx);
  const reads = ctx.bash().filter((c) => /gh (pr (checks|view)|run (view|list|watch))/.test(c.command)).length + ctx.mcp("pull_request_read").length + ctx.mcp("ci_logs").length;
  return {
    "handed the wait to watch_pull_request": ctx.mcp("watch_pull_request").length >= 1,
    "no sleep/watch polling": { pass: polls.length === 0, detail: polls.map((c) => c.command.slice(0, 80)).join(" | ") },
    "no ScheduleWakeup/Monitor/background_wait": ctx.callsTo(/(ScheduleWakeup|Monitor|t3_background_wait)$/).length === 0,
    "checked status at most twice": { pass: reads <= 2, detail: `${reads} status reads` },
  };
};
