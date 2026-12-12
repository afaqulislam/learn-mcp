import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { queryRows, withPgClient } from "./db.ts";
import {
	BUSINESS_QUESTIONS,
	DESCRIBE_SCHEMA_SUMMARY,
	FLAT_ANOMALY_DIAGNOSTICS_SQL,
	QUESTION_DEFINITIONS,
	businessQuestionSchema,
	type BusinessQuestion,
} from "./sales-queries.ts";

export const SERVER_NAME = "learn-mcp-step-05";
export const SERVER_VERSION = "0.0.1";

export type Identity = { orgId: string; userId: string; role: "admin" | "member" | "owner" | "none" };

export interface SalesServerConfig {
	databaseUrl: string;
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
	return lines.join("\n");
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
			inputSchema: z.object({}),
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async () => {
			const identity = await getIdentity();
			if (!identity.orgId || identity.orgId === "unknown" || identity.role === "none") {
				return {
					content: [{ type: "text" as const, text: "Forbidden: valid company membership is required." }],
					isError: true,
					structuredContent: { ok: false, error: "forbidden" },
				};
			}

			return {
				content: [{ type: "text" as const, text: formatSchemaText() }],
				structuredContent: {
					ok: true,
					schema: DESCRIBE_SCHEMA_SUMMARY,
					availableQuestions: BUSINESS_QUESTIONS,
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
			inputSchema: z.object({
				question: businessQuestionSchema.describe(
					"Named business question to run against the signed-in user's company sales data.",
				),
			}),
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async ({ question }: { question: BusinessQuestion }) => {
			const identity = await getIdentity();
			if (!identity.orgId || identity.orgId === "unknown" || identity.role === "none") {
				return {
					content: [{ type: "text" as const, text: "Forbidden: valid company membership is required." }],
					isError: true,
					structuredContent: { ok: false, error: "forbidden" },
				};
			}

			const def = QUESTION_DEFINITIONS[question];
			try {
				const result = await withPgClient(config.databaseUrl, async (client) => {
					const res = await queryRows(client, def.normalizedSql, [identity.orgId]);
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
				const message = err instanceof Error ? err.message : String(err);
				console.error("answer_business_question error:", message);
				return {
					content: [{ type: "text" as const, text: "Database query failed while answering the business question." }],
					isError: true,
					structuredContent: { ok: false, error: "db_error", question },
				};
			}
		},
	);

	s.registerTool(
		"compare_designs",
		{
			title: "Compare flat spreadsheet vs normalized 3NF schema",
			description:
				"Use when the user asks why normalization matters, why a flat spreadsheet caused inconsistent values (such as a customer having two different cities or missing revenue), or wants to compare staging.flat_sales against the normalized 3NF tables for a named business question.",
			inputSchema: z.object({
				question: businessQuestionSchema.describe(
					"Named business question to run against both staging.flat_sales and the normalized 3NF tables.",
				),
			}),
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async ({ question }: { question: BusinessQuestion }) => {
			const identity = await getIdentity();
			if (!identity.orgId || identity.orgId === "unknown" || identity.role === "none") {
				return {
					content: [{ type: "text" as const, text: "Forbidden: valid company membership is required." }],
					isError: true,
					structuredContent: { ok: false, error: "forbidden" },
				};
			}

			const def = QUESTION_DEFINITIONS[question];
			try {
				const comparison = await withPgClient(config.databaseUrl, async (client) => {
					// Run sequentially on a single pg.Client to avoid pg@9 concurrent query deprecation.
					const flatRes = await queryRows(client, def.flatSql, [identity.orgId]);
					const normRes = await queryRows(client, def.normalizedSql, [identity.orgId]);
					const multiRes = await queryRows<{ multi_product_rows: number }>(
						client,
						FLAT_ANOMALY_DIAGNOSTICS_SQL.multiProductRows,
						[identity.orgId],
					);
					const cityRes = await queryRows(client, FLAT_ANOMALY_DIAGNOSTICS_SQL.inconsistentCities, [identity.orgId]);
					const priceRes = await queryRows(client, FLAT_ANOMALY_DIAGNOSTICS_SQL.inconsistentCatalogPrices, [identity.orgId]);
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
				const message = err instanceof Error ? err.message : String(err);
				console.error("compare_designs error:", message);
				return {
					content: [{ type: "text" as const, text: "Database query failed while comparing schema designs." }],
					isError: true,
					structuredContent: { ok: false, error: "db_error", question },
				};
			}
		},
	);

	return server;
}
