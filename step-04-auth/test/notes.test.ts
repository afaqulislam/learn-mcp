import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/index";

function mockEnv() {
  const store = new Map<string, string>();
  return {
    AUTH_DB: { prepare: () => ({ bind: () => ({ all: async () => ({ results: [] }), first: async () => null }) }) },
    NOTES: {
      async get(key: string, type?: "text" | "json") {
        const value = store.get(key);
        if (value === undefined) return null;
        if (type === "json") return JSON.parse(value) as unknown;
        return value;
      },
      async put(key: string, value: string) {
        store.set(key, value);
      },
      async delete(key: string) {
        store.delete(key);
      },
      async list(opts?: { prefix?: string }) {
        const keys = [...store.keys()]
          .filter((name) => !opts?.prefix || name.startsWith(opts.prefix))
          .map((name) => ({ name }));
        return { keys, list_complete: true, cursor: "" };
      },
    },
  } as unknown as Env;
}

async function makeClient(env: Env, identity: { orgId: string; userId: string; role: "admin" | "member" | "owner" | "none" }) {
  const server = createServer(env as any, async () => identity);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, server };
}

const alice = { orgId: "orgA", userId: "userA", role: "member" as const };
const bob = { orgId: "orgA", userId: "userB", role: "member" as const };
const admin = { orgId: "orgA", userId: "admin1", role: "admin" as const };

describe("Step 04 notes MCP server (authz + tenant isolation)", () => {
  it("exposes 5 tools including admin-only tool", async () => {
    const env = mockEnv();
    const { client, server } = await makeClient(env, alice);
    const tools = await client.listTools();
    const names = tools.tools.map((t) => t.name).sort();
    expect(names).toEqual(["create_note", "delete_note", "get_note", "list_company_members", "list_notes"]);
    await client.close(); await server.close();
  });

  it("scopes notes per user (one user cannot read another user's note)", async () => {
    const env = mockEnv();
    const a = await makeClient(env, alice);
    const created = await a.client.callTool({ name: "create_note", arguments: { title: "Alice private", content: "secret", tags: ["p"] } });
    const id = (created.structuredContent as any).note.id as string;
    await a.client.close(); await a.server.close();

    // Bob (same org, different user) cannot see Alice's note
    const b = await makeClient(env, bob);
    const listed = await b.client.callTool({ name: "list_notes", arguments: { limit: 10 } });
    const notes = ((listed.structuredContent as any).notes ?? []) as any[];
    expect(notes.some((n) => n.id === id)).toBe(false);

    const got = await b.client.callTool({ name: "get_note", arguments: { id } });
    expect(got.isError).toBe(true);
    expect((got.structuredContent as any).error).toBe("not_found");
    await b.client.close(); await b.server.close();
  });

  it("denies list_company_members for non-admin and allows admin", async () => {
    const env = mockEnv();
    const m = await makeClient(env, alice);
    const denied = await m.client.callTool({ name: "list_company_members", arguments: {} });
    expect(denied.isError).toBe(true);
    expect((denied.structuredContent as any).error).toBe("forbidden");
    await m.client.close(); await m.server.close();

    const a = await makeClient(env, admin);
    const ok = await a.client.callTool({ name: "list_company_members", arguments: {} });
    // may error if DB not present in mock, but must NOT be forbidden
    expect((ok.structuredContent as any).error).not.toBe("forbidden");
    await a.client.close(); await a.server.close();
  });

  it("note resources are scoped to the current user", async () => {
    const env = mockEnv();
    const a = await makeClient(env, alice);
    const created = await a.client.callTool({ name: "create_note", arguments: { title: "R1", content: "Exact note text for resources/read.", tags: ["resource"] } });
    const id = (created.structuredContent as any).note.id as string;
    const read = await a.client.readResource({ uri: `note://${id}` });
    const first = read.contents[0] as { text?: string };
    expect(first.text).toContain("Exact note text for resources/read.");
    await a.client.close(); await a.server.close();

    const b = await makeClient(env, bob);
    const listed = await b.client.listResources();
    expect(listed.resources.some((r) => r.uri === `note://${id}`)).toBe(false);
    await expect(b.client.readResource({ uri: `note://${id}` })).rejects.toThrow();
    await b.client.close(); await b.server.close();
  });

  it("registers summarize_notes prompt with optional tag", async () => {
    const env = mockEnv();
    const { client, server } = await makeClient(env, alice);
    const prompts = await client.listPrompts();
    const prompt = prompts.prompts.find((p) => p.name === "summarize_notes");
    expect(prompt).toBeTruthy();
    const tagArg = (prompt?.arguments ?? []).find((a) => a.name === "tag");
    expect(tagArg?.required).toBeFalsy();

    const noTag = await client.getPrompt({ name: "summarize_notes", arguments: {} });
    const noTagText = (noTag.messages[0].content as any).text as string;
    expect(noTagText).toContain("Summarize Stockroom account notes");
    expect(noTagText).toContain("list_notes");

    const withTag = await client.getPrompt({ name: "summarize_notes", arguments: { tag: "follow-up" } });
    const tagText = (withTag.messages[0].content as any).text as string;
    expect(tagText).toContain('tagged "follow-up"');
    await client.close(); await server.close();
  });

  it("persists notes across separate requests (KV-backed) for same user", async () => {
    const env = mockEnv();
    const a1 = await makeClient(env, alice);
    const create = await a1.client.callTool({ name: "create_note", arguments: { title: "Persist", content: "Persists.", tags: ["p"] } });
    const id = (create.structuredContent as any).note.id as string;
    await a1.client.close(); await a1.server.close();

    const a2 = await makeClient(env, alice);
    const listed = await a2.client.callTool({ name: "list_notes", arguments: { tag: "p", limit: 10 } });
    expect(((listed.structuredContent as any).notes ?? []).some((n: any) => n.id === id)).toBe(true);
    const del = await a2.client.callTool({ name: "delete_note", arguments: { id } });
    expect(del.isError).not.toBe(true);
    await a2.client.close(); await a2.server.close();
  });
});
