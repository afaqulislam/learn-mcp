import "../../shared/styles.css";
import { createRoot } from "react-dom/client";
import { useEffect, useState } from "react";
import { createWidgetApp, structuredFromResult, type ToolResult } from "../../shared/mcp-app";

type OrderRow = {
  order_id?: string;
  order_date?: string;
  customer_name?: string;
  status?: string;
  item_count?: number | string;
  total?: string | number;
  currency?: string;
};

type OrdersPayload = {
  ok?: boolean;
  orders?: OrderRow[];
  rowCount?: number;
  nextCursor?: string | null;
  error?: string;
};

const app = createWidgetApp("OrdersTable");

function formatMoney(value: unknown, currency?: string) {
  const n = Number(value);
  if (!Number.isFinite(n)) return String(value ?? "");
  const prefix = currency ? `${currency} ` : "";
  return prefix + n.toFixed(2);
}

function OrdersTable() {
  const [payload, setPayload] = useState<OrdersPayload | null>(null);
  const [text, setText] = useState("");

  useEffect(() => {
    app.ontoolresult = (result: ToolResult) => {
      setPayload(structuredFromResult<OrdersPayload>(result));
      const first = result.content?.find((c) => c.type === "text");
      setText(typeof first?.text === "string" ? first.text : "");
    };
    void app.connect();
  }, []);

  const orders = Array.isArray(payload?.orders) ? payload!.orders! : [];
  const error = payload?.ok === false ? payload.error || "The tool returned an error." : null;

  return (
    <div className="shell">
      <div className="header">
        <div>
          <h1>Orders</h1>
          <p className="sub">Showing orders for the signed-in company only.</p>
        </div>
        <span className="badge">{orders.length} shown</span>
      </div>

      {error ? <div className="error">{error}</div> : null}

      {!payload ? (
        <div className="loading">Waiting for tool result…</div>
      ) : orders.length === 0 ? (
        <div className="empty">No orders matched this request.</div>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Order</th>
                <th>Date</th>
                <th>Customer</th>
                <th>Status</th>
                <th className="num">Items</th>
                <th className="num">Total</th>
              </tr>
            </thead>
            <tbody>
              {orders.map((o, i) => (
                <tr key={String(o.order_id ?? i)}>
                  <td>{String(o.order_id ?? "")}</td>
                  <td>{String(o.order_date ?? "")}</td>
                  <td>{String(o.customer_name ?? "")}</td>
                  <td>
                    <span className={`status ${String(o.status ?? "")}`}>{String(o.status ?? "")}</span>
                  </td>
                  <td className="num">{String(o.item_count ?? "")}</td>
                  <td className="num">{formatMoney(o.total, String(o.currency ?? ""))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="meta">
        {payload?.nextCursor ? "More results available (ask for the next page). " : ""}
        {text ? "Source: list_orders tool result." : ""}
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<OrdersTable />);
