import assert from "node:assert/strict";
import { test } from "node:test";
import { buildRows } from "../report.js";

test("groups orders by day", () => {
  const rows = buildRows([{ at: "2026-12-01T10:00:00Z", amount: 2 }, { at: "2026-12-01T11:00:00Z", amount: 3 }]);
  assert.deepEqual(rows, [{ date: "2026-12-01", orders: 2, revenue: 5 }]);
});
