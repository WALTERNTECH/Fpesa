-- Applied to the live project on 2026-12-19 as migration fpesa_estate_gateway_balance.
-- The paybill's own account balances (Working, Utility, ...) as Safaricom last reported them.
alter table public.estate_gateway add column if not exists balance jsonb;
