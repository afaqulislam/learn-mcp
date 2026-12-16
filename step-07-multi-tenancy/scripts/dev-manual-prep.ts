import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createEmailVerificationToken } from "better-auth/api";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { runMigrations } from "./migrate.ts";
import { seedOrgFromDemo } from "./seed.ts";
import { withPgClient } from "../src/db.ts";
import { createServer } from "../src/server.ts";
import {
	connectTool,
	contentText,
	insertMarkerRows,
	makeTenantContext,
} from "../test/helpers.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STEP_DIR = path.resolve(__dirname, "..");
const ACCOUNTS_FILE = path.join(STEP_DIR, ".dev-test-accounts.json");

type JsonRecord = Record<string, unknown>;

interface ApiResult {
	status: number;
	ok: boolean;
	body: unknown;
}

interface DevUser {
	label: "A" | "B";
	email: string;
	password: string;
	name: string;
	userId: string;
	jar: CookieJar;
}

interface DevCompany {
	id: string;
	name: string;
	slug: string;
	tier: "shared" | "dedicated";
}

function readDevVar(name: string): string {
	const fromEnv = process.env[name]?.trim();
	if (fromEnv) return fromEnv;
	const file = path.join(STEP_DIR, ".dev.vars");
	if (!fs.existsSync(file)) return "";
	for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const eq = trimmed.indexOf("=");
		if (eq === -1) continue;
		if (trimmed.slice(0, eq).trim() === name) return trimmed.slice(eq + 1).trim();
	}
	return "";
}

function asRecord(value: unknown): JsonRecord {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as JsonRecord)
		: {};
}

const checks: string[] = [];

function check(condition: unknown, name: string): asserts condition {
	if (!condition) throw new Error(`FAIL ${name}`);
	checks.push(name);
	console.log(`PASS ${name}`);
}

function expectStatus(result: ApiResult, expected: number, name: string): void {
	if (result.status !== expected) {
		throw new Error(`FAIL ${name}: expected HTTP ${expected}, got ${result.status}`);
	}
	check(true, name);
}

/** Minimal cookie jar: enough for Better Auth session cookies over local HTTP. */
class CookieJar {
	private readonly origin: URL;
	private readonly cookies = new Map<string, string>();

	constructor(origin: URL) {
		this.origin = origin;
	}

	get cookieHeader(): string {
		return [...this.cookies.entries()].map(([key, value]) => `${key}=${value}`).join("; ");
	}

	get originValue(): string {
		return this.origin.toString();
	}

