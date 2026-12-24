-- Phone payouts (B2C) refused because the Utility account is short: what they
-- need is moved back from Working and the payout is sent once more.
-- See server/src/services/utility-topup.ts.
alter table public.estate_gateway add column if not exists utility_topup boolean not null default true;

create table if not exists public.utility_topups (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('estate', 'trader')),
  ref text not null,
  amount numeric not null check (amount > 0),
  status text not null default 'asked' check (status in ('asked', 'moved', 'sending', 'done', 'failed', 'unknown')),
  conversation_id text,
  originator_id text,
  result jsonb,
  note text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- One payout gets one top-up, ever.
  unique (kind, ref)
);
create index if not exists utility_topups_open on public.utility_topups (status) where status in ('asked', 'moved', 'sending');
create index if not exists utility_topups_conv on public.utility_topups (conversation_id);
create index if not exists utility_topups_orig on public.utility_topups (originator_id);

alter table public.utility_topups enable row level security;
revoke all on public.utility_topups from anon, authenticated;
