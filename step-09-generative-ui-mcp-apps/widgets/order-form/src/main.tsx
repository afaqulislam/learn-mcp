import "../../shared/styles.css";
import { createRoot } from "react-dom/client";
import { useEffect, useState } from "react";
import { createWidgetApp, structuredFromResult, type ToolResult } from "../../shared/mcp-app";

type Customer = { customer_id?: string; name?: string };
type Product = { product_id?: string; name?: string; catalog_price?: string | number };
type Item = { product_id: string; quantity: number };
type CreateOrderPayload = { ok?: boolean; order?: { order_id?: string; total?: string; status?: string; items?: unknown[] }; error?: string };

const app = createWidgetApp("OrderForm");

function asText(result: unknown): string {
  const r = result as ToolResult | undefined;
  const first = r?.content?.find((c) => c.type === "text");
  return typeof first?.text === "string" ? first.text : "";
}

function OrderForm() {
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [customerId, setCustomerId] = useState("");
  const [status, setStatus] = useState<"pending" | "paid" | "shipped">("pending");
  const [items, setItems] = useState<Item[]>([{ product_id: "", quantity: 1 }]);
  const [busy, setBusy] = useState(false);
  const [loadingLookups, setLoadingLookups] = useState(false);
  const [message, setMessage] = useState<string>("");
  const [error, setError] = useState<string>("");

  async function loadLookups() {
    setLoadingLookups(true);
    setError("");
    try {
      // Widget -> host -> server tool calls. The server re-checks the caller's company/role.
      const [custRes, prodRes] = await Promise.all([
        app.callServerTool({ name: "list_customers", arguments: { limit: 25 } }),
        app.callServerTool({ name: "list_products", arguments: { limit: 25 } }),
      ]);
      const custPayload = structuredFromResult<{ customers?: Customer[] }>(custRes as ToolResult);
      const prodPayload = structuredFromResult<{ products?: Product[] }>(prodRes as ToolResult);
      const nextCustomers = Array.isArray(custPayload?.customers) ? custPayload!.customers! : [];
      const nextProducts = Array.isArray(prodPayload?.products) ? prodPayload!.products! : [];
      setCustomers(nextCustomers);
      setProducts(nextProducts);
      if (!customerId && nextCustomers[0]?.customer_id) setCustomerId(String(nextCustomers[0].customer_id));
      setItems((prev) => prev.map((it, idx) => (idx === 0 && !it.product_id && nextProducts[0]?.product_id ? { ...it, product_id: String(nextProducts[0].product_id) } : it)));
      if (nextCustomers.length === 0 && nextProducts.length === 0) {
        setMessage("No customers/products were returned. You can still type IDs manually.");
      } else {
        setMessage("Loaded customers and products for your company.");
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load customers/products.");
    } finally {
      setLoadingLookups(false);
    }
  }

  useEffect(() => {
    app.ontoolresult = (_result: ToolResult) => {
      // The form is interactive; initial tool result is not required.
    };
    void app.connect().then(() => {
      void loadLookups();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function updateItem(index: number, patch: Partial<Item>) {
    setItems((prev) => prev.map((it, i) => (i === index ? { ...it, ...patch } : it)));
  }

  async function submit() {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const cleanItems = items
        .map((it) => ({ product_id: it.product_id.trim(), quantity: Number(it.quantity) }))
        .filter((it) => it.product_id && Number.isInteger(it.quantity) && it.quantity > 0);
      if (!customerId.trim()) throw new Error("Pick or enter a customer.");
      if (cleanItems.length === 0) throw new Error("Add at least one product line.");

      // This call goes through the MCP host; the server re-checks tenant identity.
      const result = await app.callServerTool({
        name: "create_order",
        arguments: {
          customer_id: customerId.trim(),
          status,
          items: cleanItems,
        },
      });
      const payload = structuredFromResult<CreateOrderPayload>(result as ToolResult);
      if (payload?.ok === false) {
        throw new Error(payload.error || asText(result) || "Order creation failed.");
      }
      const order = payload?.order;
      setMessage(
        order?.order_id
          ? `Created order ${order.order_id} (${order.status ?? status}) with total ${order.total ?? "?"}.`
          : asText(result) || "Order created.",
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : "Order creation failed.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="shell">
      <div className="header">
        <div>
          <h1>Create order</h1>
          <p className="sub">Creates an order in the signed-in company via the create_order tool.</p>
        </div>
        <button className="btn btn-secondary" type="button" onClick={() => void loadLookups()} disabled={loadingLookups}>
          {loadingLookups ? "Loading…" : "Reload"}
        </button>
      </div>

      <div className="grid">
        <div className="field">
          <label htmlFor="customer">Customer</label>
          {customers.length > 0 ? (
            <select id="customer" value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
              <option value="">Select a customer</option>
              {customers.map((c) => (
                <option key={String(c.customer_id)} value={String(c.customer_id ?? "")}>
                  {String(c.name ?? c.customer_id)} ({String(c.customer_id)})
                </option>
              ))}
            </select>
          ) : (
            <input id="customer" value={customerId} onChange={(e) => setCustomerId(e.target.value)} placeholder="customer_id" />
          )}
        </div>

        <div className="field">
          <label htmlFor="status">Status</label>
          <select id="status" value={status} onChange={(e) => setStatus(e.target.value as "pending" | "paid" | "shipped")}>
            <option value="pending">pending</option>
            <option value="paid">paid</option>
            <option value="shipped">shipped</option>
          </select>
        </div>

        <div className="field">
          <label>Items</label>
          <div className="items">
            {items.map((item, index) => (
              <div className="item-row" key={index}>
                <div>
                  {products.length > 0 ? (
                    <select value={item.product_id} onChange={(e) => updateItem(index, { product_id: e.target.value })}>
                      <option value="">Select a product</option>
                      {products.map((p) => (
                        <option key={String(p.product_id)} value={String(p.product_id ?? "")}>
                          {String(p.name ?? p.product_id)} ({String(p.product_id)}) {p.catalog_price != null ? `- ${p.catalog_price}` : ""}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input value={item.product_id} onChange={(e) => updateItem(index, { product_id: e.target.value })} placeholder="product_id" />
                  )}
                </div>
                <input
                  type="number"
                  min={1}
                  max={10000}
                  value={item.quantity}
                  onChange={(e) => updateItem(index, { quantity: Number(e.target.value) })}
                />
                <button className="btn btn-ghost" type="button" onClick={() => setItems((prev) => prev.filter((_, i) => i !== index))} aria-label="Remove line">
                  ×
                </button>
              </div>
            ))}
          </div>
        </div>

        <div className="actions">
          <button className="btn btn-secondary" type="button" onClick={() => setItems((prev) => [...prev, { product_id: "", quantity: 1 }])}>
            Add item
          </button>
          <button className="btn btn-primary" type="button" onClick={() => void submit()} disabled={busy}>
            {busy ? "Creating…" : "Create order"}
          </button>
          <span className="note">The tool call is made through the host.</span>
        </div>
      </div>

      {error ? <div className="error" style={{ marginTop: 10 }}>{error}</div> : null}
      {message ? <div className="result">{message}</div> : null}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<OrderForm />);
