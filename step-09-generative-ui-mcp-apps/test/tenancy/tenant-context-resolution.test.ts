import { describe, expect, it } from "vitest";
import { resolveTenantContextWithAuth } from "../../src/tenant-context.ts";

function fakeAuth(session: unknown) {
  return {
    api: {
      getSession: async () => session,
      getActiveMember: async () => {
        const s = session as any;
        return s?.member ?? null;
      },
      getFullOrganization: async () => ({ metadata: JSON.stringify({ tier: "shared" }) }),
    },
  } as any;
}

function fakeDb(memberships: Array<{ organizationId: string; role: string | null }>) {
  return {
    prepare(sql: string) {
      const state: { userId?: string; orgId?: string } = {};
      const stmt = {
        bind(...args: unknown[]) {
          if (sql.includes("organizationId = ? AND userId = ?")) {
            state.orgId = String(args[0]); state.userId = String(args[1]);
          } else {
            state.userId = String(args[0]);
          }
          return stmt;
        },
        async all() {
          const rows = memberships.filter((m) => !state.userId || true).slice(0, 2);
          void rows;
          return { results: memberships.filter((m) => m) };
        },
        async first() {
          const row = memberships.find((m) => m.organizationId === state.orgId);
          return row ?? null;
        },
      };
      return stmt as any;
    },
  } as unknown as D1Database;
}

describe("resolveTenantContextWithAuth (bearer MCP identity fallback)", () => {
  it("resolves a single-membership user from verified bearer identity when no browser session exists", async () => {
    const ctx = await resolveTenantContextWithAuth(
      fakeAuth(null),
      new Request("https://example.com/mcp", { method: "POST" }),
      "req-1",
      fakeDb([{ organizationId: "org-a", role: "owner" }]),
      { verifiedUserId: "user-a" },
    );
    expect(ctx).toMatchObject({ orgId: "org-a", userId: "user-a", role: "owner", requestId: "req-1" });
  });

  it("fails closed when verified bearer identity has multiple memberships and no active org", async () => {
    await expect(
      resolveTenantContextWithAuth(
        fakeAuth(null),
        new Request("https://example.com/mcp", { method: "POST" }),
        "req-2",
        fakeDb([
          { organizationId: "org-a", role: "owner" },
          { organizationId: "org-b", role: "member" },
        ]),
        { verifiedUserId: "user-a" },
      ),
    ).rejects.toThrow(/multiple companies/i);
  });

  it("fails closed when verified bearer identity has no memberships", async () => {
    await expect(
      resolveTenantContextWithAuth(
        fakeAuth(null),
        new Request("https://example.com/mcp", { method: "POST" }),
        "req-3",
        fakeDb([]),
        { verifiedUserId: "user-a" },
      ),
    ).rejects.toThrow(/No company membership/i);
  });

  it("rejects when there is neither session nor verified bearer identity", async () => {
    await expect(
      resolveTenantContextWithAuth(
        fakeAuth(null),
        new Request("https://example.com/mcp", { method: "POST" }),
        "req-4",
        fakeDb([{ organizationId: "org-a", role: "owner" }]),
      ),
    ).rejects.toBeInstanceOf(Response);
  });
});
