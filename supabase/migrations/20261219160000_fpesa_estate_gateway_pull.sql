-- Applied to the live project on 2026-12-19 as migration fpesa_estate_gateway_pull.
-- Safaricom's Pull Transactions API, as a backup for paybill notices that never arrive.
alter table public.estate_gateway add column if not exists pull jsonb;
