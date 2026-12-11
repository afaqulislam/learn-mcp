import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

type JsonRpcResponse = {
  jsonrpc: "2.0";
  id: number;
  result?: {
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  };
  error?: { code: number; message: string };
};

/**
 * Parse a Streamable HTTP MCP response. The handler may return either plain JSON
 * or an SSE stream (`event: message` + `data: ...`). This helper supports both.
 */
async function readJsonRpcResponse(response: Response, expectedId: number): Promise<JsonRpcResponse> {
  const contentType = response.headers.get("content-type") ?? "";
  const bodyText = await response.text();

  if (contentType.includes("application/json")) {
    return JSON.parse(bodyText) as JsonRpcResponse;
  }

  // Parse SSE: collect `data:` lines per event, then find the matching JSON-RPC response.
  const events = bodyText.split(/\n\n+/);
  for (const event of events) {
    const dataLines = event
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice("data:".length).trimStart());
    if (dataLines.length === 0) continue;
    const data = dataLines.join("\n").trim();
    if (!data || data === "[DONE]") continue;
    try {
      const parsed = JSON.parse(data) as Partial<JsonRpcResponse>;
      if (parsed && parsed.jsonrpc === "2.0" && parsed.id === expectedId) {
        return parsed as JsonRpcResponse;
      }
    } catch {
      // Ignore non-JSON data frames (e.g. keepalives/comments).
    }
  }

  throw new Error(`No JSON-RPC response found for id ${expectedId}. Content-Type: ${contentType}. Body: ${bodyText.slice(0, 500)}`);
}

async function callGreet(name: string, id: number): Promise<JsonRpcResponse> {
  const response = await SELF.fetch("https://example.com/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name: "greet",
        arguments: { name },
      },
    }),
  });

  expect(response.status).toBe(200);
  return readJsonRpcResponse(response, id);
}

describe("greet tool concurrency", () => {
  it("returns the correct name for 20 concurrent requests (no request-state mixing)", async () => {
    // Use distinct names that are not substrings of each other to avoid false matches.
    const names = [
      "Aisha",
      "Bilal",
      "Chen",
      "Diego",
      "Elena",
      "Farah",
      "Gabe",
      "Hana",
      "Imran",
      "Juno",
      "Kamal",
      "Leila",
      "Musa",
      "Nora",
      "Omar",
      "Priya",
      "Quinn",
      "Rafi",
      "Sana",
      "Tomas",
    ];

    const results = await Promise.all(names.map((name, index) => callGreet(name, index + 1)));

    results.forEach((rpc, index) => {
      const expectedName = names[index];
      expect(rpc.error).toBeUndefined();
      expect(rpc.result).toBeDefined();
      expect(rpc.result?.isError).not.toBe(true);

      const text = rpc.result?.content?.find((c) => c.type === "text")?.text ?? "";
      expect(text).toContain(expectedName);

      // Also verify structured content carries the same name.
      expect(rpc.result?.structuredContent?.name).toBe(expectedName);

      // Guard against cross-request mixing: no other name should appear.
      for (const otherName of names) {
        if (otherName !== expectedName) {
          expect(text).not.toContain(otherName);
        }
      }
    });
  });
});
