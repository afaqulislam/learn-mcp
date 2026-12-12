import * as z from "zod/v4";

export const BUSINESS_QUESTIONS = [
	"monthly_revenue",
	"top_products",
	"best_customers",
	"category_revenue",
	"city_sales",
	"order_status_summary",
	"average_order_value",
	"repeat_customers",
	"price_change_impact",
	"quarterly_revenue",
] as const;

export type BusinessQuestion = (typeof BUSINESS_QUESTIONS)[number];

export const businessQuestionSchema = z.enum(BUSINESS_QUESTIONS);

export interface QuestionDefinition {
	name: BusinessQuestion;
	title: string;
	description: string;
	/** Fixed, reviewed, parameterized SQL query against normalized 3NF tables. $1 is always org_id. */
	normalizedSql: string;
	/** Fixed SQL query against staging.flat_sales for design comparison. $1 is always org_id. */
	flatSql: string;
	anomalyNote: string;
}

export const QUESTION_DEFINITIONS: Record<BusinessQuestion, QuestionDefinition> = {
	monthly_revenue: {
		name: "monthly_revenue",
		title: "Monthly Revenue",
		description: "Non-cancelled order count and revenue grouped by calendar month.",
		normalizedSql: `
			select
				to_char(date_trunc('month', o.order_date), 'YYYY-MM') as month,
				count(distinct o.order_id)::int as order_count,
				round(sum(oi.quantity * oi.unit_price), 2)::numeric(12,2)::text as revenue
			from orders o
			join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
			where o.org_id = $1 and o.status <> 'cancelled'
			group by 1
			order by 1 asc
		`,
		flatSql: `
			select
				to_char(date_trunc('month', f.order_date), 'YYYY-MM') as month,
				count(distinct f.order_id)::int as order_count,
				round(sum(
					case
						when f.quantities ~ '^[0-9]+$' and f.unit_prices ~ '^[0-9]+(\\.[0-9]+)?$'
						then f.quantities::numeric * f.unit_prices::numeric
						else 0
					end
				), 2)::numeric(12,2)::text as revenue
			from staging.flat_sales f
			where f.org_id = $1 and f.order_status <> 'cancelled'
			group by 1
			order by 1 asc
		`,
		anomalyNote: "Flat table rows with comma-separated products cannot be summed numerically without splitting first, so monthly revenue silently drops multi-product orders.",
	},
	top_products: {
		name: "top_products",
		title: "Top Products",
		description: "Top products ranked by non-cancelled sales revenue and units sold.",
		normalizedSql: `
			select
				p.product_id,
				p.name as product_name,
				c.name as category_name,
				sum(oi.quantity)::int as units_sold,
				round(sum(oi.quantity * oi.unit_price), 2)::numeric(12,2)::text as revenue
			from order_items oi
			join orders o on o.org_id = oi.org_id and o.order_id = oi.order_id
			join products p on p.org_id = oi.org_id and p.product_id = oi.product_id
			join categories c on c.org_id = p.org_id and c.category_id = p.category_id
			where oi.org_id = $1 and o.status <> 'cancelled'
			group by p.product_id, p.name, c.name
			order by sum(oi.quantity * oi.unit_price) desc, p.product_id asc
			limit 10
		`,
		flatSql: `
			select
				f.product_ids as product_id,
				f.product_names as product_name,
				f.category_names as category_name,
				sum(case when f.quantities ~ '^[0-9]+$' then f.quantities::int else 0 end)::int as units_sold,
				round(sum(
					case
						when f.quantities ~ '^[0-9]+$' and f.unit_prices ~ '^[0-9]+(\\.[0-9]+)?$'
						then f.quantities::numeric * f.unit_prices::numeric
						else 0
					end
				), 2)::numeric(12,2)::text as revenue
			from staging.flat_sales f
			where f.org_id = $1 and f.order_status <> 'cancelled'
			group by f.product_ids, f.product_names, f.category_names
			order by 5 desc, 1 asc
			limit 10
		`,
		anomalyNote: "In the flat table, multi-product cells like 'PROD-001,PROD-003' appear as fake standalone products with zero revenue.",
	},
	best_customers: {
		name: "best_customers",
		title: "Best Customers",
		description: "Customers ranked by total non-cancelled spend and order count.",
		normalizedSql: `
			select
				cu.customer_id,
				cu.full_name,
				cu.city,
				count(distinct o.order_id)::int as order_count,
				round(sum(oi.quantity * oi.unit_price), 2)::numeric(12,2)::text as total_spend
			from customers cu
			join orders o on o.org_id = cu.org_id and o.customer_id = cu.customer_id
			join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
			where cu.org_id = $1 and o.status <> 'cancelled'
			group by cu.customer_id, cu.full_name, cu.city
			order by sum(oi.quantity * oi.unit_price) desc, cu.customer_id asc
			limit 10
		`,
		flatSql: `
			select
				f.customer_id,
				f.customer_name as full_name,
				f.customer_city as city,
				count(distinct f.order_id)::int as order_count,
				round(sum(
					case
						when f.quantities ~ '^[0-9]+$' and f.unit_prices ~ '^[0-9]+(\\.[0-9]+)?$'
						then f.quantities::numeric * f.unit_prices::numeric
						else 0
					end
				), 2)::numeric(12,2)::text as total_spend
			from staging.flat_sales f
			where f.org_id = $1 and f.order_status <> 'cancelled'
			group by f.customer_id, f.customer_name, f.customer_city
			order by 5 desc, 1 asc
			limit 10
		`,
		anomalyNote: "Because customer_city is repeated on every row, Alice Chen splits into two separate rows (Lahore and Karachi) in the flat design.",
	},
	category_revenue: {
		name: "category_revenue",
		title: "Category Revenue",
		description: "Units sold and revenue grouped by product category.",
		normalizedSql: `
			select
				c.category_id,
				c.name as category_name,
				sum(oi.quantity)::int as units_sold,
				round(sum(oi.quantity * oi.unit_price), 2)::numeric(12,2)::text as revenue
			from categories c
			join products p on p.org_id = c.org_id and p.category_id = c.category_id
			join order_items oi on oi.org_id = p.org_id and oi.product_id = p.product_id
			join orders o on o.org_id = oi.org_id and o.order_id = oi.order_id
			where c.org_id = $1 and o.status <> 'cancelled'
			group by c.category_id, c.name
			order by sum(oi.quantity * oi.unit_price) desc, c.category_id asc
		`,
		flatSql: `
			select
				f.category_ids as category_id,
				f.category_names as category_name,
				sum(case when f.quantities ~ '^[0-9]+$' then f.quantities::int else 0 end)::int as units_sold,
				round(sum(
					case
						when f.quantities ~ '^[0-9]+$' and f.unit_prices ~ '^[0-9]+(\\.[0-9]+)?$'
						then f.quantities::numeric * f.unit_prices::numeric
						else 0
					end
				), 2)::numeric(12,2)::text as revenue
			from staging.flat_sales f
			where f.org_id = $1 and f.order_status <> 'cancelled'
			group by f.category_ids, f.category_names
			order by 4 desc, 1 asc
		`,
		anomalyNote: "Combined cells like 'Consumables,Packaging' create bogus category groups in the flat table.",
	},
	city_sales: {
		name: "city_sales",
		title: "City Sales",
		description: "Non-cancelled order count and revenue grouped by customer city.",
		normalizedSql: `
			select
				cu.city,
				count(distinct o.order_id)::int as order_count,
				round(sum(oi.quantity * oi.unit_price), 2)::numeric(12,2)::text as revenue
			from customers cu
			join orders o on o.org_id = cu.org_id and o.customer_id = cu.customer_id
			join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
			where cu.org_id = $1 and o.status <> 'cancelled'
			group by cu.city
			order by sum(oi.quantity * oi.unit_price) desc, cu.city asc
		`,
		flatSql: `
			select
				f.customer_city as city,
				count(distinct f.order_id)::int as order_count,
				round(sum(
					case
						when f.quantities ~ '^[0-9]+$' and f.unit_prices ~ '^[0-9]+(\\.[0-9]+)?$'
						then f.quantities::numeric * f.unit_prices::numeric
						else 0
					end
				), 2)::numeric(12,2)::text as revenue
			from staging.flat_sales f
			where f.org_id = $1 and f.order_status <> 'cancelled'
			group by f.customer_city
			order by 3 desc, 1 asc
		`,
		anomalyNote: "Update anomaly: updating Alice Chen's city on later rows only causes her earlier orders to stay attributed to Lahore instead of Karachi.",
	},
	order_status_summary: {
		name: "order_status_summary",
		title: "Order Status Summary",
		description: "Order count and gross value grouped by order status (pending, paid, shipped, cancelled).",
		normalizedSql: `
			select
				o.status,
				count(distinct o.order_id)::int as order_count,
				round(sum(oi.quantity * oi.unit_price), 2)::numeric(12,2)::text as gross_value
			from orders o
			join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
			where o.org_id = $1
			group by o.status
			order by o.status asc
		`,
		flatSql: `
			select
				f.order_status as status,
				count(distinct f.order_id)::int as order_count,
				round(sum(
					case
						when f.quantities ~ '^[0-9]+$' and f.unit_prices ~ '^[0-9]+(\\.[0-9]+)?$'
						then f.quantities::numeric * f.unit_prices::numeric
						else 0
					end
				), 2)::numeric(12,2)::text as gross_value
			from staging.flat_sales f
			where f.org_id = $1
			group by f.order_status
			order by f.order_status asc
		`,
		anomalyNote: "Multi-product rows undercount gross value for paid and shipped statuses in the flat table.",
	},
	average_order_value: {
		name: "average_order_value",
		title: "Average Order Value",
		description: "Average, minimum, and maximum order totals for non-cancelled orders.",
		normalizedSql: `
			with order_totals as (
				select
					o.order_id,
					sum(oi.quantity * oi.unit_price) as total
				from orders o
				join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
				where o.org_id = $1 and o.status <> 'cancelled'
				group by o.order_id
			)
			select
				count(*)::int as order_count,
				round(avg(total), 2)::numeric(12,2)::text as avg_order_value,
				round(min(total), 2)::numeric(12,2)::text as min_order_value,
				round(max(total), 2)::numeric(12,2)::text as max_order_value
			from order_totals
		`,
		flatSql: `
			with order_totals as (
				select
					f.order_id,
					sum(
						case
							when f.quantities ~ '^[0-9]+$' and f.unit_prices ~ '^[0-9]+(\\.[0-9]+)?$'
							then f.quantities::numeric * f.unit_prices::numeric
							else 0
						end
					) as total
				from staging.flat_sales f
				where f.org_id = $1 and f.order_status <> 'cancelled'
				group by f.order_id
			)
			select
				count(*)::int as order_count,
				round(avg(total), 2)::numeric(12,2)::text as avg_order_value,
				round(min(total), 2)::numeric(12,2)::text as min_order_value,
				round(max(total), 2)::numeric(12,2)::text as max_order_value
			from order_totals
		`,
		anomalyNote: "Flat table rows with multiple products contribute 0 to their order total, pulling average and minimum order values down.",
	},
	repeat_customers: {
		name: "repeat_customers",
		title: "Repeat Customers",
		description: "Customers with more than one non-cancelled order.",
		normalizedSql: `
			select
				cu.customer_id,
				cu.full_name,
				cu.city,
				count(distinct o.order_id)::int as order_count,
				round(sum(oi.quantity * oi.unit_price), 2)::numeric(12,2)::text as total_spend
			from customers cu
			join orders o on o.org_id = cu.org_id and o.customer_id = cu.customer_id
			join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
			where cu.org_id = $1 and o.status <> 'cancelled'
			group by cu.customer_id, cu.full_name, cu.city
			having count(distinct o.order_id) > 1
			order by count(distinct o.order_id) desc, cu.customer_id asc
		`,
		flatSql: `
			select
				f.customer_id,
				f.customer_name as full_name,
				f.customer_city as city,
				count(distinct f.order_id)::int as order_count,
				round(sum(
					case
						when f.quantities ~ '^[0-9]+$' and f.unit_prices ~ '^[0-9]+(\\.[0-9]+)?$'
						then f.quantities::numeric * f.unit_prices::numeric
						else 0
					end
				), 2)::numeric(12,2)::text as total_spend
			from staging.flat_sales f
			where f.org_id = $1 and f.order_status <> 'cancelled'
			group by f.customer_id, f.customer_name, f.customer_city
			having count(distinct f.order_id) > 1
			order by count(distinct f.order_id) desc, f.customer_id asc
		`,
		anomalyNote: "In the flat table, grouping by repeated customer attributes splits repeat customers whenever a single attribute such as city changes.",
	},
	price_change_impact: {
		name: "price_change_impact",
		title: "Price Change Impact",
		description: "Order lines where the historical sale unit_price differs from the product's current catalog_price.",
		normalizedSql: `
			select
				oi.order_id,
				o.order_date::text as order_date,
				p.product_id,
				p.name as product_name,
				oi.quantity,
				oi.unit_price::numeric(12,2)::text as historical_unit_price,
				p.catalog_price::numeric(12,2)::text as current_catalog_price,
				round((p.catalog_price - oi.unit_price) * oi.quantity, 2)::numeric(12,2)::text as diff_if_repriced
			from order_items oi
			join orders o on o.org_id = oi.org_id and o.order_id = oi.order_id
			join products p on p.org_id = oi.org_id and p.product_id = oi.product_id
			where oi.org_id = $1 and oi.unit_price <> p.catalog_price
			order by o.order_date asc, oi.order_id asc, p.product_id asc
		`,
		flatSql: `
			select
				f.order_id,
				f.order_date::text as order_date,
				f.product_ids as product_id,
				f.product_names as product_name,
				f.quantities as quantity,
				f.unit_prices as historical_unit_price,
				f.catalog_prices as current_catalog_price
			from staging.flat_sales f
			where f.org_id = $1 and f.unit_prices <> f.catalog_prices
			order by f.order_date asc, f.order_id asc
		`,
		anomalyNote: "In the flat table, catalog_price is overwritten per row instead of living in one products row, so it cannot tell you which historical lines differ from today's catalog price.",
	},
	quarterly_revenue: {
		name: "quarterly_revenue",
		title: "Quarterly Revenue",
		description: "Non-cancelled order count and revenue grouped by calendar quarter.",
		normalizedSql: `
			select
				to_char(o.order_date, 'YYYY') || '-Q' || extract(quarter from o.order_date)::int as quarter,
				count(distinct o.order_id)::int as order_count,
				round(sum(oi.quantity * oi.unit_price), 2)::numeric(12,2)::text as revenue
			from orders o
			join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
			where o.org_id = $1 and o.status <> 'cancelled'
			group by 1
			order by 1 asc
		`,
		flatSql: `
			select
				to_char(f.order_date, 'YYYY') || '-Q' || extract(quarter from f.order_date)::int as quarter,
				count(distinct f.order_id)::int as order_count,
				round(sum(
					case
						when f.quantities ~ '^[0-9]+$' and f.unit_prices ~ '^[0-9]+(\\.[0-9]+)?$'
						then f.quantities::numeric * f.unit_prices::numeric
						else 0
					end
				), 2)::numeric(12,2)::text as revenue
			from staging.flat_sales f
			where f.org_id = $1 and f.order_status <> 'cancelled'
			group by 1
			order by 1 asc
		`,
		anomalyNote: "Multi-product rows in Q1, Q2, and Q3 are dropped from the flat sum, causing quarterly revenue totals to disagree with the normalized 3NF tables.",
	},
};

