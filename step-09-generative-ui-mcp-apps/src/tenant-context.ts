import { createAuth, type Auth, type EnvWithDb } from "./auth.ts";
import type { Identity } from "./server.ts";
import { assertTenantContext, type TenantContext, type TenantRole, type TenantTier } from "./tenant.ts";

const DEFAULT_TIER: TenantTier = "shared";

function normalizeRole(value: unknown): TenantRole {
	if (value === "owner" || value === "admin" || value === "member") return value;
	return "none";
}

function normalizeTier(value: unknown): TenantTier {
	return value === "dedicated" ? "dedicated" : "shared";
}

function isMissingTenantMetadataError(error: unknown): boolean {
	const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
	// Older/local D1 schemas may not have the tenant tier column yet.
	return message.includes("no such column") && message.includes("tier");
}

export type ResolveTenantContextOptions = {
	/** Authenticated user id from requireMcpAuth-verified access token claims (MCP bearer flow). */
	verifiedUserId?: string;
	/** Verified MCP access-token claims (Step 06-style). Used only for identity/org hints; membership is rechecked in DB. */
	accessTokenClaims?: Record<string, unknown>;
};

export async function resolveTenantContext(
	env: EnvWithDb,
	request: Request,
	requestId: string,
	options: ResolveTenantContextOptions = {},
): Promise<TenantContext> {
	const auth = createAuth(env);
	return resolveTenantContextWithAuth(auth, request, requestId, env.DB, options);
}

