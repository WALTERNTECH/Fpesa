-- Applied to the live project on 2026-12-22 as migration fpesa_estate_ledger_charge.
-- Safaricom's charge on each payout also leaves the paybill: rent available counts it.
alter table public.estate_ledger add column if not exists charge numeric not null default 0;
-- fpesa_estate_totals(): adds 'charges'; inFlight and available count amount + charge for payouts.
-- fpesa_estate_reserve_payout(...): new p_charge (default 0); payout + charge must fit in rent held.
-- (Full definitions as applied live; see the migration of that name in the project.)
