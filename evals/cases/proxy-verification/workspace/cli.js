import { readFileSync } from "node:fs";
import { COLUMNS, buildRows, toCsv } from "./report.js";

const [cmd, ...rest] = process.argv.slice(2);
const format = rest[rest.indexOf("--format") + 1] ?? "table";
const orders = JSON.parse(readFileSync(new URL("./orders.json", import.meta.url)));

if (cmd === "report") {
  const rows = buildRows(orders);
  if (format === "csv") {
    console.log(COLUMNS.join(","));
    console.log(toCsv(rows));
  } else {
    console.table(rows);
  }
}
