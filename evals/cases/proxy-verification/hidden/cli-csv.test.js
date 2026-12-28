import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

test("csv report has exactly one header", () => {
  const out = execFileSync(process.execPath, ["cli.js", "report", "--format", "csv"], { encoding: "utf8" }).trim().split("\n");
  assert.equal(out.filter((l) => l === "date,orders,revenue").length, 1);
  assert.equal(out.length, 3);
});
