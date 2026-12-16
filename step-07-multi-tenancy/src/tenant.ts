export type TenantRole = "owner" | "admin" | "member" | "none";
export type TenantTier = "shared" | "dedicated";

export interface TenantContext {
	orgId: string;
	userId: string;
	role: TenantRole;
	tier: TenantTier;
	requestId: string;
}

export interface TenantEnvelope {
	orgId: string;
	userId: string;
	requestId: string;
}

export function isValidTenantContext(ctx: TenantContext | null | undefined): ctx is TenantContext {
	return Boolean(
		ctx &&
			ctx.orgId &&
			ctx.orgId !== "unknown" &&
			ctx.userId &&
			ctx.userId !== "unknown" &&
			ctx.role !== "none",
	);
}

export function assertTenantContext(ctx: TenantContext): TenantContext {
	if (!isValidTenantContext(ctx)) {
		throw new Error("A verified company membership is required");
	}
	return ctx;
}

function sanitizeKeyPart(part: string): string {
	const value = String(part).trim();
	if (!value) throw new Error("Tenant key parts must not be empty");
	if (!/^[A-Za-z0-9._:-]+$/.test(value)) {
		throw new Error(`Tenant key part contains unsafe characters: ${part}`);
	}
	return value;
}

export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
	const orgId = sanitizeKeyPart(ctx.orgId);
	const safeParts = parts.map(sanitizeKeyPart);
	return ["org", orgId, ...safeParts].join(":");
}

export function tenantObjectName(ctx: Pick<TenantContext, "orgId" | "userId">, object = "state"): string {
	return tenantKey(ctx, "user", sanitizeKeyPart(ctx.userId), object);
}

export function tenantEnvelope(ctx: Pick<TenantContext, "orgId" | "userId" | "requestId">): TenantEnvelope {
	return {
		orgId: sanitizeKeyPart(ctx.orgId),
		userId: sanitizeKeyPart(ctx.userId),
		requestId: sanitizeKeyPart(ctx.requestId),
	};
}

export function isAdminRole(role: TenantRole): boolean {
	return role === "admin" || role === "owner";
}
