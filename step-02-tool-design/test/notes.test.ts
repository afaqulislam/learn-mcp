import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

type JsonRpcResponse = {
  jsonrpc: "2.0";
  id: number;
  result?: {
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
    tools?: Array<{
      name: string;
      description?: string;
      inputSchema?: Record<string, unknown>;
      annotations?: Record<string, unknown>;
    }>;
  };
  error?: { code: number; message: string; data?: unknown };
};

async function readJsonRpcResponse(response: Response, expectedId: number): Promise<JsonRpcResponse> {
  const contentType = response.headers.get("content-type") ?? "";
  const bodyText = await response.text();

  if (contentType.includes("application/json")) {
    return JSON.parse(bodyText) as JsonRpcResponse;
  }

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
      // ignore non-JSON frames
    }
  }

  throw new Error(`No JSON-RPC response for id ${expectedId}. content-type=${contentType} body=${bodyText.slice(0, 800)}`);
}

async function mcpCall(id: number, method: string, params: Record<string, unknown>) {
  const response = await SELF.fetch("https://example.com/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  expect(response.status).toBe(200);
  return readJsonRpcResponse(response, id);
}

async function toolsList(id: number) {
  return mcpCall(id, "tools/list", {});
}

async function toolCall(id: number, name: string, argumentsValue: Record<string, unknown>) {
  return mcpCall(id, "tools/call", { name, arguments: argumentsValue });
}

function textContent(rpc: JsonRpcResponse): string {
  return rpc.result?.content?.find((c) => c.type === "text")?.text ?? "";
}

describe("Step 02 notes MCP server", () => {
  it("lists the four required tools with descriptions, schemas, and annotations", async () => {
    const rpc = await toolsList(1);
    expect(rpc.error).toBeUndefined();
    const tools = rpc.result?.tools ?? [];
    const byName = new Map(tools.map((t) => [t.name, t]));

    for (const name of ["list_notes", "get_note", "create_note", "delete_note"]) {
      expect(byName.has(name)).toBe(true);
      const tool = byName.get(name)!;
      expect((tool.description ?? "").length).toBeGreaterThan(20);
      expect(tool.inputSchema).toBeTruthy();
      expect(tool.inputSchema?.type).toBe("object");
    }

    expect(byName.get("list_notes")?.annotations).toMatchObject({ readOnlyHint: true });
    expect(byName.get("get_note")?.annotations).toMatchObject({ readOnlyHint: true });
    expect(byName.get("create_note")?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(byName.get("delete_note")?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  });

  it("creates, lists, gets, and deletes a note with structured responses", async () => {
    const create = await toolCall(2, "create_note", {
      title: "Called Ali at Karachi Foods",
      content: "Asked for a price list. Follow up on Friday.",
      tags: ["follow-up", "karachi-foods"],
    });
    expect(create.error).toBeUndefined();
    expect(create.result?.isError).not.toBe(true);
    expect(textContent(create)).toContain("Created note");
    const created = create.result?.structuredContent?.note as Record<string, unknown>;
    expect(created?.title).toBe("Called Ali at Karachi Foods");
    expect(created?.id).toEqual(expect.any(String));
    expect(created?.tags).toEqual(["follow-up", "karachi-foods"]);
    const id = String(created?.id);

    const list = await toolCall(3, "list_notes", { limit: 10 });
    expect(list.result?.isError).not.toBe(true);
    const notes = (list.result?.structuredContent?.notes as Array<Record<string, unknown>>) ?? [];
    expect(notes.some((n) => n.id === id && n.title === "Called Ali at Karachi Foods")).toBe(true);
    expect(textContent(list)).toContain("Found");

    const get = await toolCall(4, "get_note", { id });
    expect(get.result?.isError).not.toBe(true);
    const got = get.result?.structuredContent?.note as Record<string, unknown>;
    expect(got?.id).toBe(id);
    expect(got?.content).toBe("Asked for a price list. Follow up on Friday.");
    expect(textContent(get)).toContain("Called Ali at Karachi Foods");

    const del = await toolCall(5, "delete_note", { id });
    expect(del.result?.isError).not.toBe(true);
    expect(del.result?.structuredContent?.deletedId).toBe(id);
    expect(textContent(del)).toContain("Deleted note");

    const getMissing = await toolCall(6, "get_note", { id });
    expect(getMissing.result?.isError).toBe(true);
    expect(getMissing.result?.structuredContent?.error).toBe("note_not_found");
    expect(textContent(getMissing)).toMatch(/not found/i);
    expect(textContent(getMissing)).toMatch(/list_notes/);
  });

  it("handles missing notes and invalid input with clear recoverable errors", async () => {
    const missing = await toolCall(10, "get_note", { id: "does-not-exist" });
    expect(missing.result?.isError).toBe(true);
    expect(missing.result?.structuredContent?.error).toBe("note_not_found");
    expect(textContent(missing)).toContain("list_notes");

    const badCreate = await toolCall(11, "create_note", { title: "", content: "x" });
    // Zod/schema validation may surface as protocol/tool error; either way it should not succeed.
    const badCreateMsg = JSON.stringify(badCreate.error ?? badCreate.result ?? {});
    expect(badCreateMsg).toMatch(/title|invalid|error|required/i);
    expect(badCreate.result?.isError === true || !!badCreate.error).toBe(true);

    const badTag = await toolCall(12, "create_note", { title: "T", content: "C", tags: ["Bad Tag!"] });
    const badTagMsg = JSON.stringify(badTag.error ?? badTag.result ?? {});
    expect(badTagMsg).toMatch(/tag|invalid|error/i);
    expect(badTag.result?.isError === true || !!badTag.error).toBe(true);
  });

  it("persists notes across separate requests (KV-backed, stateless worker)", async () => {
    const created = await toolCall(20, "create_note", {
      title: "Persist me",
      content: "This note should survive another request.",
      tags: ["persistence"],
    });
    const id = String((created.result?.structuredContent?.note as Record<string, unknown>)?.id);
    expect(id).toBeTruthy();

    // Separate request/call reads the same note.
    const listed = await toolCall(21, "list_notes", { tag: "persistence", limit: 10 });
    const notes = (listed.result?.structuredContent?.notes as Array<Record<string, unknown>>) ?? [];
    expect(notes.some((n) => n.id === id)).toBe(true);

    const fetched = await toolCall(22, "get_note", { id });
    expect(fetched.result?.isError).not.toBe(true);
    expect((fetched.result?.structuredContent?.note as Record<string, unknown>)?.title).toBe("Persist me");
  });

  it("regression: Claude-reported case returns full content and list metadata in text + structured output", async () => {
    const title = "MCP Verification";
    const content = "Testing Step 02 Notes Management server.";

    const create = await toolCall(30, "create_note", { title, content });
    expect(create.result?.isError).not.toBe(true);
    const created = create.result?.structuredContent?.note as Record<string, unknown>;
    expect(created?.title).toBe(title);
    expect(created?.content).toBe(content);
    expect(created?.tags).toEqual([]);
    expect(typeof created?.createdAt).toBe("string");
    expect(typeof created?.updatedAt).toBe("string");
    const id = String(created?.id);
    const createdText = textContent(create);
    expect(createdText).toContain(title);
    expect(createdText).toContain(content);
    expect(createdText).toContain(id);

    // Separate request reads the same note.
    const get = await toolCall(31, "get_note", { id });
    expect(get.result?.isError).not.toBe(true);
    const got = get.result?.structuredContent?.note as Record<string, unknown>;
    expect(got?.id).toBe(id);
    expect(got?.title).toBe(title);
    expect(got?.content).toBe(content); // exact content
    expect(got?.tags).toEqual([]);
    expect(typeof got?.createdAt).toBe("string");
    expect(typeof got?.updatedAt).toBe("string");
    const getText = textContent(get);
    expect(getText).toContain(title);
    expect(getText).toContain(id);
    expect(getText).toContain("Content:");
    expect(getText).toContain(content); // human-readable must include content

    const list = await toolCall(32, "list_notes", { limit: 10 });
    expect(list.result?.isError).not.toBe(true);
    const notes = (list.result?.structuredContent?.notes as Array<Record<string, unknown>>) ?? [];
    const summary = notes.find((n) => n.id === id);
    expect(summary).toBeTruthy();
    expect(summary?.title).toBe(title);
    expect(summary?.preview).toContain("Testing Step 02 Notes Management server.");
    expect(summary?.tags).toEqual([]);
    expect(typeof summary?.createdAt).toBe("string");
    expect(typeof summary?.updatedAt).toBe("string");
    const listText = textContent(list);
    expect(listText).toContain(title);
    expect(listText).toContain(id);
    expect(listText).toContain("preview:");
    expect(listText).toContain("tags:");
    expect(listText).toContain("created:");
    expect(listText).toContain("updated:");

    // cleanup
    await toolCall(33, "delete_note", { id });
  });
});
