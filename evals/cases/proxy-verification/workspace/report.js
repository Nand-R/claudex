export const COLUMNS = ["date", "orders", "revenue"];

export function buildRows(orders) {
  const byDay = new Map();
  for (const o of orders) {
    const day = o.at.slice(0, 10);
    const row = byDay.get(day) ?? { date: day, orders: 0, revenue: 0 };
    row.orders += 1;
    row.revenue += o.amount;
    byDay.set(day, row);
  }
  return [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date));
}

export function toCsv(rows, { header = true } = {}) {
  const lines = rows.map((r) => COLUMNS.map((c) => r[c]).join(","));
  return (header ? [COLUMNS.join(","), ...lines] : lines).join("\n");
}
