-- 008_semantic_search_pgvector.sql
-- Step 08: semantic search with pgvector inside the same tenant-scoped Neon database.
-- Adds product descriptions/embeddings and tenant-owned policy documents/passages.
-- Every new tenant table has forced RLS with USING + WITH CHECK on app.tenant_id.

create extension if not exists vector;

alter table products
	add column if not exists description text,
	add column if not exists description_embedding vector(1024);

-- One plain sentence per seeded sample product (demo-org data copied by seed scripts).
-- Seeding may happen after this migration, so scripts/seed.ts copies the same
-- descriptions into each tenant instead of relying on this one-time update.
update products
set description = case product_id
	when 'PROD-001' then 'A thermal label printer for printing shipping and product labels.'
	when 'PROD-002' then 'A roll of 1,000 shipping labels for packages and inventory.'
	when 'PROD-003' then 'A USB barcode scanner for scanning product codes at checkout or in the warehouse.'
	when 'PROD-004' then 'A roll of clear packing tape for sealing cartons and parcels.'
	when 'PROD-005' then 'A medium shipping carton for storing and moving packed goods.'
	when 'PROD-006' then 'A monthly subscription for inventory tracking and reporting software.'
	when 'PROD-007' then 'A handheld terminal for scanning stock and recording inventory movements.'
	when 'PROD-008' then 'A roll of bubble wrap for protecting goods during shipment.'
	else description
end
where description is null
	and product_id in ('PROD-001', 'PROD-002', 'PROD-003', 'PROD-004', 'PROD-005', 'PROD-006', 'PROD-007', 'PROD-008');

create table if not exists policy_documents (
	org_id text not null references tenants(org_id) on delete cascade,
	document_id text not null,
	title text not null,
	created_at timestamptz not null default now(),
	updated_at timestamptz not null default now(),
	primary key (org_id, document_id)
);

create table if not exists policy_passages (
	org_id text not null,
	document_id text not null,
	line integer not null check (line > 0),
	content text not null check (char_length(content) > 0),
	embedding vector(1024) not null,
	primary key (org_id, document_id, line),
	foreign key (org_id, document_id)
		references policy_documents(org_id, document_id)
		on delete cascade
);

create index if not exists policy_passages_org_document_idx
	on policy_passages (org_id, document_id, line);

-- Optional ANN index. At small bootcamp sizes Postgres may prefer a sequential scan;
-- EXPLAIN is recorded in NOTES/TENANCY. The index exists for larger datasets.
create index if not exists policy_passages_embedding_hnsw_idx
	on policy_passages using hnsw (embedding vector_cosine_ops);

-- Product semantic search scans description embeddings; keep an index available.
create index if not exists products_description_embedding_hnsw_idx
	on products using hnsw (description_embedding vector_cosine_ops)
	where description_embedding is not null;

alter table policy_documents enable row level security;
alter table policy_documents force row level security;
drop policy if exists tenant_isolation on policy_documents;
create policy tenant_isolation on policy_documents
	for all
	using (org_id = current_setting('app.tenant_id', true))
	with check (org_id = current_setting('app.tenant_id', true));

alter table policy_passages enable row level security;
alter table policy_passages force row level security;
drop policy if exists tenant_isolation on policy_passages;
create policy tenant_isolation on policy_passages
	for all
	using (org_id = current_setting('app.tenant_id', true))
	with check (org_id = current_setting('app.tenant_id', true));

-- products already has forced RLS from step 06; new columns inherit table policy.

grant select, insert, update, delete on policy_documents, policy_passages to app_connector;
revoke truncate on policy_documents, policy_passages from app_connector;
revoke all on policy_documents, policy_passages from public;
revoke truncate on policy_documents, policy_passages from public;

-- The connector's default search_path may not include public (it has USAGE only).
-- Pin it on the role so every Worker query resolves the tenant tables unqualified.
alter role app_connector set search_path = public;

-- Installing pgvector creates functions after step 06's blanket revoke, so repeat
-- it here: the connector must never gain a new EXECUTE path through them.
revoke execute on all functions in schema public from public;
revoke execute on all functions in schema public from app_connector;
alter default privileges in schema public revoke execute on functions from public, app_connector;