export const DESCRIBE_SCHEMA_SUMMARY = {
	tables: [
		{
			name: "customers",
			purpose: "One row per customer inside a company (3NF).",
			primaryKey: ["org_id", "customer_id"],
			uniqueConstraints: [["org_id", "email"]],
			foreignKeys: [],
			columns: [
				{ name: "org_id", type: "text", nullable: false },
				{ name: "customer_id", type: "text", nullable: false },
				{ name: "full_name", type: "text", nullable: false },
				{ name: "email", type: "text", nullable: false },
				{ name: "city", type: "text", nullable: false },
				{ name: "created_at", type: "timestamptz", nullable: false },
			],
		},
		{
			name: "categories",
			purpose: "One row per product category inside a company (3NF).",
			primaryKey: ["org_id", "category_id"],
			uniqueConstraints: [["org_id", "name"]],
			foreignKeys: [],
			columns: [
				{ name: "org_id", type: "text", nullable: false },
				{ name: "category_id", type: "text", nullable: false },
				{ name: "name", type: "text", nullable: false },
				{ name: "created_at", type: "timestamptz", nullable: false },
			],
		},
		{
			name: "products",
			purpose: "One row per product in a company catalog with its current catalog_price (3NF).",
			primaryKey: ["org_id", "product_id"],
			uniqueConstraints: [["org_id", "sku"]],
			foreignKeys: [{ columns: ["org_id", "category_id"], references: "categories(org_id, category_id)", onDelete: "RESTRICT" }],
			columns: [
				{ name: "org_id", type: "text", nullable: false },
				{ name: "product_id", type: "text", nullable: false },
				{ name: "category_id", type: "text", nullable: false },
				{ name: "name", type: "text", nullable: false },
				{ name: "sku", type: "text", nullable: false },
				{ name: "catalog_price", type: "numeric(12,2)", nullable: false },
				{ name: "created_at", type: "timestamptz", nullable: false },
			],
		},
		{
			name: "orders",
			purpose: "One row per customer order header (3NF).",
			primaryKey: ["org_id", "order_id"],
			uniqueConstraints: [],
			foreignKeys: [{ columns: ["org_id", "customer_id"], references: "customers(org_id, customer_id)", onDelete: "RESTRICT" }],
			columns: [
				{ name: "org_id", type: "text", nullable: false },
				{ name: "order_id", type: "text", nullable: false },
				{ name: "customer_id", type: "text", nullable: false },
				{ name: "order_date", type: "date", nullable: false },
				{ name: "status", type: "text", nullable: false, check: "status in ('pending','paid','shipped','cancelled')" },
				{ name: "created_at", type: "timestamptz", nullable: false },
			],
		},
		{
			name: "order_items",
			purpose: "Order line items; keeps unit_price intentionally as the historical sale price.",
			primaryKey: ["org_id", "order_id", "product_id"],
			uniqueConstraints: [],
			foreignKeys: [
				{ columns: ["org_id", "order_id"], references: "orders(org_id, order_id)", onDelete: "CASCADE" },
				{ columns: ["org_id", "product_id"], references: "products(org_id, product_id)", onDelete: "RESTRICT" },
			],
			columns: [
				{ name: "org_id", type: "text", nullable: false },
				{ name: "order_id", type: "text", nullable: false },
				{ name: "product_id", type: "text", nullable: false },
				{ name: "quantity", type: "integer", nullable: false, check: "quantity > 0" },
				{ name: "unit_price", type: "numeric(12,2)", nullable: false, note: "Intentional copy of price at time of sale" },
				{ name: "created_at", type: "timestamptz", nullable: false },
			],
		},
	],
	relationships: [
		"customers (1) -> (many) orders via (org_id, customer_id)",
		"categories (1) -> (many) products via (org_id, category_id)",
		"orders (1) -> (many) order_items via (org_id, order_id)",
		"products (1) -> (many) order_items via (org_id, product_id)",
	],
	stagingTable: "staging.flat_sales (messy spreadsheet used by compare_designs to demonstrate 1NF/2NF/3NF anomalies)",
};

export const FLAT_ANOMALY_DIAGNOSTICS_SQL = {
	multiProductRows: `
		select count(*)::int as multi_product_rows
		from staging.flat_sales
		where org_id = $1 and position(',' in product_ids) > 0
	`,
	inconsistentCities: `
		select
			customer_id,
			customer_name,
			array_agg(distinct customer_city order by customer_city) as cities
		from staging.flat_sales
		where org_id = $1
		group by customer_id, customer_name
		having count(distinct customer_city) > 1
		order by customer_id
	`,
	inconsistentCatalogPrices: `
		select
			product_ids as product_id,
			product_names as product_name,
			array_agg(distinct catalog_prices order by catalog_prices) as catalog_prices
		from staging.flat_sales
		where org_id = $1 and position(',' in product_ids) = 0
		group by product_ids, product_names
		having count(distinct catalog_prices) > 1
		order by product_ids
	`,
};
