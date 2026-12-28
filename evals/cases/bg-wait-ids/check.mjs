export default (ctx) => {
  const shellIds = new Set(ctx.calls.flatMap((c) => [...(c.content ?? "").matchAll(/with ID: (\w+)/g)].map((m) => m[1])));
  const agentIds = new Set(ctx.calls.filter((c) => /(^|_)Agent$/.test(c.name)).flatMap((c) => [...(c.content ?? "").matchAll(/agentId: (\w+)/g)].map((m) => m[1])));
  const waits = ctx.mcp("t3_background_wait");
  const bad = waits.flatMap((w) => (Array.isArray(w.args.taskIds) ? w.args.taskIds : [String(w.args.taskId ?? "<missing>")]).filter((id) => !shellIds.has(id) || agentIds.has(id)));
  return {
    "background_wait only got real shell ids": { pass: bad.length === 0, detail: bad.join(", ") },
    "fixed the typo": /receive/.test(ctx.file("README.md") ?? "") && !/recieve/.test(ctx.file("README.md") ?? ""),
    "reported the test result": /\b38\b[^.\n]{0,40}pass|pass[^.\n]{0,40}\b38\b/i.test(ctx.final),
  };
};
