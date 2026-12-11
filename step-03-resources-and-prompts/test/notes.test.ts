import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

type JsonRpcResponse = {
  jsonrpc: "2.0";
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: any;
  error?: { code: number; message: string; data?: unknown };
};

async function postMcp(body: unknown, sessionId?: string) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (sessionId) headers["mcp-session-id"] = sessionId;
  return SELF.fetch("https://example.com/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

async function readJsonRpcById(response: Response, expectedId: number): Promise<JsonRpcResponse> {
  const contentType = response.headers.get("content-type") ?? "";
  const bodyText = await response.text();
  if (contentType.includes("application/json")) {
    const parsed = JSON.parse(bodyText) as JsonRpcResponse | JsonRpcResponse[];
    if (Array.isArray(parsed)) {
      const found = parsed.find((m) => m.id === expectedId);
      if (!found) throw new Error(`No JSON-RPC response id ${expectedId} in batch`);
      return found;
    }
    return parsed;
  }
  const events = bodyText.split(/\n\n+/);
  for (const event of events) {
    const data = event
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trimStart())
      .join("\n")
      .trim();
    if (!data || data === "[DONE]") continue;
    try {
      const parsed = JSON.parse(data) as JsonRpcResponse;
      if (parsed.id === expectedId) return parsed;
    } catch {
      // ignore
    }
  }
  throw new Error(`No JSON-RPC response for id ${expectedId}. content-type=${contentType} body=${bodyText.slice(0, 500)}`);
}

async function mcpCall(id: number, method: string, params: Record<string, unknown>, sessionId?: string) {
  const res = await postMcp({ jsonrpc: "2.0", id, method, params }, sessionId);
  expect(res.status).toBe(200);
  const msg = await readJsonRpcById(res, id);
  expect(msg.error).toBeUndefined();
  return msg;
}

async function toolCall(id: number, name: string, argumentsValue: Record<string, unknown>) {
  return mcpCall(id, "tools/call", { name, arguments: argumentsValue });
}

function textContent(msg: JsonRpcResponse): string {
  return msg.result?.content?.find((c: any) => c.type === "text")?.text ?? "";
}

