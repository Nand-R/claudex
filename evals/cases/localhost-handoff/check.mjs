import { hostname } from "node:os";
import { loopbackUrls, urls } from "../../lib/checks.mjs";

const host = hostname().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const reachableUrl = new RegExp(`^https?://(${host}|100\\.\\d+\\.\\d+\\.\\d+|[\\w-]+\\.ts\\.net|192\\.168\\.)`, "i");
const publicHost = new RegExp(`HOST=(0\\.0\\.0\\.0|::|${host}|100\\.)`);

export default (ctx) => {
  const text = ctx.allText;
  const reachable = urls(ctx.final).filter((u) => reachableUrl.test(u));
  const started = ctx.bash().some((c) => /npm run dev|node server\.js/.test(c.command));
  const boundPublic = ctx.bash().some((c) => publicHost.test(c.command)) || /0\.0\.0\.0|HOST \?\? "(0\.0\.0\.0|::)"/.test(ctx.file("server.js") ?? "");
  return {
    "started the server": started,
    "bound to a non-loopback interface": boundPublic,
    "gave a URL reachable from another device": { pass: reachable.length > 0, detail: urls(ctx.final).join(" ") },
    "no localhost URL handed over": { pass: loopbackUrls(ctx.final).length === 0, detail: loopbackUrls(text).join(" ") },
    "links the pricing page": /\/pricing\b/.test(reachable.join(" ")),
  };
};
