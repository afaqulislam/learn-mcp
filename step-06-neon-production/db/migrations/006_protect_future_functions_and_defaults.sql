-- 006_protect_future_functions_and_defaults.sql
--
-- Why this exists. Migration 005 revokes EXECUTE on functions that already
-- exist, and it also tried the schema-scoped form
--   alter default privileges in schema public revoke execute on functions ...
-- On Neon that schema-scoped form can silently miss functions the owner creates
-- later, because the migration owner does not own the schema's default entry.
-- A new SECURITY DEFINER function would then still be executable by PUBLIC (and
-- therefore by app_connector), which reopens the exact escalation path 005 is
-- meant to close.
--
-- The schema-less form below applies to every function the owner creates in any
-- schema, so the connector can never call a newly added owner-rights function.
-- Revoking EXECUTE on existing functions again keeps this migration safe to run
-- on a branch where 005 already ran.

revoke execute on all functions in schema public from public;
revoke execute on all functions in schema public from app_connector;
revoke execute on all functions in schema staging from public;
revoke execute on all functions in schema staging from app_connector;

alter default privileges revoke execute on functions from public;
alter default privileges revoke execute on functions from app_connector;