function orgIdFromClaims(claims: Record<string, unknown> | undefined): string | null {
	if (!claims) return null;
	const candidates = [
		claims.activeOrganizationId,
		claims.active_organization_id,
		claims.org_id,
		claims.organization_id,
		claims.orgId,
	];
	for (const value of candidates) {
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	return null;
}

export async function resolveTenantContextWithAuth(
	auth: Auth,
	request: Request,
	requestId: string,
	db?: D1Database,
	options: ResolveTenantContextOptions = {},
): Promise<TenantContext> {
	// Prefer verified MCP bearer identity (Step 06-style: claims.sub). This works for Claude/ChatGPT
	// MCP bearer calls that have no browser session cookies.
	const verifiedUserId = typeof options.verifiedUserId === "string" ? options.verifiedUserId.trim() : "";
	const claims = options.accessTokenClaims ?? undefined;

	const api = auth.api as any;
	let session: any = null;
	// Only attempt cookie-session lookup when there is no verified bearer identity.
	if (!verifiedUserId) {
		session = api.getMcpSession
			? await api.getMcpSession({ headers: request.headers })
			: await api.getSession({ headers: request.headers });
	}

	const sessionAny = session as any;
	const sessionUserId = session ? String(sessionAny.userId ?? sessionAny.user?.id ?? "") : "";
	const userId = verifiedUserId || sessionUserId;
	if (!userId) {
		throw new Response("Unauthorized", { status: 401 });
	}

	const rawOrgId =
		orgIdFromClaims(claims) ??
		(session
			? ((sessionAny.activeOrganizationId ?? sessionAny.session?.activeOrganizationId ?? null) as string | null)
			: null);

	// Re-check membership and role on every request. The token/session may be stale.
	let resolvedOrgId = rawOrgId;
	let role: TenantRole = "none";

	const resolveSingleMembership = async (): Promise<{ orgId: string; role: TenantRole } | null> => {
		if (!db) return null;
		const rows = await db
			.prepare("SELECT organizationId, role FROM member WHERE userId = ? ORDER BY createdAt ASC LIMIT 2")
			.bind(userId)
			.all<{ organizationId: string; role: string | null }>();
		const memberships = (rows.results ?? []).filter((r) => r?.organizationId);
		if (memberships.length !== 1) return memberships.length === 0 ? { orgId: "", role: "none" } : null;
		return { orgId: String(memberships[0].organizationId), role: normalizeRole(memberships[0].role) };
	};

	if (resolvedOrgId) {
		if (!db) {
			// Session-only compatibility path for tests/callers without DB.
			const member = await (auth.api as unknown as {
				getActiveMember: (args: { headers: Headers }) => Promise<{ role?: string | null } | null>;
			}).getActiveMember({ headers: request.headers });
			role = normalizeRole(member?.role);
			if (!member || role === "none") {
				throw new Error("You are not a member of the selected company.");
			}
		} else {
			const membership = await db
				.prepare("SELECT role FROM member WHERE organizationId = ? AND userId = ? LIMIT 1")
				.bind(resolvedOrgId, userId)
				.first<{ role: string | null }>();
			role = normalizeRole(membership?.role);
			if (!membership || role === "none") {
				// Stale token/session org claim: fall back only when the user has exactly one membership.
				const only = await resolveSingleMembership();
				if (only && only.orgId && only.role !== "none") {
					resolvedOrgId = only.orgId;
					role = only.role;
				} else {
					throw new Error("You are not a member of the selected company.");
				}
			}
		}
	} else {
		// Some OAuth/MCP sessions may not carry an active organization. Only auto-resolve
		// when the verified user has exactly one membership; never guess among multiple companies.
		if (!db) {
			throw new Error("No company is selected for this session. Connect again and choose a company.");
		}
		const rows = await db
			.prepare("SELECT organizationId, role FROM member WHERE userId = ? ORDER BY createdAt ASC LIMIT 2")
			.bind(userId)
			.all<{ organizationId: string; role: string | null }>();
		const memberships = (rows.results ?? []).filter((r) => r?.organizationId);
		if (memberships.length === 0) {
			throw new Error("No company membership was found for this account.");
		}
		if (memberships.length > 1) {
			throw new Error("No active company is selected for this session. This account has multiple companies; connect again after selecting a company.");
		}
		resolvedOrgId = String(memberships[0].organizationId);
		role = normalizeRole(memberships[0].role);
		if (role === "none") {
			throw new Error("You are not a member of the selected company.");
		}
	}

	// Tenant tier is stored on the organization row/metadata (shared by default). This is
	// controlled by platform/DB config, not by the user or tool input.
	let tier: TenantTier = DEFAULT_TIER;
	try {
		let org: { tier?: string | null; metadata?: string | { tier?: string | null } | null } | null = null;
		if (db) {
			const row = await db
				.prepare("SELECT metadata FROM organization WHERE id = ? LIMIT 1")
				.bind(resolvedOrgId)
				.first<{ metadata?: string | null }>();
			org = row ? { metadata: row.metadata ?? null } : null;
		} else {
			org = await (auth.api as unknown as {
				getFullOrganization: (args: { headers: Headers; query: { organizationId: string } }) => Promise<{
					tier?: string | null;
					metadata?: string | { tier?: string | null } | null;
				} | null>;
			}).getFullOrganization({
				headers: request.headers,
				query: { organizationId: resolvedOrgId },
			});
		}
		const metadataTier =
			typeof org?.metadata === "string"
				? (() => {
						try {
							return (JSON.parse(org.metadata) as { tier?: string | null }).tier;
						} catch {
							return undefined;
						}
					})()
				: org?.metadata?.tier;
		tier = normalizeTier((org as any)?.tier ?? metadataTier ?? DEFAULT_TIER);
	} catch (error) {
		// If the schema has no tier metadata yet, fail closed to shared tier.
		if (!isMissingTenantMetadataError(error)) throw error;
		tier = DEFAULT_TIER;
	}

	return assertTenantContext({
		orgId: resolvedOrgId,
		userId,
		role,
		tier,
		requestId,
	});
}

export function identityFromTenantContext(ctx: TenantContext): Identity {
	return {
		orgId: ctx.orgId,
		userId: ctx.userId,
		role: ctx.role,
	};
}


