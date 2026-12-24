import "../../shared/styles.css";
import { createRoot } from "react-dom/client";
import { useEffect, useState } from "react";
import { createWidgetApp, structuredFromResult, type ToolResult } from "../../shared/mcp-app";

type SummaryRow = Record<string, unknown>;
type SummaryPayload = {
  ok?: boolean;
  groupBy?: "month" | "product" | "customer";
  filters?: { from?: string | null; to?: string | null };
  totals?: { order_count?: number | string; revenue?: string | number };
  rows?: SummaryRow[];
  summary?: { totals?: { order_count?: number | string; revenue?: string | number }; rows?: SummaryRow[]; byMonth?: SummaryRow[]; byProduct?: SummaryRow[]; byCustomer?: SummaryRow[] };
  error?: string;
};

const app = createWidgetApp("SalesChart");

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function money(v: unknown): string {
  return num(v).toFixed(2);
}

function labelFor(row: SummaryRow, groupBy: string): string {
  const keys = groupBy === "month" ? ["month", "period"] : groupBy === "product" ? ["product_name", "name", "product_id"] : ["customer_name", "name", "customer_id"];
  for (const k of keys) if (row[k] != null && String(row[k]) !== "") return String(row[k]);
  for (const v of Object.values(row)) if (typeof v === "string" && v && !/^-?\d+(\.\d+)?$/.test(v)) return v;
  return "Item";
}

function revenueFor(row: SummaryRow): number {
  for (const k of ["revenue", "total_revenue", "total", "amount"]) if (row[k] != null) return num(row[k]);
  // fallback: first numeric-looking field
  for (const [k, v] of Object.entries(row)) {
    if (k.includes("count")) continue;
    const n = Number(v);
    if (Number.isFinite(n) && typeof v !== "object") return n;
  }
  return 0;
}

function rowsFrom(payload: SummaryPayload | null): { groupBy: string; rows: SummaryRow[]; totals: { order_count?: unknown; revenue?: unknown } | null } {
  if (!payload) return { groupBy: "month", rows: [], totals: null };
  const groupBy = payload.groupBy || "month";
  const directRows = Array.isArray(payload.rows) ? payload.rows : null;
  if (directRows) return { groupBy, rows: directRows, totals: payload.totals ?? null };
  const s = payload.summary;
  if (s) {
    const rows = Array.isArray(s.rows) ? s.rows : groupBy === "month" ? s.byMonth : groupBy === "product" ? s.byProduct : s.byCustomer;
    return { groupBy, rows: Array.isArray(rows) ? rows : [], totals: s.totals ?? payload.totals ?? null };
  }
  return { groupBy, rows: [], totals: payload.totals ?? null };
}

function SalesChart() {
  const [payload, setPayload] = useState<SummaryPayload | null>(null);

  useEffect(() => {
    app.ontoolresult = (result: ToolResult) => {
      setPayload(structuredFromResult<SummaryPayload>(result));
    };
    void app.connect();
  }, []);

  const { groupBy, rows, totals } = rowsFrom(payload);
  const max = Math.max(1, ...rows.map(revenueFor));
  const error = payload?.ok === false ? payload.error || "The tool returned an error." : null;
  const filterText = payload?.filters?.from || payload?.filters?.to ? `${payload.filters?.from ?? "start"} to ${payload.filters?.to ?? "now"}` : "all dates";

  return (
    <div className="shell">
      <div className="header">
        <div>
          <h1>Sales summary</h1>
          <p className="sub">Grouped by {groupBy} for the signed-in company ({filterText}).</p>
        </div>
        <span className="badge">{rows.length} rows</span>
      </div>

      {error ? <div className="error">{error}</div> : null}

      {totals ? (
        <div className="meta" style={{ marginTop: 0, marginBottom: 12 }}>
          Overall: {String(totals.order_count ?? 0)} order(s), revenue {money(totals.revenue)}
        </div>
      ) : null}

      {!payload ? (
        <div className="loading">Waiting for tool result…</div>
      ) : rows.length === 0 ? (
        <div className="empty">No summary data for this filter.</div>
      ) : (
        <div className="bar-chart">
          {rows.map((row, i) => {
            const rev = revenueFor(row);
            const pct = Math.max(2, (rev / max) * 100);
            return (
              <div className="bar-row" key={i}>
                <div className="bar-label" title={labelFor(row, groupBy)}>{labelFor(row, groupBy)}</div>
                <div className="bar-track"><div className="bar-fill" style={{ width: `${pct}%` }} /></div>
                <div className="bar-value">{money(rev)}</div>
              </div>
            );
          })}
        </div>
      )}

      <div className="meta">Source: get_sales_summary tool result. Values are company-scoped.</div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<SalesChart />);
