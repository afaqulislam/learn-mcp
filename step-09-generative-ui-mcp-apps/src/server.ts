import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { withTenantTransaction, type TenantDbRouting } from "./db.ts";
import { assertTenantContext, isAdminRole, isValidTenantContext, tenantEnvelope, tenantKey, type TenantContext } from "./tenant.ts";
import { ordersTableHtml } from "./widgets/generated/orders-table.html.ts";
import { salesChartHtml } from "./widgets/generated/sales-chart.html.ts";
import { orderFormHtml } from "./widgets/generated/order-form.html.ts";

import {
	embedText,
	formatVectorForPg,
	MAX_POLICY_DOCUMENT_CHARS,
	MAX_POLICY_QUERY_CHARS,
	MAX_PRODUCT_QUERY_CHARS,
	normalizeDocumentId,
	normalizeTitle,
	parseDistanceThreshold,
	validatePolicyDocument,
	type EmbeddingEnv,
} from "./embeddings.ts";
import { shapeProductHits, shapeSearchPolicyResult } from "./retrieval.ts";

export interface CompanySettings {
	companyName: string;
	currency: string;
	fiscalYearStartMonth: number;
	salesThreshold: number;
	updatedAt: string;
}

const DEFAULT_SETTINGS: Omit<CompanySettings, "companyName" | "updatedAt"> = {
	currency: "USD",
	fiscalYearStartMonth: 1,
	salesThreshold: 10,
};

function defaultSettings(companyName: string): CompanySettings {
	return { companyName, ...DEFAULT_SETTINGS, updatedAt: new Date().toISOString() };
}

function normalizeSettings(raw: unknown, companyName: string): CompanySettings {
	const base = defaultSettings(companyName);
	if (!raw || typeof raw !== "object") return base;
	const r = raw as Record<string, unknown>;
	const currency = typeof r.currency === "string" && /^[A-Z]{3}$/.test(r.currency.trim().toUpperCase()) ? r.currency.trim().toUpperCase() : base.currency;
	const fiscalYearStartMonth = typeof r.fiscalYearStartMonth === "number" && Number.isInteger(r.fiscalYearStartMonth) && r.fiscalYearStartMonth >= 1 && r.fiscalYearStartMonth <= 12 ? r.fiscalYearStartMonth : base.fiscalYearStartMonth;
	const salesThreshold = typeof r.salesThreshold === "number" && Number.isInteger(r.salesThreshold) && r.salesThreshold >= 0 && r.salesThreshold <= 100000 ? r.salesThreshold : base.salesThreshold;
	const name = typeof r.companyName === "string" && r.companyName.trim() ? r.companyName.trim().slice(0, 120) : companyName;
	const updatedAt = typeof r.updatedAt === "string" && r.updatedAt ? r.updatedAt : base.updatedAt;
	return { companyName: name, currency, fiscalYearStartMonth, salesThreshold, updatedAt };
}

function settingsCacheKey(ctx: Pick<TenantContext, "orgId">): string {
	return tenantKey(ctx, "settings");
}

import {
	BUSINESS_QUESTIONS,
	CREATE_ORDER_CUSTOMER_SQL,
	CREATE_ORDER_INSERT_SQL,
	CREATE_ORDER_ITEMS_SQL,
	CREATE_ORDER_PRODUCTS_SQL,
	CREATE_ORDER_READ_SQL,
	CREATE_ORDER_TOTAL_SQL,
	DESCRIBE_SCHEMA_SUMMARY,
	FLAT_ANOMALY_DIAGNOSTICS_SQL,
	GET_CUSTOMER_SQL,
	GET_ORDER_SQL,
	GET_PRODUCT_SQL,
	LIST_CUSTOMERS_SQL,
	LIST_ORDERS_SQL,
	LIST_PRODUCTS_SQL,
	QUESTION_DEFINITIONS,
	SUMMARY_CUSTOMER_SQL,
	SUMMARY_MONTH_SQL,
	SUMMARY_PRODUCT_SQL,
	SUMMARY_TOTALS_SQL,
	businessQuestionSchema,
	type BusinessQuestion,
} from "./sales-queries.ts";

export const SERVER_NAME = "learn-mcp-step-09";
export const SERVER_VERSION = "0.0.1";

export type Identity = { orgId: string; userId: string; role: "admin" | "member" | "owner" | "none" };

