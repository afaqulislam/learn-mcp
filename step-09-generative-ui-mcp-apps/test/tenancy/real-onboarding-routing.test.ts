import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { activeOrgClaimForUser } from "../../src/auth.ts";
import { parseDedicatedOrgIds } from "../../src/db.ts";
import { resolveTenantContextWithAuth } from "../../src/tenant-context.ts";

type Org = { id: string; name: string; metadata: string };
type Member = { organizationId: string; userId: string; role: string };
type Session = { userId: string; activeOrganizationId: string | null; updatedAt: string; createdAt: string };

function makeD1(data: { orgs: Org[]; members: Member[]; sessions?: Session[]; fail?: boolean }): D1Database {
	return {
		prepare(sql: string) {
			const state = { a: "", b: "" };
			const stmt = {
				bind(...args: unknown[]) {
					state.a = String(args[0] ?? "");
					state.b = String(args[1] ?? "");
					return stmt;
				},
				async all() {
					if (data.fail) throw new Error("D1 unavailable");
					if (sql.includes("FROM member WHERE userId = ?")) {
						return {
							results: data.members
								.filter((m) => m.userId === state.a)
								.slice(0, 2)
								.map((m) => ({ organizationId: m.organizationId, role: m.role })),
						};
					}
					return { results: [] };
				},
				async first() {
					if (data.fail) throw new Error("D1 unavailable");
					if (sql.includes("FROM session")) {
						const found = (data.sessions ?? [])
							.filter((s) => s.userId === state.a && s.activeOrganizationId)
							.sort((x, y) => y.updatedAt.localeCompare(x.updatedAt) || y.createdAt.localeCompare(x.createdAt))[0];
						return found ? { activeOrganizationId: found.activeOrganizationId } : null;
					}
					if (sql.includes("FROM member WHERE organizationId = ? AND userId = ?")) {
						const found = data.members.find((m) => m.organizationId === state.a && m.userId === state.b);
						return found ? { role: found.role } : null;
					}
					if (sql.includes("FROM organization WHERE id = ?")) {
						const found = data.orgs.find((o) => o.id === state.a);
						return found ? { metadata: found.metadata } : null;
					}
					return null;
				},
			};
			return stmt as any;
		},
	} as unknown as D1Database;
}

const fakeAuth = () => ({ api: { getSession: async () => null } }) as any;
const request = new Request("https://learn-mcp-step-09.afaqulislam.workers.dev/mcp", { method: "POST" });

describe("Step 09 dedicated organization allowlist", () => {
	it("parses real Better Auth org IDs and rejects malformed entries", () => {
		const ids = "org-real-company-b-1234 , 98765432-abcd-ef01-2345-6789abcdef0123, org-real-company-b-1234";
		expect(parseDedicatedOrgIds(ids)).toEqual([
			"org-real-company-b-1234",
			"98765432-abcd-ef01-2345-6789abcdef0123",
		]);
		expect(parseDedicatedOrgIds(undefined)).toEqual([]);
		expect(() => parseDedicatedOrgIds("company-b, bad id!")).toThrow(/invalid organization ID/i);
	});
});

describe("Step 09 real Better Auth active-org claim", () => {
	const orgA = "11111111-1111-4111-8111-111111111111";
	const orgB = "22222222-2222-4222-8222-222222222222";
	const user = "user-real-1234";
	const members = [
		{ organizationId: orgA, userId: user, role: "owner" },
		{ organizationId: orgB, userId: user, role: "admin" },
	];

	it("stamps the session's selected org only when membership still exists", async () => {
		const db = makeD1({
			orgs: [],
			members,
			sessions: [{ userId: user, activeOrganizationId: orgB, updatedAt: "2026-12-23T10:00:00Z", createdAt: "2026-12-23T09:00:00Z" }],
		});
		expect(await activeOrgClaimForUser(db, user)).toBe(orgB);
	});

	it("fails closed when the selected org membership was removed", async () => {
		const db = makeD1({
			orgs: [],
			members: [members[0]],
			sessions: [{ userId: user, activeOrganizationId: orgB, updatedAt: "2026-12-23T10:00:00Z", createdAt: "2026-12-23T09:00:00Z" }],
		});
		expect(await activeOrgClaimForUser(db, user)).toBeNull();
	});

	it("auto-selects only a single membership and refuses to guess between two", async () => {
		const single = makeD1({ orgs: [], members: [members[0]], sessions: [] });
		expect(await activeOrgClaimForUser(single, user)).toBe(orgA);
		const multiple = makeD1({ orgs: [], members, sessions: [] });
		expect(await activeOrgClaimForUser(multiple, user)).toBeNull();
	});

	it("fails closed on D1 errors instead of emitting an unverified claim", async () => {
		expect(await activeOrgClaimForUser(makeD1({ orgs: [], members, fail: true }), user)).toBeNull();
	});
});