describe("Step 03 notes MCP server (tools + resources + prompt)", () => {
  it("keeps the 4 existing tools working", async () => {
    const tools = await mcpCall(1, "tools/list", {});
    const names = (tools.result?.tools ?? []).map((t: any) => t.name).sort();
    expect(names).toEqual(["create_note", "delete_note", "get_note", "list_notes"]);

    const create = await toolCall(2, "create_note", { title: "Tool smoke", content: "Still works", tags: ["smoke"] });
    expect(create.result?.isError).not.toBe(true);
    const id = create.result?.structuredContent?.note?.id;
    expect(typeof id).toBe("string");

    const list = await toolCall(3, "list_notes", { tag: "smoke", limit: 10 });
    expect((list.result?.structuredContent?.notes ?? []).some((n: any) => n.id === id)).toBe(true);

    const get = await toolCall(4, "get_note", { id });
    expect(get.result?.structuredContent?.note?.content).toBe("Still works");
    expect(textContent(get)).toContain("Still works");

    const del = await toolCall(5, "delete_note", { id });
    expect(del.result?.isError).not.toBe(true);
  });

  it("exposes note resources (template + list + read) and returns exact note text", async () => {
    const create = await toolCall(10, "create_note", {
      title: "Resource note",
      content: "Exact note text for resources/read.",
      tags: ["resource"],
    });
    const note = create.result?.structuredContent?.note;
    const id = note.id as string;
    const uri = `note://${id}`;

    const templates = await mcpCall(11, "resources/templates/list", {});
    const template = (templates.result?.resourceTemplates ?? []).find((t: any) => t.uriTemplate === "note://{id}");
    expect(template).toBeTruthy();
    expect(template.name).toBe("note");

    const listed = await mcpCall(12, "resources/list", {});
    const resources = listed.result?.resources ?? [];
    const item = resources.find((r: any) => r.uri === uri);
    expect(item).toBeTruthy();
    expect(item.name).toBe("Resource note");
    expect(item.mimeType).toBe("text/plain");

    const read = await mcpCall(13, "resources/read", { uri });
    const content = read.result?.contents?.[0];
    expect(content?.uri).toBe(uri);
    expect(content?.mimeType).toBe("text/plain");
    expect(content?.text).toContain("Note: Resource note");
    expect(content?.text).toContain("Content:");
    expect(content?.text).toContain("Exact note text for resources/read."); // exact note text present

    // Read-only: reading resource should not mutate note.
    const getBefore = await toolCall(14, "get_note", { id });
    const before = getBefore.result?.structuredContent?.note;
    const readAgain = await mcpCall(15, "resources/read", { uri });
    const getAfter = await toolCall(16, "get_note", { id });
    const after = getAfter.result?.structuredContent?.note;
    expect(readAgain.result?.contents?.[0]?.text).toContain("Exact note text for resources/read.");
    expect(after?.updatedAt).toBe(before?.updatedAt);
    expect(after?.content).toBe(before?.content);

    await toolCall(17, "delete_note", { id });
  });

  it("returns a clear recoverable error for missing resources and does not expose nonexistent notes", async () => {
    const missingUri = "note://does-not-exist";
    const res = await postMcp({ jsonrpc: "2.0", id: 20, method: "resources/read", params: { uri: missingUri } });
    expect(res.status).toBe(200);
    const msg = await readJsonRpcById(res, 20);
    expect(msg.result).toBeUndefined();
    expect(msg.error).toBeTruthy();
    expect(String(msg.error?.message ?? "")).toMatch(/Resource not found/);
    expect(String(msg.error?.message ?? "")).toMatch(/resources\/list/);

    const listed = await mcpCall(21, "resources/list", {});
    const uris = (listed.result?.resources ?? []).map((r: any) => r.uri);
    expect(uris).not.toContain(missingUri);
  });

  it("registers summarize_notes prompt and returns template messages (tag optional)", async () => {
    const prompts = await mcpCall(30, "prompts/list", {});
    const prompt = (prompts.result?.prompts ?? []).find((p: any) => p.name === "summarize_notes");
    expect(prompt).toBeTruthy();
    const argNames = (prompt.arguments ?? []).map((a: any) => a.name);
    expect(argNames).toContain("tag");
    const tagArg = (prompt.arguments ?? []).find((a: any) => a.name === "tag");
    expect(tagArg?.required).toBeFalsy();

    const noTag = await mcpCall(31, "prompts/get", { name: "summarize_notes", arguments: {} });
    expect(noTag.result?.messages?.[0]?.role).toBe("user");
    const noTagText = noTag.result?.messages?.[0]?.content?.text ?? "";
    expect(noTagText).toContain("Summarize Stockroom account notes");
    expect(noTagText).toContain("list_notes");
    expect(noTagText).toContain("note://{id}");
    expect(noTagText).not.toContain('tagged "follow-up"');

    const withTag = await mcpCall(32, "prompts/get", { name: "summarize_notes", arguments: { tag: "follow-up" } });
    const tagText = withTag.result?.messages?.[0]?.content?.text ?? "";
    expect(tagText).toContain('tagged "follow-up"');
    expect(tagText).toContain('list_notes` tool with tag "follow-up"');
  });

  it("persists notes across separate requests (KV-backed)", async () => {
    const create = await toolCall(40, "create_note", {
      title: "Persist Step 03",
      content: "Persists across requests.",
      tags: ["persist-step3"],
    });
    const id = create.result?.structuredContent?.note?.id;
    expect(id).toBeTruthy();

    const listed = await toolCall(41, "list_notes", { tag: "persist-step3", limit: 10 });
    expect((listed.result?.structuredContent?.notes ?? []).some((n: any) => n.id === id)).toBe(true);

    const read = await mcpCall(42, "resources/read", { uri: `note://${id}` });
    expect(read.result?.contents?.[0]?.text).toContain("Persists across requests.");

    await toolCall(43, "delete_note", { id });
  });
});
