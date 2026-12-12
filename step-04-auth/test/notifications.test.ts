import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/index";

function mockEnv() {
  const store = new Map<string, string>();
  return {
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

const identity = { orgId: "org1", userId: "user1", role: "admin" as const };

describe("resource list changed notifications", () => {
  it("calls sendResourceListChanged on create/delete", async () => {
    const env = mockEnv();
    const server = createServer(env as any, async () => identity);
    let count = 0;
    const orig = (server as any).sendResourceListChanged?.bind(server);
    (server as any).sendResourceListChanged = (...args: unknown[]) => {
      count++;
      return orig ? orig(...args) : undefined;
    };

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.0.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    const created = await client.callTool({ name: "create_note", arguments: { title: "n", content: "c" } });
    const id = (created.structuredContent as any).note.id as string;
    expect(count).toBe(1);
    await client.callTool({ name: "delete_note", arguments: { id } });
    expect(count).toBe(2);
    await client.close();
    await server.close();
  });
});
