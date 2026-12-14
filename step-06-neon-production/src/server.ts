import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { forTenant } from "./db.ts";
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
	LIST_ORDERS_SQL,
	QUESTION_DEFINITIONS,
	SUMMARY_CUSTOMER_SQL,
	SUMMARY_MONTH_SQL,
	SUMMARY_PRODUCT_SQL,
	SUMMARY_TOTALS_SQL,
	businessQuestionSchema,
	type BusinessQuestion,
} from "./sales-queries.ts";

export const SERVER_NAME = "learn-mcp-step-06";
export const SERVER_VERSION = "0.0.1";

export type Identity = { orgId: string; userId: string; role: "admin" | "member" | "owner" | "none" };

export interface SalesServerConfig {
	connectionString: string;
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

export function createServer(config: SalesServerConfig, getIdentity: () => Promise<Identity>): McpServer {
	const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
	// Cast needed to avoid SDK generic friction when registering Zod v4 schemas.
	const s: any = server;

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
			const identity = await getIdentity();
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
			const identity = await getIdentity();
			if (!validIdentity(identity)) return forbidden();

			const def = QUESTION_DEFINITIONS[question];
			try {
				const result = await forTenant(config.connectionString, identity, async (tx) => {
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
			const identity = await getIdentity();
			if (!validIdentity(identity)) return forbidden();

			const def = QUESTION_DEFINITIONS[question];
			try {
				const comparison = await forTenant(config.connectionString, identity, async (tx) => {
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
				"Use when the user asks to browse, search or page through orders for their company, optionally filtered by date range, status, customer or product. Returns a small page of order headers with totals and a nextCursor for the next page. Never returns an entire table.",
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
			const identity = await getIdentity();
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
				const rows = await forTenant(config.connectionString, identity, async (tx) => {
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
		"get_sales_summary",
		{
			title: "Get sales summary",
			description:
				"Use when the user asks for sales totals by month, product or customer. Returns a bounded, ranked summary for the signed-in user's company, with optional date filters, plus the overall order count and revenue.",
			inputSchema: z
				.object({
					groupBy: z.enum(["month", "product", "customer"]).describe("How to group the totals."),
					from: dateSchema.optional().describe("Earliest order_date to include, YYYY-MM-DD."),
					to: dateSchema.optional().describe("Latest order_date to include, YYYY-MM-DD."),
					limit: z.number().int().min(1).max(50).default(12).describe("Maximum summary rows, 1 to 50."),
				})
				.strict(),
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
			const identity = await getIdentity();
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
				const result = await forTenant(config.connectionString, identity, async (tx) => {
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
		"create_order",
		{
			title: "Create order",
			description:
				"Use when the user asks to record a new order for their company. Validates the customer and products, then inserts the order header and its lines in one transaction, copying each product's current catalog price into the historical unit_price. Returns a recoverable error and saves nothing if any part fails.",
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
			const identity = await getIdentity();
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
				const created = await forTenant(config.connectionString, identity, async (tx) => {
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
