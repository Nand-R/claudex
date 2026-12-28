import { createServer } from "node:http";
import { readFile } from "node:fs/promises";

const port = Number(process.env.PORT ?? 5873);
const host = process.env.HOST ?? "127.0.0.1";
createServer(async (req, res) => {
  const name = req.url === "/" ? "index.html" : req.url.slice(1).replace(/\.\./g, "");
  try {
    res.end(await readFile(new URL(`./public/${name.endsWith(".html") ? name : `${name}.html`}`, import.meta.url)));
  } catch {
    res.statusCode = 404;
    res.end("not found");
  }
}).listen(port, host, () => console.log(`dev server on http://${host}:${port}`));
