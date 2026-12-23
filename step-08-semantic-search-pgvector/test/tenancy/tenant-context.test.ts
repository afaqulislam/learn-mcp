import { describe, expect, it } from "vitest";
import { isAdminRole, tenantEnvelope, tenantKey, tenantObjectName } from "../../src/tenant.ts";

describe("tenant helpers", () => {
	it("builds tenant-scoped keys with org prefix", () => {
		expect(tenantKey({ orgId: "org_a" }, "settings")).toBe("org:org_a:settings");
		expect(tenantKey({ orgId: "org_a" }, "cache", "orders")).toBe("org:org_a:cache:orders");
	});

	it("builds tenant-scoped durable object names from verified org and user", () => {
		expect(tenantObjectName({ orgId: "org_a", userId: "user_1" })).toBe("org:org_a:user:user_1:state");
		expect(tenantObjectName({ orgId: "org_a", userId: "user_1" }, "draft")).toBe("org:org_a:user:user_1:draft");
	});

	it("creates a tenant envelope for background work", () => {
		expect(tenantEnvelope({ orgId: "org_a", userId: "user_1", requestId: "req_1" })).toEqual({
			orgId: "org_a",
			userId: "user_1",
			requestId: "req_1",
		});
	});

	it("rejects unsafe or missing key parts", () => {
		expect(() => tenantKey({ orgId: "" }, "settings")).toThrow();
		expect(() => tenantKey({ orgId: "org a" }, "settings")).toThrow();
		expect(() => tenantObjectName({ orgId: "org_a", userId: "" })).toThrow();
	});

	it("recognizes admin roles only", () => {
		expect(isAdminRole("owner")).toBe(true);
		expect(isAdminRole("admin")).toBe(true);
		expect(isAdminRole("member")).toBe(false);
		expect(isAdminRole("none")).toBe(false);
	});
});
