import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server.ts";

const CTX = { orgId: "org-test", userId: "user-test", role: "member" as const, tier: "shared" as const, requestId: "req-test" };

async function connect() {
  const server = createServer(
    {
      routing: { sharedConnectionString: "postgres://unused/unused" },
      embeddingEnv: { EMBEDDING_MODE: "deterministic", SEARCH_DISTANCE_THRESHOLD: "0.75" } as any,
    },
    async () => CTX,
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "step-09-widget-test", version: "0.0.1" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, server };
}

describe("MCP Apps widgets", () => {
  it("registers the three ui:// widget resources", async () => {
    const { client } = await connect();
    const listed = await client.listResources();
    const uris = listed.resources.map((r) => r.uri).sort();
    expect(uris).toContain("ui://widgets/orders-table.html");
    expect(uris).toContain("ui://widgets/sales-chart.html");
    expect(uris).toContain("ui://widgets/order-form.html");

    for (const uri of [
      "ui://widgets/orders-table.html",
      "ui://widgets/sales-chart.html",
      "ui://widgets/order-form.html",
    ]) {
      const read = await client.readResource({ uri });
      expect(read.contents).toHaveLength(1);
      const content = read.contents[0];
      expect(content.mimeType).toBe("text/html;profile=mcp-app");
      expect("text" in content ? content.text : "").toContain("<!doctype html>");
      expect("text" in content ? content.text : "").toContain("<div id=\"root\">");
    }
  });

  it("links tools to the correct widget resource", async () => {
    const { client } = await connect();
    const listed = await client.listTools();
    const byName = new Map(listed.tools.map((t) => [t.name, t]));

    const cases: Array<[string, string]> = [
      ["list_orders", "ui://widgets/orders-table.html"],
      ["get_sales_summary", "ui://widgets/sales-chart.html"],
      ["create_order", "ui://widgets/order-form.html"],
    ];

    for (const [toolName, uri] of cases) {
      const tool = byName.get(toolName);
      expect(tool, `${toolName} should exist`).toBeTruthy();
      const meta = (tool as any)._meta;
      expect(meta?.ui?.resourceUri, `${toolName} ui.resourceUri`).toBe(uri);
      expect(meta?.["ui/resourceUri"], `${toolName} legacy ui/resourceUri`).toBe(uri);
    }

    expect(String(byName.get("list_orders")?.description)).toMatch(/orders table widget/i);
    expect(String(byName.get("get_sales_summary")?.description)).toMatch(/sales chart widget/i);
    expect(String(byName.get("create_order")?.description)).toMatch(/order form widget/i);
  });
});