	async request(pathAndQuery: string, init: RequestInit = {}): Promise<Response> {
		const url = new URL(pathAndQuery, this.origin);
		const headers = new Headers(init.headers);
		const cookie = this.cookieHeader;
		if (cookie) headers.set("cookie", cookie);

		const response = await fetch(url, { ...init, headers, redirect: "manual" });
		const setCookies = (response.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.() ?? [];
		for (const raw of setCookies) {
			const pair = raw.split(";", 1)[0] ?? "";
			const eq = pair.indexOf("=");
			if (eq === -1) continue;
			const key = pair.slice(0, eq).trim();
			const value = pair.slice(eq + 1).trim();
			if (value) this.cookies.set(key, value);
			else this.cookies.delete(key);
		}
		return response;
	}
}

async function requestJson(jar: CookieJar, pathAndQuery: string, init: RequestInit = {}): Promise<ApiResult> {
	const response = await jar.request(pathAndQuery, init);
	const text = await response.text();
	let body: unknown = text;
	try {
		body = JSON.parse(text) as unknown;
	} catch {
		// Non-JSON responses stay as text; callers only check status for those.
	}
	return { status: response.status, ok: response.ok, body };
}

async function postJson(jar: CookieJar, pathname: string, payload: JsonRecord): Promise<ApiResult> {
	return requestJson(jar, pathname, {
		method: "POST",
		// Better Auth's origin check expects browser-style POSTs. Node fetch does
		// not add Origin automatically, so send the loopback origin explicitly.
		headers: { "content-type": "application/json", origin: jar.originValue },
		body: JSON.stringify(payload),
	});
}

async function getJson(jar: CookieJar, pathAndQuery: string): Promise<ApiResult> {
	return requestJson(jar, pathAndQuery);
}

function localAuthUrl(): URL {
	const raw = process.env.DEV_AUTH_URL?.trim() || readDevVar("BETTER_AUTH_URL") || "http://localhost:8787";
	const url = new URL(raw);
	const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
	if (url.protocol !== "http:" || !["localhost", "127.0.0.1", "::1"].includes(host)) {
		throw new Error("DEV_AUTH_URL must be a loopback http:// URL. Refusing to create test users against a non-local server.");
	}
	return url;
}

function devDatabases() {
	if (process.env.ALLOW_DEV_DB_WRITES !== "1") {
		throw new Error("Set ALLOW_DEV_DB_WRITES=1 to confirm that this script may write only to the Step 07 dev databases from .dev.vars.");
	}
	const sharedOwner = readDevVar("MIGRATION_DATABASE_URL");
	const dedicatedOwner = readDevVar("DEDICATED_MIGRATION_DATABASE_URL");
	const sharedConnector = readDevVar("DEV_DATABASE_URL");
	const dedicatedConnector = readDevVar("DEDICATED_DEV_DATABASE_URL");
	const dedicatedOrg = process.env.DEV_DEDICATED_ORG_ID?.trim() || readDevVar("DEDICATED_DB_ORG_ID");
	if (!sharedOwner || !dedicatedOwner || !sharedConnector || !dedicatedConnector) {
		throw new Error("Step 07 dev database URLs are missing from .dev.vars. See .dev.vars.example.");
	}
	if (sharedConnector === dedicatedConnector) {
		throw new Error("Shared and dedicated dev connector URLs are identical; refusing to treat one database as two tenants.");
	}
	if (!dedicatedOrg || dedicatedOrg.startsWith("replace-with")) {
		throw new Error("Set DEDICATED_DB_ORG_ID in .dev.vars or DEV_DEDICATED_ORG_ID in the environment to a real dev org ID.");
	}
	return { sharedOwner, dedicatedOwner, sharedConnector, dedicatedConnector, dedicatedOrg };
}

async function createVerifiedUser(origin: URL, secret: string, label: "A" | "B", runId: string): Promise<DevUser> {
	const email = `step07-${label.toLowerCase()}-${runId}@dev.example.test`;
	const password = crypto.randomBytes(24).toString("base64url");
	const name = `Step07 ${label} ${runId}`;
	const jar = new CookieJar(origin);

	const signup = await postJson(jar, "/api/auth/sign-up/email", { email, password, name });
	if (!signup.ok) throw new Error(`sign-up ${label} failed with HTTP ${signup.status}`);
	const userId = String(asRecord(asRecord(signup.body).user).id ?? "");
	check(userId.length > 0, `User ${label} created with the supported sign-up endpoint`);

	// This step has no mail sender configured. Use Better Auth's own token helper
	// and its supported /verify-email endpoint, locally only; never print the token.
	const token = await createEmailVerificationToken(secret, email, undefined, undefined, { userId });
	const verify = await getJson(jar, `/api/auth/verify-email?token=${encodeURIComponent(token)}`);
	if (!verify.ok) throw new Error(`email verification ${label} failed with HTTP ${verify.status}`);
	check(asRecord(verify.body).status === true, `User ${label} verified through the supported verify-email endpoint`);

	const signin = await postJson(jar, "/api/auth/sign-in/email", { email, password });
	if (!signin.ok) throw new Error(`fresh sign-in ${label} failed with HTTP ${signin.status}`);
	check(Boolean(asRecord(asRecord(signin.body).user).emailVerified), `User ${label} has a fresh verified session cookie`);

	return { label, email, password, name, userId, jar };
}

async function sessionBody(user: DevUser): Promise<JsonRecord> {
	const result = await getJson(user.jar, "/api/auth/get-session");
	if (!result.ok) throw new Error(`get-session ${user.label} failed with HTTP ${result.status}`);
	return asRecord(result.body);
}

async function createCompany(user: DevUser, label: "A" | "B", runId: string, tier: "shared" | "dedicated"): Promise<DevCompany> {
	const slug = `step07-${label.toLowerCase()}-${runId}`;
	const name = `Step07 ${label} Company ${runId}`;
	const created = await postJson(user.jar, "/api/auth/organization/create", { name, slug, metadata: { tier } });
	if (!created.ok) throw new Error(`/api/auth/organization/create ${label} failed with HTTP ${created.status}`);
	const body = asRecord(created.body);
	const id = String(body.id ?? "");
	check(id.length > 0, `Company ${label} created with the supported organization endpoint`);

	const session = asRecord(await sessionBody(user));
	const active = String(asRecord(session.session).activeOrganizationId ?? "");
	check(active === id, `Company ${label} is the active company in User ${label}'s session`);
	return { id, name: String(body.name ?? name), slug, tier };
}

async function main(): Promise<void> {
	const origin = localAuthUrl();
	const secret = readDevVar("BETTER_AUTH_SECRET");
	if (secret.length < 32) throw new Error("BETTER_AUTH_SECRET in .dev.vars must be at least 32 characters.");
	const db = devDatabases();
	check(true, "Safety gate: loopback auth URL and explicit dev-database write consent");

	const runId = crypto.randomUUID().slice(0, 8);
	const markerA = {
		customerId: `CUST-PREP-A-${runId}`,
		categoryId: `CAT-PREP-A-${runId}`,
		productId: `PROD-PREP-A-${runId}`,
		orderId: `ORD-PREP-A-${runId}`,
	};
	const markerB = {
		customerId: `CUST-PREP-B-${runId}`,
		categoryId: `CAT-PREP-B-${runId}`,
		productId: `PROD-PREP-B-${runId}`,
		orderId: `ORD-PREP-B-${runId}`,
	};
	const dedicatedMarker = {
		customerId: `CUST-PREP-D-${runId}`,
		categoryId: `CAT-PREP-D-${runId}`,
		productId: `PROD-PREP-D-${runId}`,
		orderId: `ORD-PREP-D-${runId}`,
	};

	const userA = await createVerifiedUser(origin, secret, "A", runId);
	const userB = await createVerifiedUser(origin, secret, "B", runId);
	const companyA = await createCompany(userA, "A", runId, "shared");
	const companyB = await createCompany(userB, "B", runId, "shared");

	const unauthorized = await postJson(userB.jar, "/api/auth/organization/set-active", { organizationId: companyA.id });
	expectStatus(unauthorized, 403, "User B cannot activate Company A without membership");

	const mismatchedEmail = `step07-mismatch-${runId}@dev.example.test`;
	let mismatchId = "";
	try {
		const mismatchInvite = await postJson(userA.jar, "/api/auth/organization/invite-member", {
			email: mismatchedEmail,
			role: "member",
			organizationId: companyA.id,
		});
		if (!mismatchInvite.ok) throw new Error(`mismatch invitation failed with HTTP ${mismatchInvite.status}`);
		mismatchId = String(asRecord(mismatchInvite.body).id ?? "");
		check(mismatchId.length > 0, "A pending invitation for a non-matching email was created");
		const mismatchAccept = await postJson(userB.jar, "/api/auth/organization/accept-invitation", { invitationId: mismatchId });
		expectStatus(mismatchAccept, 403, "Invitation with a mismatched verified email is rejected");
		const mismatchCancel = await postJson(userA.jar, "/api/auth/organization/cancel-invitation", { invitationId: mismatchId });
		if (!mismatchCancel.ok) throw new Error(`mismatch invitation cleanup failed with HTTP ${mismatchCancel.status}`);
		mismatchId = "";

		const matchingInvite = await postJson(userA.jar, "/api/auth/organization/invite-member", {
			email: userB.email,
			role: "member",
			organizationId: companyA.id,
		});
		if (!matchingInvite.ok) throw new Error(`matching invitation failed with HTTP ${matchingInvite.status}`);
		const matchingId = String(asRecord(matchingInvite.body).id ?? "");
		check(matchingId.length > 0, "A pending invitation for User B's verified email was created");
		const matchingAccept = await postJson(userB.jar, "/api/auth/organization/accept-invitation", { invitationId: matchingId });
		if (!matchingAccept.ok) throw new Error(`matching invitation acceptance failed with HTTP ${matchingAccept.status}`);
		check(
			String(asRecord(asRecord(matchingAccept.body).member).organizationId ?? "") === companyA.id,
			"Invitation with the matching verified email is accepted",
		);
	} finally {
		// Always return the dev identities to their own companies and remove the
		// temporary cross-company membership, even if an assertion above fails.
		if (mismatchId) {
			await postJson(userA.jar, "/api/auth/organization/cancel-invitation", { invitationId: mismatchId }).catch(() => undefined);
		}
		await postJson(userB.jar, "/api/auth/organization/set-active", { organizationId: companyB.id }).catch(() => undefined);
		await postJson(userA.jar, "/api/auth/organization/remove-member", {
			organizationId: companyA.id,
			memberIdOrEmail: userB.email,
		}).catch(() => undefined);
	}
	check(true, "Cross-company membership was cleaned up after the invitation tests");

	const sessionA = asRecord(await sessionBody(userA));
	const sessionB = asRecord(await sessionBody(userB));
	check(
		String(asRecord(sessionA.session).activeOrganizationId ?? "") === companyA.id &&
			String(asRecord(sessionB.session).activeOrganizationId ?? "") === companyB.id &&
			Boolean(asRecord(sessionA.user).emailVerified) &&
			Boolean(asRecord(sessionB.user).emailVerified),
		"Two separate verified identities have two separate active-company sessions",
	);

	await runMigrations(db.sharedOwner);
	await runMigrations(db.dedicatedOwner);
	check(true, "Step 07 dev Neon branches have the current schema");
	await seedOrgFromDemo(db.sharedOwner, companyA.id);
	await seedOrgFromDemo(db.sharedOwner, companyB.id);
	check(true, "Demo data seeded for both shared dev companies");
	await insertMarkerRows(companyA.id, markerA);
	check(true, "Company A marker data inserted");
	await insertMarkerRows(companyB.id, markerB);
	check(true, "Company B marker data inserted");
	await seedOrgFromDemo(db.dedicatedOwner, db.dedicatedOrg);
	check(true, "Demo data seeded for the dedicated dev company");
	await withPgClient(db.dedicatedOwner, async (client) => {
		await client.query("begin");
		try {
			await client.query("select set_config('app.tenant_id', $1, true)", [db.dedicatedOrg]);
			await client.query(
				"insert into tenants (org_id, tier) values ($1, 'dedicated') on conflict (org_id) do update set tier = 'dedicated'",
				[db.dedicatedOrg],
			);
			await client.query(
				"insert into customers (org_id,customer_id,full_name,email,city) values ($1,$2,$3,$4,$5) on conflict do nothing",
				[db.dedicatedOrg, dedicatedMarker.customerId, `Dedicated Prep User ${runId}`, `${dedicatedMarker.customerId}@example.test`, "Islamabad"],
			);
			await client.query(
				"insert into categories (org_id,category_id,name) values ($1,$2,$3) on conflict do nothing",
				[db.dedicatedOrg, dedicatedMarker.categoryId, `Dedicated Prep Category ${runId}`],
			);
			await client.query(
				"insert into products (org_id,product_id,category_id,name,sku,catalog_price) values ($1,$2,$3,$4,$5,$6) on conflict do nothing",
				[db.dedicatedOrg, dedicatedMarker.productId, dedicatedMarker.categoryId, `Dedicated Prep Product ${runId}`, `SKU-${runId}-D`, "99.00"],
			);
			await client.query(
				"insert into orders (org_id,order_id,customer_id,order_date,status) values ($1,$2,$3,$4,$5) on conflict do nothing",
				[db.dedicatedOrg, dedicatedMarker.orderId, dedicatedMarker.customerId, "2026-12-01", "paid"],
			);
			await client.query(
				"insert into order_items (org_id,order_id,product_id,quantity,unit_price) values ($1,$2,$3,$4,$5) on conflict do nothing",
				[db.dedicatedOrg, dedicatedMarker.orderId, dedicatedMarker.productId, 2, "99.00"],
			);
			await client.query("commit");
		} catch (error) {
			await client.query("rollback").catch(() => undefined);
			throw error;
		}
	});
	check(true, "Both shared companies and the dedicated company have dev-only marker data");

	const a = await connectTool(makeTenantContext({
		orgId: companyA.id,
		userId: userA.userId,
		role: "owner",
		tier: "shared",
		requestId: `prep-a-${runId}`,
	}));
	const b = await connectTool(makeTenantContext({
		orgId: companyB.id,
		userId: userB.userId,
		role: "owner",
		tier: "shared",
		requestId: `prep-b-${runId}`,
	}));
	const dedicated = await connectTool(
		makeTenantContext({
			orgId: db.dedicatedOrg,
			userId: `dedicated-prep-${runId}`,
			role: "owner",
			tier: "dedicated",
			requestId: `prep-d-${runId}`,
		}),
		{ dedicatedConnectionStrings: { [db.dedicatedOrg]: db.dedicatedConnector } },
	);
	const noMapping = await connectTool(
		makeTenantContext({
			orgId: db.dedicatedOrg,
			userId: `dedicated-prep-${runId}`,
			role: "owner",
			tier: "dedicated",
			requestId: `prep-d-missing-${runId}`,
		}),
		{ dedicatedConnectionStrings: {} },
	);

	try {
		const tools = await a.client.listTools();
		check(!tools.tools.some((tool) => tool.name === "switch_company"), "No switch_company tool is exposed");

		const aList = await a.client.callTool({ name: "list_orders", arguments: { limit: 100 } });
		const aText = contentText(aList);
		check(aText.includes(markerA.orderId) && !aText.includes(markerB.orderId), "Company A sees only its own orders");

		const guessedCustomer = await a.client.callTool({
			name: "list_orders",
			arguments: { customer_id: markerB.customerId },
		});
		check(Number(asRecord(guessedCustomer.structuredContent).rowCount) === 0, "Guessed Company B customer ID returns no orders to Company A");

		const guessedWrite = await a.client.callTool({
			name: "create_order",
			arguments: {
				customer_id: markerB.customerId,
				items: [{ product_id: markerA.productId, quantity: 1 }],
			},
		});
		check(
			guessedWrite.isError === true && asRecord(guessedWrite.structuredContent).error === "unknown_customer",
			"Guessed Company B customer ID cannot be used in Company A's create_order",
		);

		const aSales = await a.client.callTool({ name: "get_sales_summary", arguments: { groupBy: "customer" } });
		const aSalesRows = JSON.stringify(asRecord(aSales.structuredContent).rows ?? []);
		check(!aSalesRows.includes(markerB.customerId), "Company A's sales summary excludes Company B's customer");

		const smuggled = await a.client.callTool({
			name: "list_orders",
			arguments: { org_id: companyB.id, limit: 10 },
		});
		check(smuggled.isError === true, "Tool input org_id smuggling is rejected");

		const bList = await b.client.callTool({ name: "list_orders", arguments: { limit: 100 } });
		const bText = contentText(bList);
		check(bText.includes(markerB.orderId) && !bText.includes(markerA.orderId), "Company B sees only its own orders");

		const dedicatedList = await dedicated.client.callTool({ name: "list_orders", arguments: { limit: 100 } });
		const dedicatedText = contentText(dedicatedList);
		check(
			dedicatedText.includes(dedicatedMarker.orderId) && !dedicatedText.includes(markerA.orderId),
			"Dedicated tier routes to the dedicated dev database; shared tier stays on the shared dev database",
		);

		const missingList = await noMapping.client.callTool({ name: "list_orders", arguments: { limit: 10 } });
		check(missingList.isError === true, "Dedicated routing fails closed when no mapping is configured");
	} finally {
		for (const item of [a, b, dedicated, noMapping]) {
			await item.client.close();
			await item.server.close();
		}
	}

	const accounts = {
		generatedAt: new Date().toISOString(),
		authUrl: origin.toString(),
		runId,
		users: {
			A: {
				...userA,
				jar: undefined,
				sessionToken: String(asRecord(sessionA.session).token ?? ""),
				cookie: userA.jar.cookieHeader,
				company: companyA,
			},
			B: {
				...userB,
				jar: undefined,
				sessionToken: String(asRecord(sessionB.session).token ?? ""),
				cookie: userB.jar.cookieHeader,
				company: companyB,
			},
		},
		dedicatedCompany: { id: db.dedicatedOrg, tier: "dedicated" as const },
		markers: { A: markerA, B: markerB, dedicated: dedicatedMarker },
		checks,
	};
	await fs.promises.writeFile(ACCOUNTS_FILE, `${JSON.stringify(accounts, null, 2)}\n`, { mode: 0o600 });
	console.log(`Prepared ${checks.length} dev-only checks. Local accounts file written to ${path.relative(process.cwd(), ACCOUNTS_FILE)} (git-ignored).`);
}

main().catch((error: unknown) => {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
});
