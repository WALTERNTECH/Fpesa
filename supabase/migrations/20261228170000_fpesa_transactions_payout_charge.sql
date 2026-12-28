-- Applied to the live project on 2026-12-28 as migration fpesa_transactions_payout_charge.
-- Safaricom's charge, taken out of a withdrawal before it is sent. amount stays what left the
-- trader's balance; amount - payout_charge is what reached the phone. 0 for every older row.
alter table public.transactions add column if not exists payout_charge numeric(14,2) not null default 0;