export interface SalesServerConfig {
	routing: TenantDbRouting;
	getCachedSettings?: (key: string) => Promise<string | null>;
	putCachedSettings?: (key: string, value: string) => Promise<void>;
	deleteCachedSettings?: (key: string) => Promise<void>;
	embeddingEnv?: EmbeddingEnv;
	authApi?: {
		listCompaniesForUser: (userId: string) => Promise<Array<{ id: string; name: string; role: string }>>;
		inviteMember: (input: { orgId: string; email: string; role: "member" | "admin" | "owner"; inviterUserId: string }) => Promise<{ id: string; email: string; role: string }>;
		removeMember: (input: { orgId: string; memberId?: string; email?: string }) => Promise<{ removedUserId: string; removedEmail?: string }>;
	};
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function isIsoDate(value: string): boolean {
	if (!ISO_DATE.test(value)) return false;
	const parsed = new Date(`${value}T00:00:00.000Z`);
	return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

const dateSchema = z
	.string()
	.regex(ISO_DATE, "Use YYYY-MM-DD")
	.refine(isIsoDate, "Use a real calendar date in YYYY-MM-DD form");

function validIdentity(identity: Identity): boolean {
	return Boolean(identity.orgId && identity.orgId !== "unknown" && identity.role !== "none");
}

function errorResult(code: string, message: string, extra: Record<string, unknown> = {}) {
	return {
		content: [{ type: "text" as const, text: message }],
		isError: true,
		structuredContent: { ok: false, error: code, ...extra },
	};
}

function forbidden() {
	return errorResult("forbidden", "Forbidden: valid company membership is required.");
}

function logDbError(tool: string, err: unknown): void {
	const code =
		typeof err === "object" && err !== null && "code" in err && typeof (err as { code?: unknown }).code === "string"
			? (err as { code: string }).code
			: "unknown";
	console.error(`${tool} database error: code=${code}`);
}

function formatRowsAsText(rows: readonly Record<string, unknown>[]): string {
	return rows
		.map((row, idx) => {
			const pairs = Object.entries(row).map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`);
			return `${idx + 1}. ${pairs.join(" | ")}`;
		})
		.join("\n");
}

function formatSchemaText(): string {
	const lines: string[] = [
		`Normalized 3NF sales schema (${DESCRIBE_SCHEMA_SUMMARY.tables.length} tables, scoped by org_id):`,
		"",
	];
	for (const t of DESCRIBE_SCHEMA_SUMMARY.tables) {
		lines.push(`Table: ${t.name} — ${t.purpose}`);
		lines.push(`  Primary Key: (${t.primaryKey.join(", ")})`);
		if (t.uniqueConstraints.length > 0) {
			lines.push(`  Unique: ${t.uniqueConstraints.map((u) => `(${u.join(", ")})`).join(", ")}`);
		}
		if (t.foreignKeys.length > 0) {
			lines.push(
				`  Foreign Keys: ${t.foreignKeys
					.map((fk) => `(${fk.columns.join(", ")}) -> ${fk.references} ON DELETE ${fk.onDelete}`)
					.join("; ")}`,
			);
		}
		lines.push("  Columns:");
		for (const c of t.columns) {
			const parts = [`${c.name}: ${c.type}`, c.nullable ? "NULL" : "NOT NULL"];
			if ("check" in c && c.check) parts.push(`CHECK (${c.check})`);
			if ("note" in c && c.note) parts.push(`-- ${c.note}`);
			lines.push(`    - ${parts.join(" ")}`);
		}
		lines.push("");
	}
	lines.push("Relationships:");
	for (const r of DESCRIBE_SCHEMA_SUMMARY.relationships) {
		lines.push(`- ${r}`);
	}
	lines.push(`Staging table: ${DESCRIBE_SCHEMA_SUMMARY.stagingTable}`);
	lines.push(`Available business questions: ${BUSINESS_QUESTIONS.join(", ")}`);
	lines.push(
		"Row-level security: forced on every business table; reads and writes are scoped by current_setting('app.tenant_id', true) from the verified token.",
	);
	return lines.join("\n");
}

function encodeCursor(date: string, id: string): string {
	const json = JSON.stringify({ d: date, id });
	return btoa(json).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeCursor(cursor: string): { date: string; id: string } {
	const base64 = cursor.replace(/-/g, "+").replace(/_/g, "/");
	const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
	const parsed = JSON.parse(atob(padded)) as unknown;
	if (
		!parsed ||
		typeof parsed !== "object" ||
		typeof (parsed as { d?: unknown }).d !== "string" ||
		typeof (parsed as { id?: unknown }).id !== "string"
	) {
		throw new Error("cursor shape");
	}
	const date = (parsed as { d: string }).d;
	const id = (parsed as { id: string }).id;
	if (!isIsoDate(date) || id.length === 0 || id.length > 128) throw new Error("cursor values");
	return { date, id };
}

function todayUtc(): string {
	return new Date().toISOString().slice(0, 10);
}

export function createServer(config: SalesServerConfig, getTenantContext: () => Promise<TenantContext>): McpServer {
	const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
	// Cast needed to avoid SDK generic friction when registering Zod v4 schemas.
	const s: any = server;

	const WIDGETS = {
		ordersTable: { name: "Orders table widget", uri: "ui://widgets/orders-table.html", html: ordersTableHtml },
		salesChart: { name: "Sales chart widget", uri: "ui://widgets/sales-chart.html", html: salesChartHtml },
		orderForm: { name: "Order form widget", uri: "ui://widgets/order-form.html", html: orderFormHtml },
	} as const;

	for (const widget of Object.values(WIDGETS)) {
		s.registerResource(widget.name, widget.uri, {
			description: `${widget.name} for Stockroom sales data. Renders company-scoped tool results inside the chat.`,
			mimeType: RESOURCE_MIME_TYPE,
		}, async () => ({
			contents: [{
				uri: widget.uri,
				mimeType: RESOURCE_MIME_TYPE,
				text: widget.html,
			}],
		}));
	}

	s.registerTool(
		"describe_schema",
		{
			title: "Describe sales database schema",
			description:
				"Use when the user asks how the Stockroom sales database is structured, what tables and columns exist, or how primary keys, foreign keys, and tenant isolation work. Returns a concise schema summary without sample rows.",
			inputSchema: z.object({}).strict(),
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async () => {
			const ctx = await getTenantContext();
			if (!isValidTenantContext(ctx)) return forbidden(); const identity = { orgId: ctx.orgId, userId: ctx.userId, role: ctx.role } as Identity;
			if (!validIdentity(identity)) return forbidden();

			return {
				content: [{ type: "text" as const, text: formatSchemaText() }],
				structuredContent: {
					ok: true,
					schema: DESCRIBE_SCHEMA_SUMMARY,
					availableQuestions: BUSINESS_QUESTIONS,
					security: {
						rowLevelSecurity: "forced",
						tenantSetting: "app.tenant_id",
						connectorRole: "app_connector",
					},
				},
			};
		},
	);

	s.registerTool(
		"answer_business_question",
		{
			title: "Answer sales business question",
			description:
				"Use to answer one of ten predefined sales analytics questions for the signed-in user's company using fixed, reviewed, parameterized SQL over the normalized 3NF tables. Never accepts arbitrary SQL.",
			inputSchema: z
				.object({
					question: businessQuestionSchema.describe(
						"Named business question to run against the signed-in user's company sales data.",
					),
				})
				.strict(),
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async ({ question }: { question: BusinessQuestion }) => {
			const ctx = await getTenantContext();
			if (!isValidTenantContext(ctx)) return forbidden(); const identity = { orgId: ctx.orgId, userId: ctx.userId, role: ctx.role } as Identity;
			if (!validIdentity(identity)) return forbidden();

			const def = QUESTION_DEFINITIONS[question];
			try {
				const result = await withTenantTransaction(config.routing, ctx, async (tx) => {
					const res = await tx.query(def.normalizedSql, [identity.orgId]);
					return res.rows;
				});
				const text =
					result.length === 0
						? `${def.title} (${def.name}): 0 rows found for your company. Run the seed script to copy demo data into your organization if needed.`
						: `${def.title} (${def.name}) — ${result.length} row(s):\n${def.description}\n\n${formatRowsAsText(result)}`;
				return {
					content: [{ type: "text" as const, text }],
					structuredContent: {
						ok: true,
						question: def.name,
						title: def.title,
						description: def.description,
						rowCount: result.length,
						rows: result,
					},
				};
			} catch (err) {
				logDbError("answer_business_question", err);
				return errorResult(
					"db_error",
					"Database query failed while answering the business question.",
					{ question },
				);
			}
		},
	);

	s.registerTool(
		"compare_designs",
		{
			title: "Compare flat spreadsheet vs normalized 3NF schema",
			description:
				"Use when the user asks why normalization matters, why a flat spreadsheet caused inconsistent values (such as a customer having two different cities or missing revenue), or wants to compare staging.flat_sales against the normalized 3NF tables for a named business question.",
			inputSchema: z
				.object({
					question: businessQuestionSchema.describe(
						"Named business question to run against both staging.flat_sales and the normalized 3NF tables.",
					),
				})
				.strict(),
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async ({ question }: { question: BusinessQuestion }) => {
			const ctx = await getTenantContext();
			if (!isValidTenantContext(ctx)) return forbidden(); const identity = { orgId: ctx.orgId, userId: ctx.userId, role: ctx.role } as Identity;
			if (!validIdentity(identity)) return forbidden();

			const def = QUESTION_DEFINITIONS[question];
			try {
				const comparison = await withTenantTransaction(config.routing, ctx, async (tx) => {
					// Run sequentially on a single pg client to avoid pg@9 concurrent query deprecation.
					const flatRes = await tx.query(def.flatSql, [identity.orgId]);
					const normRes = await tx.query(def.normalizedSql, [identity.orgId]);
					const multiRes = await tx.query<{ multi_product_rows: number }>(
						FLAT_ANOMALY_DIAGNOSTICS_SQL.multiProductRows,
						[identity.orgId],
					);
					const cityRes = await tx.query(FLAT_ANOMALY_DIAGNOSTICS_SQL.inconsistentCities, [identity.orgId]);
					const priceRes = await tx.query(FLAT_ANOMALY_DIAGNOSTICS_SQL.inconsistentCatalogPrices, [identity.orgId]);
					return {
						flatRows: flatRes.rows,
						normalizedRows: normRes.rows,
						anomalies: {
							multiProductRows: multiRes.rows[0]?.multi_product_rows ?? 0,
							inconsistentCities: cityRes.rows,
							inconsistentCatalogPrices: priceRes.rows,
						},
					};
				});

				const rowsDiffer = JSON.stringify(comparison.flatRows) !== JSON.stringify(comparison.normalizedRows);
				const text = [
					`Comparison for ${def.title} (${def.name}) — flat vs normalized 3NF:`,
					`Results differ: ${rowsDiffer ? "YES" : "NO"}`,
					`Why it matters: ${def.anomalyNote}`,
					"",
					"Anomalies detected in staging.flat_sales:",
					`- Multi-product 1NF violation rows: ${comparison.anomalies.multiProductRows}`,
					`- Customers with conflicting cities (${comparison.anomalies.inconsistentCities.length}): ${
						comparison.anomalies.inconsistentCities.length > 0
							? formatRowsAsText(comparison.anomalies.inconsistentCities)
							: "(none)"
					}`,
					`- Products with conflicting catalog prices (${comparison.anomalies.inconsistentCatalogPrices.length}): ${
						comparison.anomalies.inconsistentCatalogPrices.length > 0
							? formatRowsAsText(comparison.anomalies.inconsistentCatalogPrices)
							: "(none)"
					}`,
					"",
					`Normalized 3NF result (${comparison.normalizedRows.length} row(s)):`,
					comparison.normalizedRows.length > 0 ? formatRowsAsText(comparison.normalizedRows) : "(no rows)",
					"",
					`Flat staging.flat_sales result (${comparison.flatRows.length} row(s)):`,
					comparison.flatRows.length > 0 ? formatRowsAsText(comparison.flatRows) : "(no rows)",
				].join("\n");

				return {
					content: [{ type: "text" as const, text }],
					structuredContent: {
						ok: true,
						question: def.name,
						title: def.title,
						resultsDiffer: rowsDiffer,
						anomalyNote: def.anomalyNote,
						anomalies: comparison.anomalies,
						flat: { rowCount: comparison.flatRows.length, rows: comparison.flatRows },
						normalized: { rowCount: comparison.normalizedRows.length, rows: comparison.normalizedRows },
					},
				};
			} catch (err) {
				logDbError("compare_designs", err);
				return errorResult("db_error", "Database query failed while comparing schema designs.", { question });
			}
		},
	);

	s.registerTool(
		"list_orders",
		{
			title: "List orders",
			description:
				"Use when the user asks to browse, show, list, or filter recent orders. Opens an interactive Orders table widget in the chat (best for 'show my orders', 'recent orders', 'pending orders', 'orders for this customer'). Returns a small page of company-scoped order headers with totals and a nextCursor. Never returns an entire table.",
			inputSchema: z
				.object({
					from: dateSchema.optional().describe("Earliest order_date to include, YYYY-MM-DD."),
					to: dateSchema.optional().describe("Latest order_date to include, YYYY-MM-DD."),
					status: z.enum(["pending", "paid", "shipped", "cancelled"]).optional(),
					customer_id: z.string().min(1).max(64).optional().describe("Exact customer_id in the company."),
					product_id: z.string().min(1).max(64).optional().describe("Only orders containing this product_id."),
					limit: z.number().int().min(1).max(100).default(25).describe("Page size, 1 to 100."),
					cursor: z
						.string()
						.min(1)
						.max(512)
						.optional()
						.describe("The nextCursor value from the previous list_orders call."),
				})
				.strict(),
			_meta: {
				ui: { resourceUri: WIDGETS.ordersTable.uri },
				"ui/resourceUri": WIDGETS.ordersTable.uri,
			},
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async (args: {
			from?: string;
			to?: string;
			status?: "pending" | "paid" | "shipped" | "cancelled";
			customer_id?: string;
			product_id?: string;
			limit: number;
			cursor?: string;
		}) => {
			const ctx = await getTenantContext();
			if (!isValidTenantContext(ctx)) return forbidden(); const identity = { orgId: ctx.orgId, userId: ctx.userId, role: ctx.role } as Identity;
			if (!validIdentity(identity)) return forbidden();
			if (args.from && args.to && args.from > args.to) {
				return errorResult("invalid_range", "The from date must be on or before the to date.");
			}

			let cursor: { date: string; id: string } | null = null;
			if (args.cursor) {
				try {
					cursor = decodeCursor(args.cursor);
				} catch {
					return errorResult(
						"invalid_cursor",
						"Invalid cursor. Use the nextCursor value returned by a previous list_orders call, or omit it to start again.",
					);
				}
			}

			try {
				const rows = await withTenantTransaction(config.routing, ctx, async (tx) => {
					const res = await tx.query(
						LIST_ORDERS_SQL,
						[
							identity.orgId,
							args.from ?? null,
							args.to ?? null,
							args.status ?? null,
							args.customer_id ?? null,
							args.product_id ?? null,
							cursor?.date ?? null,
							cursor?.id ?? null,
							args.limit + 1,
						],
					);
					return res.rows;
				});

				const hasMore = rows.length > args.limit;
				const page = hasMore ? rows.slice(0, args.limit) : rows;
				const last = page[page.length - 1] as { order_date?: string; order_id?: string } | undefined;
				const nextCursor = hasMore && last?.order_date && last.order_id
					? encodeCursor(last.order_date, last.order_id)
					: null;

				const text =
					page.length === 0
						? "No orders matched those filters."
						: `${page.length} order(s) returned${nextCursor ? " (more available; pass nextCursor for the next page)" : ""}:\n${formatRowsAsText(page)}`;

				return {
					content: [{ type: "text" as const, text }],
					structuredContent: {
						ok: true,
						filters: {
							from: args.from ?? null,
							to: args.to ?? null,
							status: args.status ?? null,
							customer_id: args.customer_id ?? null,
							product_id: args.product_id ?? null,
						},
						limit: args.limit,
						rowCount: page.length,
						nextCursor,
						orders: page,
					},
				};
			} catch (err) {
				logDbError("list_orders", err);
				return errorResult("db_error", "Database query failed while listing orders.");
			}
		},
	);

	s.registerTool(
		"list_customers",
		{
			title: "List customers",
			description:
				"Use when the user asks which customers belong to their own company, or wants to discover a customer_id for a later tool call. Returns a small bounded page of customers from the signed-in user's active company. The company comes only from the verified session; this tool has no company or user selector.",
			inputSchema: z
				.object({
					limit: z.number().int().min(1).max(100).default(25).describe("Page size, 1 to 100."),
				})
				.strict(),
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async ({ limit }: { limit: number }) => {
			const ctx = await getTenantContext();
			if (!isValidTenantContext(ctx)) return forbidden(); const identity = { orgId: ctx.orgId, userId: ctx.userId, role: ctx.role } as Identity;
			if (!validIdentity(identity)) return forbidden();

			try {
				const rows = await withTenantTransaction(config.routing, ctx, async (tx) => {
					const res = await tx.query(LIST_CUSTOMERS_SQL, [identity.orgId, limit]);
					return res.rows;
				});
				const text = rows.length === 0
					? "No customers were found for your company."
					: `${rows.length} customer(s) returned:\n${formatRowsAsText(rows)}`;
				return {
					content: [{ type: "text" as const, text }],
					structuredContent: { ok: true, rowCount: rows.length, customers: rows },
				};
			} catch (err) {
				logDbError("list_customers", err);
				return errorResult("db_error", "Database query failed while listing customers.");
			}
		},
	);

	s.registerTool(
		"get_customer",
		{
			title: "Get customer",
			description:
				"Use when the user asks for one customer by customer_id in their own company. The company comes only from the verified session; guessed IDs from another company return not_found, and there is no company or user selector.",
			inputSchema: z
				.object({
					customer_id: z.string().trim().min(1).max(64).describe("Exact customer_id in the signed-in user's active company."),
				})
				.strict(),
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async ({ customer_id }: { customer_id: string }) => {
			const ctx = await getTenantContext();
			if (!isValidTenantContext(ctx)) return forbidden(); const identity = { orgId: ctx.orgId, userId: ctx.userId, role: ctx.role } as Identity;
			if (!validIdentity(identity)) return forbidden();

			try {
				const row = await withTenantTransaction(config.routing, ctx, async (tx) => {
					const res = await tx.query(GET_CUSTOMER_SQL, [identity.orgId, customer_id]);
					return res.rows[0] as Record<string, unknown> | undefined;
				});
				if (!row) return errorResult("not_found", "No customer with that ID exists in your company.", { customer_id });
				return {
					content: [{ type: "text" as const, text: `Customer ${customer_id}: ${formatRowsAsText([row])}` }],
					structuredContent: { ok: true, customer: row },
				};
			} catch (err) {
				logDbError("get_customer", err);
				return errorResult("db_error", "Database query failed while loading the customer.", { customer_id });
			}
		},
	);

	s.registerTool(
		"list_products",
		{
			title: "List products",
			description:
				"Use when the user asks which products belong to their own company, or wants to discover a product_id for a later tool call. Returns a small bounded page of products with category names and catalog prices from the signed-in user's active company. The company comes only from the verified session; this tool has no company or user selector.",
			inputSchema: z
				.object({
					limit: z.number().int().min(1).max(100).default(25).describe("Page size, 1 to 100."),
				})
				.strict(),
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async ({ limit }: { limit: number }) => {
			const ctx = await getTenantContext();
			if (!isValidTenantContext(ctx)) return forbidden(); const identity = { orgId: ctx.orgId, userId: ctx.userId, role: ctx.role } as Identity;
			if (!validIdentity(identity)) return forbidden();

			try {
				const rows = await withTenantTransaction(config.routing, ctx, async (tx) => {
					const res = await tx.query(LIST_PRODUCTS_SQL, [identity.orgId, limit]);
					return res.rows;
				});
				const text = rows.length === 0
					? "No products were found for your company."
					: `${rows.length} product(s) returned:\n${formatRowsAsText(rows)}`;
				return {
					content: [{ type: "text" as const, text }],
					structuredContent: { ok: true, rowCount: rows.length, products: rows },
				};
			} catch (err) {
				logDbError("list_products", err);
				return errorResult("db_error", "Database query failed while listing products.");
			}
		},
	);

	s.registerTool(
		"get_product",
		{
			title: "Get product",
			description:
				"Use when the user asks for one product by product_id in their own company. The company comes only from the verified session; guessed IDs from another company return not_found, and there is no company or user selector.",
			inputSchema: z
				.object({
					product_id: z.string().trim().min(1).max(64).describe("Exact product_id in the signed-in user's active company."),
				})
				.strict(),
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async ({ product_id }: { product_id: string }) => {
			const ctx = await getTenantContext();
			if (!isValidTenantContext(ctx)) return forbidden(); const identity = { orgId: ctx.orgId, userId: ctx.userId, role: ctx.role } as Identity;
			if (!validIdentity(identity)) return forbidden();

			try {
				const row = await withTenantTransaction(config.routing, ctx, async (tx) => {
					const res = await tx.query(GET_PRODUCT_SQL, [identity.orgId, product_id]);
					return res.rows[0] as Record<string, unknown> | undefined;
				});
				if (!row) return errorResult("not_found", "No product with that ID exists in your company.", { product_id });
				return {
					content: [{ type: "text" as const, text: `Product ${product_id}: ${formatRowsAsText([row])}` }],
					structuredContent: { ok: true, product: row },
				};
			} catch (err) {
				logDbError("get_product", err);
				return errorResult("db_error", "Database query failed while loading the product.", { product_id });
			}
		},
	);

	s.registerTool(
		"get_order",
		{
			title: "Get order",
			description:
				"Use when the user asks for one order by order_id in their own company. Returns the order header and its item lines using the same normalized orders, customers, products and order_items schema that create_order writes. The company comes only from the verified session; guessed IDs from another company return not_found, and there is no company or user selector.",
			inputSchema: z
				.object({
					order_id: z.string().trim().min(1).max(64).describe("Exact order_id in the signed-in user's active company."),
				})
				.strict(),
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async ({ order_id }: { order_id: string }) => {
			const ctx = await getTenantContext();
			if (!isValidTenantContext(ctx)) return forbidden(); const identity = { orgId: ctx.orgId, userId: ctx.userId, role: ctx.role } as Identity;
			if (!validIdentity(identity)) return forbidden();

			try {
				const order = await withTenantTransaction(config.routing, ctx, async (tx) => {
					const header = await tx.query(GET_ORDER_SQL, [identity.orgId, order_id]);
					const found = header.rows[0] as Record<string, unknown> | undefined;
					if (!found) return null;
					const lines = await tx.query(CREATE_ORDER_READ_SQL, [identity.orgId, order_id]);
					return { ...found, items: lines.rows };
				});
				if (!order) return errorResult("not_found", "No order with that ID exists in your company.", { order_id });
				return {
					content: [{ type: "text" as const, text: `Order ${order_id}: ${formatRowsAsText([order])}` }],
					structuredContent: { ok: true, order },
				};
			} catch (err) {
				logDbError("get_order", err);
				return errorResult("db_error", "Database query failed while loading the order.", { order_id });
			}
		},
	);

	s.registerTool(
		"get_sales_summary",
		{
			title: "Get sales summary",
			description:
				"Use when the user asks for sales totals, trends, or a chart/graph by month, product, or customer (for example 'sales by month chart', 'top products by revenue', 'customer revenue summary'). Opens an interactive Sales chart widget in the chat. Returns a bounded, ranked company-scoped summary with optional date filters.",
			inputSchema: z
				.object({
					groupBy: z.enum(["month", "product", "customer"]).describe("How to group the totals."),
					from: dateSchema.optional().describe("Earliest order_date to include, YYYY-MM-DD."),
					to: dateSchema.optional().describe("Latest order_date to include, YYYY-MM-DD."),
					limit: z.number().int().min(1).max(50).default(12).describe("Maximum summary rows, 1 to 50."),
				})
				.strict(),
			_meta: {
				ui: { resourceUri: WIDGETS.salesChart.uri },
				"ui/resourceUri": WIDGETS.salesChart.uri,
			},
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async (args: {
			groupBy: "month" | "product" | "customer";
			from?: string;
			to?: string;
			limit: number;
		}) => {
			const ctx = await getTenantContext();
			if (!isValidTenantContext(ctx)) return forbidden(); const identity = { orgId: ctx.orgId, userId: ctx.userId, role: ctx.role } as Identity;
			if (!validIdentity(identity)) return forbidden();
			if (args.from && args.to && args.from > args.to) {
				return errorResult("invalid_range", "The from date must be on or before the to date.");
			}

			const sql =
				args.groupBy === "month"
					? SUMMARY_MONTH_SQL
					: args.groupBy === "product"
						? SUMMARY_PRODUCT_SQL
						: SUMMARY_CUSTOMER_SQL;

			try {
				const result = await withTenantTransaction(config.routing, ctx, async (tx) => {
					// Sequential queries on one client: pg@9 deprecates concurrent queries.
					const totalsRes = await tx.query<{ order_count: number; revenue: string }>(SUMMARY_TOTALS_SQL, [
						identity.orgId,
						args.from ?? null,
						args.to ?? null,
					]);
					const rowsRes = await tx.query(sql, [
						identity.orgId,
						args.from ?? null,
						args.to ?? null,
						args.limit,
					]);
					return {
						totals: totalsRes.rows[0] ?? { order_count: 0, revenue: "0.00" },
						rows: rowsRes.rows,
					};
				});

				const text = [
					`Sales summary by ${args.groupBy} for your company:`,
					`Overall: ${result.totals.order_count} order(s), revenue ${result.totals.revenue}`,
					args.from || args.to ? `Date filter: ${args.from ?? "start"} to ${args.to ?? "today"}` : "Date filter: none",
					"",
					result.rows.length === 0 ? "No summary rows matched." : formatRowsAsText(result.rows),
				].join("\n");

				return {
					content: [{ type: "text" as const, text }],
					structuredContent: {
						ok: true,
						groupBy: args.groupBy,
						from: args.from ?? null,
						to: args.to ?? null,
						limit: args.limit,
						totals: result.totals,
						rowCount: result.rows.length,
						rows: result.rows,
					},
				};
			} catch (err) {
				logDbError("get_sales_summary", err);
				return errorResult("db_error", "Database query failed while building the sales summary.", {
					groupBy: args.groupBy,
				});
			}
		},
	);


	s.registerTool(
		"search_sales_policy",
		{
			title: "Search sales policy",
			description:
				"Use when the user asks about company sales policy (discounts, returns, credit terms, shipping rules). Embeds the question and returns up to 3 nearest policy passages for the signed-in company only, with document, line, and similarity. If nothing is close enough it abstains and tells you to say the policies do not cover the question. Read-only; cite the document and line for every policy claim.",
			inputSchema: z
				.object({
					query: z.string().trim().min(3).max(MAX_POLICY_QUERY_CHARS).describe("The policy question in the user's own words."),
					limit: z.number().int().min(1).max(3).default(3).describe("Max passages to return (1-3)."),
				})
				.strict(),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		},
		async ({ query, limit }: { query: string; limit: number }) => {
			const ctx = await getTenantContext();
			if (!isValidTenantContext(ctx)) return forbidden();
			try {
				const threshold = parseDistanceThreshold(config.embeddingEnv?.SEARCH_DISTANCE_THRESHOLD);
				const vector = await embedText(query, config.embeddingEnv);
				const rows = await withTenantTransaction(config.routing, ctx, async (tx) => {
					const res = await tx.query(
						`select document_id, line, content, (embedding <=> $2::vector) as distance
						 from policy_passages
						 where org_id = $1
						 order by embedding <=> $2::vector
						 limit $3`,
						[ctx.orgId, formatVectorForPg(vector), limit],
					);
					return res.rows as Array<{ document_id: string; line: number; content: string; distance: number | string }>;
				});
				const shaped = shapeSearchPolicyResult({
					query,
					threshold,
					rows: rows.map((r) => ({
						orgId: ctx.orgId,
						documentId: r.document_id,
						line: Number(r.line),
						content: String(r.content),
						distance: Number(r.distance),
						similarity: 0,
					})),
				});
				const text = shaped.abstained
					? `Policy search abstained (no passage within distance threshold ${shaped.threshold}). ${shaped.message}`
					: [
						`Policy passages for your company (cite document and line):`,
						...shaped.passages.map((p) => `- ${p.documentId} line ${p.line} (distance ${p.distance}): ${p.content}`),
						shaped.message,
					].join("\n");
				return { content: [{ type: "text" as const, text }], structuredContent: shaped };
			} catch (err) {
				logDbError("search_sales_policy", err);
				const message = err instanceof Error ? err.message : "Policy search failed.";
				return errorResult("search_error", message.includes("embedding") ? message : "Policy search failed.", { query });
			}
		},
	);

	s.registerTool(
		"find_products",
		{
			title: "Find products by meaning",
			description:
				"Use when the user describes a product need in natural language (for example cold storage, packaging, sealing). Embeds the query and returns the closest products for the signed-in company by description meaning. Read-only; cite product id/name/SKU in the answer.",
			inputSchema: z
				.object({
					query: z.string().trim().min(2).max(MAX_PRODUCT_QUERY_CHARS).describe("What the user is looking for, in their own words."),
					limit: z.number().int().min(1).max(10).default(5).describe("Max products to return (1-10)."),
				})
				.strict(),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		},
		async ({ query, limit }: { query: string; limit: number }) => {
			const ctx = await getTenantContext();
			if (!isValidTenantContext(ctx)) return forbidden();
			try {
				const vector = await embedText(query, config.embeddingEnv);
				const rows = await withTenantTransaction(config.routing, ctx, async (tx) => {
					const res = await tx.query(
						`select product_id, name, sku, coalesce(description, '') as description, catalog_price::text as catalog_price,
						        (description_embedding <=> $2::vector) as distance
						 from products
						 where org_id = $1 and description_embedding is not null
						 order by description_embedding <=> $2::vector
						 limit $3`,
						[ctx.orgId, formatVectorForPg(vector), limit],
					);
					return res.rows as Array<{ product_id: string; name: string; sku: string; description: string; catalog_price: string; distance: number | string }>;
				});
				const products = shapeProductHits(rows.map((r) => ({
					productId: r.product_id,
					name: r.name,
					sku: r.sku,
					description: String(r.description ?? ""),
					catalogPrice: String(r.catalog_price),
					distance: Number(r.distance),
					similarity: 0,
				})));
				const text = products.length === 0
					? "No products with embeddings were found for your company."
					: `Closest products by meaning (${products.length}):\n${products.map((p) => `- ${p.productId} ${p.name} (${p.sku}) distance ${p.distance}: ${p.description}`).join("\n")}`;
				return { content: [{ type: "text" as const, text }], structuredContent: { ok: true, query, products } };
			} catch (err) {
				logDbError("find_products", err);
				const message = err instanceof Error ? err.message : "Product search failed.";
				return errorResult("search_error", message.includes("embedding") ? message : "Product search failed.", { query });
			}
		},
	);

	s.registerTool(
		"add_policy_document",
		{
			title: "Add policy document",
			description:
				"Admin-only. Adds or replaces a company policy document by splitting it into one passage per rule line, embedding each passage, and storing it for the signed-in company in one transaction. Use when an admin wants to update policy knowledge. Members get a clear error. Read-only? no: writes policy passages for the active company.",
			inputSchema: z
				.object({
					document_id: z.string().trim().min(2).max(64).describe("Stable document id (lowercase letters/numbers/._-), e.g. discount-policy."),
					title: z.string().trim().min(2).max(120).describe("Human title for the document."),
					content: z.string().min(1).max(MAX_POLICY_DOCUMENT_CHARS).describe("Policy text, at most 12000 characters. One rule per line; empty lines are ignored."),
				})
				.strict(),
			// It replaces the stored version of this document, so old passages are deleted.
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
		},
		async ({ document_id, title, content }: { document_id: string; title: string; content: string }) => {
			const ctx = await getTenantContext();
			if (!isValidTenantContext(ctx)) return forbidden();
			if (!isAdminRole(ctx.role)) {
				return errorResult("forbidden", "Only company admins or owners can add policy documents.");
			}
			let normalizedId: string;
			let normalizedTitle: string;
			let passages;
			try {
				normalizedId = normalizeDocumentId(document_id);
				normalizedTitle = normalizeTitle(title);
				passages = validatePolicyDocument(content);
			} catch (err) {
				return errorResult("invalid_input", err instanceof Error ? err.message : "Invalid policy document.");
			}
			try {
				const vectors = [] as number[][];
				for (const p of passages) {
					vectors.push(await embedText(p.content, config.embeddingEnv));
				}
				const result = await withTenantTransaction(config.routing, ctx, async (tx) => {
					await tx.query(
						`insert into policy_documents (org_id, document_id, title, updated_at)
						 values ($1, $2, $3, now())
						 on conflict (org_id, document_id)
						 do update set title = excluded.title, updated_at = now()`,
						[ctx.orgId, normalizedId, normalizedTitle],
					);
					await tx.query(`delete from policy_passages where org_id = $1 and document_id = $2`, [ctx.orgId, normalizedId]);
					for (let i = 0; i < passages.length; i++) {
						const passage = passages[i];
						const vector = formatVectorForPg(vectors[i]);
						await tx.query(
							`insert into policy_passages (org_id, document_id, line, content, embedding)
							 values ($1, $2, $3, $4, $5::vector)`,
							[ctx.orgId, normalizedId, passage.line, passage.content, vector],
						);
					}
					return { documentId: normalizedId, title: normalizedTitle, passageCount: passages.length };
				});
				const text = `Stored policy document '${result.title}' (${result.documentId}) for your company with ${result.passageCount} passage(s). Previous version replaced atomically.`;
				return { content: [{ type: "text" as const, text }], structuredContent: { ok: true, ...result } };
			} catch (err) {
				logDbError("add_policy_document", err);
				const message = err instanceof Error ? err.message : "Failed to store policy document.";
				return errorResult(message.includes("embedding") || message.includes("dimension") ? "embedding_error" : "db_error", message, { document_id });
			}
		},
	);
	s.registerTool(
		"list_my_companies",
		{
			title: "List my companies",
			description:
				"Use when the user asks which companies they belong to, which company this connection is using, or how to switch companies. Returns the companies the signed-in user is a member of and the active company for this token. This server does not switch companies in place; to work in another company the user must reconnect and choose that company.",
			inputSchema: z.object({}).strict(),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		},
		async () => {
			const ctx = await getTenantContext();
			if (!isValidTenantContext(ctx)) return forbidden();
			if (!config.authApi?.listCompaniesForUser) {
				return errorResult("unavailable", "Company listing is not configured on this server.");
			}
			const companies = await config.authApi.listCompaniesForUser(ctx.userId);
			const active = companies.find((c) => c.id === ctx.orgId) ?? null;
			const text = [
				`Active company for this connection: ${active ? `${active.name} (${active.id})` : ctx.orgId}`,
				"To work in another company, reconnect and choose that company. There is no switch_company tool because a token speaks for one company for its whole life.",
				"",
				companies.length === 0
					? "No company memberships found."
					: formatRowsAsText(companies.map((c) => ({ company_id: c.id, company_name: c.name, role: c.role, active: c.id === ctx.orgId }))),
			].join("\n");
			return {
				content: [{ type: "text" as const, text }],
				structuredContent: { ok: true, activeOrgId: ctx.orgId, companies, reconnectToSwitch: true },
			};
		},
	);

	s.registerTool(
		"get_company_settings",
		{
			title: "Get company settings",
			description:
				"Use when the user asks for the current company's settings (company name, currency, fiscal year start month, sales threshold). Reads tenant-scoped settings from Neon and may use a tenant-scoped KV cache.",
			inputSchema: z.object({}).strict(),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		},
		async () => {
			const ctx = await getTenantContext();
			if (!isValidTenantContext(ctx)) return forbidden();
			const cacheKey = settingsCacheKey(ctx);
			if (config.getCachedSettings) {
				const cached = await config.getCachedSettings(cacheKey);
				if (cached) {
					try {
						const parsed = JSON.parse(cached) as unknown;
						const settings = normalizeSettings(parsed, String((parsed as { companyName?: unknown })?.companyName ?? "Company"));
						return {
							content: [{ type: "text" as const, text: `Company settings (cached): ${JSON.stringify(settings)}` }],
							structuredContent: { ok: true, settings, cache: "hit", tenant: { orgId: ctx.orgId, tier: ctx.tier } },
						};
					} catch {
						// ignore bad cache and fall through to DB
					}
				}
			}
			try {
				const settings = await withTenantTransaction(config.routing, ctx, async (tx) => {
					const existing = await tx.query(
						"select org_id, company_name, currency, fiscal_year_start_month, sales_threshold, updated_at from company_settings where org_id = $1 limit 1",
						[ctx.orgId],
					);
					if (existing.rowCount && existing.rows[0]) {
						const row = existing.rows[0] as Record<string, unknown>;
						return normalizeSettings({
							companyName: row.company_name,
							currency: row.currency,
							fiscalYearStartMonth: row.fiscal_year_start_month,
							salesThreshold: row.sales_threshold,
							updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at ?? ""),
						}, String(row.company_name ?? "Company"));
					}
					const created = defaultSettings("Company");
					await tx.query(
						"insert into company_settings (org_id, company_name, currency, fiscal_year_start_month, sales_threshold, updated_at) values ($1,$2,$3,$4,$5,$6::timestamptz) on conflict (org_id) do nothing",
						[ctx.orgId, created.companyName, created.currency, created.fiscalYearStartMonth, created.salesThreshold, created.updatedAt],
					);
					return created;
				});
				if (config.putCachedSettings) {
					await config.putCachedSettings(cacheKey, JSON.stringify(settings));
				}
				return {
					content: [{ type: "text" as const, text: `Company settings: ${JSON.stringify(settings)}` }],
					structuredContent: { ok: true, settings, cache: "miss", tenant: { orgId: ctx.orgId, tier: ctx.tier } },
				};
			} catch (err) {
				logDbError("get_company_settings", err);
				return errorResult("db_error", "Could not load company settings.");
			}
		},
	);

	s.registerTool(
		"update_company_settings",
		{
			title: "Update company settings",
			description:
				"Admin-only. Use when an admin asks to change company settings (company name, currency, fiscal year start month, sales threshold). Updates the current company's Neon settings row and clears the tenant-scoped KV cache.",
			inputSchema: z
				.object({
					company_name: z.string().trim().min(1).max(120).optional(),
					currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/).optional(),
					fiscal_year_start_month: z.number().int().min(1).max(12).optional(),
					sales_threshold: z.number().int().min(0).max(100000).optional(),
				})
				.strict()
				.refine((v) => Boolean(v.company_name || v.currency || v.fiscal_year_start_month !== undefined || v.sales_threshold !== undefined), {
					message: "Provide at least one setting to update.",
				}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		},
		async (args: { company_name?: string; currency?: string; fiscal_year_start_month?: number; sales_threshold?: number }) => {
			const ctx = await getTenantContext();
			if (!isValidTenantContext(ctx)) return forbidden();
			if (!isAdminRole(ctx.role)) {
				return errorResult("forbidden", "Forbidden: only company admins/owners can update company settings.", { role: ctx.role });
			}
			try {
				const updated = await withTenantTransaction(config.routing, ctx, async (tx) => {
					const existing = await tx.query(
						"select company_name, currency, fiscal_year_start_month, sales_threshold, updated_at from company_settings where org_id = $1 limit 1",
						[ctx.orgId],
					);
					const current =
						existing.rowCount && existing.rows[0]
							? normalizeSettings(
									{
										companyName: (existing.rows[0] as Record<string, unknown>).company_name,
										currency: (existing.rows[0] as Record<string, unknown>).currency,
										fiscalYearStartMonth: (existing.rows[0] as Record<string, unknown>).fiscal_year_start_month,
										salesThreshold: (existing.rows[0] as Record<string, unknown>).sales_threshold,
										updatedAt: (existing.rows[0] as Record<string, unknown>).updated_at,
									},
									String((existing.rows[0] as Record<string, unknown>).company_name ?? "Company"),
								)
							: defaultSettings("Company");
					const next: CompanySettings = {
						companyName: args.company_name?.trim() || current.companyName,
						currency: (args.currency?.trim().toUpperCase() as string | undefined) || current.currency,
						fiscalYearStartMonth: args.fiscal_year_start_month ?? current.fiscalYearStartMonth,
						salesThreshold: args.sales_threshold ?? current.salesThreshold,
						updatedAt: new Date().toISOString(),
					};
					await tx.query(
						`insert into company_settings (org_id, company_name, currency, fiscal_year_start_month, sales_threshold, updated_at)
						 values ($1,$2,$3,$4,$5,$6::timestamptz)
						 on conflict (org_id) do update set company_name=excluded.company_name, currency=excluded.currency, fiscal_year_start_month=excluded.fiscal_year_start_month, sales_threshold=excluded.sales_threshold, updated_at=excluded.updated_at`,
						[ctx.orgId, next.companyName, next.currency, next.fiscalYearStartMonth, next.salesThreshold, next.updatedAt],
					);
					return next;
				});
				if (config.deleteCachedSettings) await config.deleteCachedSettings(settingsCacheKey(ctx));
				return { content: [{ type: "text" as const, text: `Updated company settings: ${JSON.stringify(updated)}` }], structuredContent: { ok: true, settings: updated, cacheInvalidated: true } };
			} catch (err) {
				logDbError("update_company_settings", err);
				return errorResult("db_error", "Could not update company settings.");
			}
		},
	);

	s.registerTool(
		"invite_member",
		{
			title: "Invite member",
			description:
				"Admin-only. Creates a pending organization invitation for an existing Stockroom user by email. The server does not send email. The invitee must sign in and accept on the server's signed-in page; acceptance is allowed only for the signed-in user whose verified email matches the invitation.",
			inputSchema: z
				.object({
					email: z.string().trim().email().max(320),
					role: z.enum(["member", "admin"]).default("member"),
				})
				.strict(),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		},
		async (args: { email: string; role: "member" | "admin" }) => {
			const ctx = await getTenantContext();
			if (!isValidTenantContext(ctx)) return forbidden();
			if (!isAdminRole(ctx.role)) {
				return errorResult("forbidden", "Forbidden: only company admins/owners can invite members.", { role: ctx.role });
			}
			if (!config.authApi?.inviteMember) return errorResult("unavailable", "Invitation API is not configured.");
			try {
				const invitation = await config.authApi.inviteMember({ orgId: ctx.orgId, email: args.email, role: args.role, inviterUserId: ctx.userId });
				return {
					content: [{ type: "text" as const, text: `Pending invitation created for ${invitation.email} as ${invitation.role}. The server does not send email; the invitee must sign in with that verified email and accept the invitation.` }],
					structuredContent: { ok: true, invitation, delivery: "not_sent_server_does_not_email" },
				};
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				if (message === "INVITE_USER_NOT_FOUND") return errorResult("user_not_found", "No existing Stockroom user was found for that email. Ask them to sign up first, then invite them.");
				if (message === "ALREADY_MEMBER") return errorResult("already_member", "That user is already a member of this company.");
				logDbError("invite_member", err);
				return errorResult("db_error", "Could not create invitation.");
			}
		},
	);

	s.registerTool(
		"remove_member",
		{
			title: "Remove member",
			description:
				"Admin-only. Removes a member from the current company by member user ID or email. Membership is rechecked on every request, so a removed member loses access on their next call.",
			inputSchema: z
				.object({
					member_user_id: z.string().trim().min(1).max(128).optional(),
					email: z.string().trim().email().max(320).optional(),
				})
				.strict()
				.refine((v) => Boolean(v.member_user_id || v.email), { message: "Provide member_user_id or email." }),
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
		},
		async (args: { member_user_id?: string; email?: string }) => {
			const ctx = await getTenantContext();
			if (!isValidTenantContext(ctx)) return forbidden();
			if (!isAdminRole(ctx.role)) {
				return errorResult("forbidden", "Forbidden: only company admins/owners can remove members.", { role: ctx.role });
			}
			if (!config.authApi?.removeMember) return errorResult("unavailable", "Member removal API is not configured.");
			if (args.member_user_id && args.member_user_id === ctx.userId) {
				return errorResult("invalid_input", "You cannot remove your own membership with this tool.");
			}
			try {
				const removed = await config.authApi.removeMember({ orgId: ctx.orgId, memberId: args.member_user_id, email: args.email });
				if (removed.removedUserId === ctx.userId) {
					return errorResult("invalid_input", "You cannot remove your own membership with this tool.");
				}
				return {
					content: [{ type: "text" as const, text: `Removed member ${removed.removedEmail ?? removed.removedUserId} from the company. Their next request will be denied because membership is checked on every call.` }],
					structuredContent: { ok: true, removed, tenant: tenantEnvelope(ctx) },
				};
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				if (message === "MEMBER_NOT_FOUND") return errorResult("not_found", "No matching member was found in this company.");
				logDbError("remove_member", err);
				return errorResult("db_error", "Could not remove member.");
			}
		},
	);

	s.registerTool(
		"create_order",
		{
			title: "Create order",
			description:
				"Use when the user asks to create, place, record, or enter a new order (for example 'create an order', 'place an order for a customer'). Opens an interactive Order form widget in the chat for entering customer and line items. Validates the customer and products, then inserts the order and its lines in one transaction; saves nothing if any part fails.",
			inputSchema: z
				.object({
					customer_id: z.string().min(1).max(64).describe("Existing customer_id in the company."),
					order_date: dateSchema.optional().describe("Order date, YYYY-MM-DD; defaults to today."),
					status: z
						.enum(["pending", "paid", "shipped"])
						.default("pending")
						.describe("Initial order status; cancelled orders are not created."),
					items: z
						.array(
							z
								.object({
									product_id: z.string().min(1).max(64),
									quantity: z.number().int().min(1).max(10_000),
								})
								.strict(),
						)
						.min(1)
						.max(50)
						.describe("One to fifty distinct product lines."),
				})
				.strict(),
			_meta: {
				ui: { resourceUri: WIDGETS.orderForm.uri },
				"ui/resourceUri": WIDGETS.orderForm.uri,
			},
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: false,
				openWorldHint: false,
			},
		},
		async (args: {
			customer_id: string;
			order_date?: string;
			status: "pending" | "paid" | "shipped";
			items: Array<{ product_id: string; quantity: number }>;
		}) => {
			const ctx = await getTenantContext();
			if (!isValidTenantContext(ctx)) return forbidden(); const identity = { orgId: ctx.orgId, userId: ctx.userId, role: ctx.role } as Identity;
			if (!validIdentity(identity)) return forbidden();

			const productIds = args.items.map((item) => item.product_id);
			if (new Set(productIds).size !== productIds.length) {
				return errorResult(
					"duplicate_product",
					"Each product may appear only once per order. Combine duplicate lines into one quantity.",
				);
			}

			const orderDate = args.order_date ?? todayUtc();
			const orderId = `ORD-${orderDate.replace(/-/g, "")}-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;

			try {
				const created = await withTenantTransaction(config.routing, ctx, async (tx) => {
					const customer = await tx.query<{ customer_id: string }>(CREATE_ORDER_CUSTOMER_SQL, [
						identity.orgId,
						args.customer_id,
					]);
					if (customer.rowCount === 0) {
						throw new Error("unknown_customer");
					}

					const products = await tx.query<{ product_id: string; catalog_price: string }>(
						CREATE_ORDER_PRODUCTS_SQL,
						[identity.orgId, productIds],
					);
					const known = new Set(products.rows.map((row) => row.product_id));
					if (products.rows.length !== productIds.length || productIds.some((id) => !known.has(id))) {
						throw new Error("unknown_product");
					}

					await tx.query(CREATE_ORDER_INSERT_SQL, [
						identity.orgId,
						orderId,
						args.customer_id,
						orderDate,
						args.status,
					]);

					const inserted = await tx.query(CREATE_ORDER_ITEMS_SQL, [
						identity.orgId,
						orderId,
						productIds,
						args.items.map((item) => item.quantity),
					]);
					if (inserted.rowCount !== args.items.length) {
						throw new Error("line_insert_mismatch");
					}

					const lines = await tx.query(CREATE_ORDER_READ_SQL, [identity.orgId, orderId]);
					const total = await tx.query<{ total: string }>(CREATE_ORDER_TOTAL_SQL, [identity.orgId, orderId]);
					return {
						order_id: orderId,
						customer_id: args.customer_id,
						order_date: orderDate,
						status: args.status,
						items: lines.rows,
						total: total.rows[0]?.total ?? "0.00",
					};
				});

				const text = [
					`Created order ${created.order_id} for ${created.customer_id} on ${created.order_date} (${created.status}).`,
					`Lines: ${created.items.length}; total: ${created.total}.`,
					formatRowsAsText(created.items),
				].join("\n");

				return {
					content: [{ type: "text" as const, text }],
					structuredContent: { ok: true, order: created },
				};
			} catch (err) {
				const message = err instanceof Error ? err.message : "";
				if (message === "unknown_customer") {
					return errorResult(
						"unknown_customer",
						"Unknown customer_id for this company. Check the customer_id, then try again.",
					);
				}
				if (message === "unknown_product") {
					return errorResult(
						"unknown_product",
						"Unknown product_id for this company. Check the product_id values, then try again.",
					);
				}
				if (message === "line_insert_mismatch") {
					return errorResult(
						"line_insert_failed",
						"The order lines could not all be saved, so the whole order was rolled back. Try again.",
					);
				}
				logDbError("create_order", err);
				const code =
					typeof err === "object" && err !== null && "code" in err ? String((err as { code: unknown }).code) : "";
				if (code === "23505") {
					return errorResult("conflict", "That order already exists. Try creating it again.");
				}
				if (code === "23503" || code === "23514") {
					return errorResult(
						"invalid_order",
						"The order references a customer or product that is not valid for this company, or a line is invalid. Nothing was saved.",
					);
				}
				return errorResult("db_error", "The order could not be created. No changes were saved.");
			}
		},
	);

	return server;
}
