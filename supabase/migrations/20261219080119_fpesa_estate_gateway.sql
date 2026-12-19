-- Applied to the live project on 2026-12-19 as migration fpesa_estate_gateway.
-- Rent money for FPESA MarketSync passes through FPESA Markets' paybill.
-- It is kept in its own ledger: never in transactions, never in the book.

create table if not exists public.estate_gateway (
  id smallint primary key default 1 check (id = 1),
  key_hash text,                 -- sha256 of the connect key MarketSync sends
  key_hint text,                 -- last 4 characters, to recognise it
  key_created_at timestamptz,
  hook_token text not null default replace(gen_random_uuid()::text, '-', ''),
  enabled boolean not null default false,
  confirm_url text,              -- MarketSync's paybill confirmation hook
  validate_url text,             -- MarketSync's paybill validation hook
  connected_at timestamptz,
  c2b_registered_at timestamptz,
  c2b_result text,
  updated_at timestamptz not null default now()
);
insert into public.estate_gateway (id) values (1) on conflict do nothing;

create table if not exists public.estate_ledger (
  id uuid primary key default gen_random_uuid(),
  direction text not null check (direction in ('in', 'out')),
  kind text not null check (kind in ('paybill', 'stk', 'payout')),
  -- in:  relaying (sent to MarketSync, no answer yet) | claimed (rent) | not_ours | prompted | declined | merged
  -- out: reserved | pending (Safaricom accepted) | sent | failed | unknown
  status text not null,
  amount numeric(14,2) not null check (amount >= 0),
  receipt text unique,
  checkout_request_id text unique,
  idempotency_key text unique,
  conversation_id text,
  originator_id text unique,
  bill_ref text,
  msisdn text,
  paybill text,
  account text,
  remarks text,
  return_url text,
  timeout_url text,
  payload jsonb,
  relay_attempts integer not null default 0,
  relay_error text,
  relayed_at timestamptz,
  note text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists estate_ledger_status on public.estate_ledger (status, created_at);
create index if not exists estate_ledger_conversation on public.estate_ledger (conversation_id);

alter table public.estate_gateway enable row level security;
alter table public.estate_ledger enable row level security;
revoke all on public.estate_gateway, public.estate_ledger from anon, authenticated;

-- What rent money is on hand: claimed (and still-relaying) rent in, minus
-- every payout not known to have failed.
create or replace function public.fpesa_estate_totals()
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'received', coalesce(sum(amount) filter (where direction = 'in' and status = 'claimed'), 0),
    'relaying', coalesce(sum(amount) filter (where direction = 'in' and status = 'relaying'), 0),
    'paidOut',  coalesce(sum(amount) filter (where direction = 'out' and status = 'sent'), 0),
    'inFlight', coalesce(sum(amount) filter (where direction = 'out' and status in ('reserved', 'pending', 'unknown')), 0),
    'available', coalesce(sum(amount) filter (where direction = 'in' and status in ('claimed', 'relaying')), 0)
               - coalesce(sum(amount) filter (where direction = 'out' and status in ('reserved', 'pending', 'sent', 'unknown')), 0),
    'unclaimed', coalesce(sum(amount) filter (where direction = 'in' and status = 'not_ours'), 0)
  ) from public.estate_ledger;
$$;

-- Reserves a payout only if rent money covers it. Serialised, so two payouts
-- at once can never spend the same shilling. Idempotent on the key.
create or replace function public.fpesa_estate_reserve_payout(
  p_key text, p_amount numeric, p_paybill text, p_account text, p_remarks text,
  p_result_url text, p_timeout_url text
) returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_row public.estate_ledger;
  v_available numeric;
begin
  if p_key is null or length(p_key) < 8 then raise exception 'ESTATE_BAD_KEY'; end if;
  if p_amount is null or p_amount < 1 then raise exception 'ESTATE_BAD_AMOUNT'; end if;
  perform pg_advisory_xact_lock(hashtext('fpesa_estate_ledger'));
  select * into v_row from public.estate_ledger where idempotency_key = p_key;
  if found then
    return jsonb_build_object('created', false, 'row', to_jsonb(v_row));
  end if;
  v_available := (public.fpesa_estate_totals() ->> 'available')::numeric;
  if p_amount > v_available then raise exception 'ESTATE_FUNDS_SHORT'; end if;
  insert into public.estate_ledger (direction, kind, status, amount, idempotency_key, paybill, account, remarks, return_url, timeout_url)
  values ('out', 'payout', 'reserved', p_amount, p_key, p_paybill, p_account, left(p_remarks, 100), p_result_url, p_timeout_url)
  returning * into v_row;
  return jsonb_build_object('created', true, 'row', to_jsonb(v_row));
end;
$$;

revoke all on function public.fpesa_estate_totals() from public, anon, authenticated;
revoke all on function public.fpesa_estate_reserve_payout(text, numeric, text, text, text, text, text) from public, anon, authenticated;
grant execute on function public.fpesa_estate_totals() to service_role;
grant execute on function public.fpesa_estate_reserve_payout(text, numeric, text, text, text, text, text) to service_role;
grant all on public.estate_gateway, public.estate_ledger to service_role;