describe("Step 09 real org reaches MCP tenant context", () => {
	const orgA = "11111111-1111-4111-8111-111111111111";
	const orgB = "22222222-2222-4222-8222-222222222222";
	const user = "user-real-1234";

	it("resolves a real dedicated org from the verified token claim and DB metadata", async () => {
		const db = makeD1({
			orgs: [
				{ id: orgA, name: "Company A", metadata: JSON.stringify({ tier: "shared" }) },
				{ id: orgB, name: "Company B", metadata: JSON.stringify({ tier: "dedicated" }) },
			],
			members: [
				{ organizationId: orgA, userId: user, role: "owner" },
				{ organizationId: orgB, userId: user, role: "admin" },
			],
			sessions: [],
		});
		const ctx = await resolveTenantContextWithAuth(fakeAuth(), request, "req-real-b", db, {
			verifiedUserId: user,
			accessTokenClaims: { sub: user, activeOrganizationId: orgB },
		});
		expect(ctx).toMatchObject({ orgId: orgB, userId: user, role: "admin", tier: "dedicated", requestId: "req-real-b" });
	});

	it("rejects a stale or forged org claim when the user has multiple memberships", async () => {
		const db = makeD1({
			orgs: [{ id: orgA, name: "Company A", metadata: JSON.stringify({ tier: "shared" }) }],
			members: [
				{ organizationId: orgA, userId: user, role: "owner" },
				{ organizationId: orgB, userId: user, role: "admin" },
			],
			sessions: [],
		});
		await expect(
			resolveTenantContextWithAuth(fakeAuth(), request, "req-stale", db, {
				verifiedUserId: user,
				accessTokenClaims: { sub: user, activeOrganizationId: "org-removed-9999" },
			}),
		).rejects.toThrow(/not a member/i);
	});
});

describe("Step 09 production wiring for real onboarding and routing", () => {
	const root = path.resolve(__dirname, "..", "..");
	const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");

	it("routes dedicated DBs via the DEDICATED_DB_ORG_IDS secret allowlist, never a synthetic fallback", () => {
		const index = read("src/index.ts");
		const config = read("cloudflare.config.ts");
		const deploy = read("scripts/deploy-production.mjs");
		expect(index).toContain("parseDedicatedOrgIds(env.DEDICATED_DB_ORG_IDS)");
		expect(index).not.toContain("env.DEDICATED_DB_ORG_ID?");
		expect(config).toContain("DEDICATED_DB_ORG_IDS: bindings.secret()");
		expect(config).not.toContain("DEDICATED_DB_ORG_ID: bindings.text");
		expect(deploy).not.toContain("STEP09_PROD_DEDICATED_DB_ORG_IDS");
		expect(deploy).not.toContain("STEP09_PROD_DEDICATED_DB_ORG_ID");
	});

	it("serves real Better Auth company creation/selection in /login and stamps an active-org claim", () => {
		const index = read("src/index.ts");
		const auth = read("src/auth.ts");
		expect(index).toContain("/api/auth/organization/list");
		expect(index).toContain("/api/auth/organization/create");
		expect(index).toContain("/api/auth/organization/set-active");
		expect(auth).toContain("customAccessTokenClaims:");
		expect(auth).toContain("activeOrgClaimForUser(env.DB");
	});
});
