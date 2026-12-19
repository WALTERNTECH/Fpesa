-- Applied to the live project on 2026-12-19 as migration fpesa_estate_gateway_topup.
-- Bank payouts (B2B) are paid from the paybill's Working account, rent lands
-- in Utility. The gateway can move what a short bank payout needs across.
alter table public.estate_gateway add column if not exists auto_topup boolean not null default false;
alter table public.estate_gateway add column if not exists topup jsonb;
