-- M-Pesa credentials, set from the operations console rather than the deploy.
--
-- Applied live as four migrations (payment_credentials, the B2C fields, the
-- drop of the overload those fields accidentally created, and two fixes the
-- first real call exposed); consolidated here so a fresh database reaches the
-- same state in one pass.
--
-- The payment provider used to be configured entirely through environment
-- variables, which meant that connecting a shortcode — or correcting one typed
-- wrongly — was a redeploy, and in practice meant nobody could do it but
-- whoever held the host dashboard. It now lives here: saved in the console,
-- picked up by the running service within seconds, audited like the float.
--
-- Secrets are stored sealed (AES-256-GCM, keyed off the application secret, see
-- server/src/lib/secrets.ts), so a reader of this table alone cannot use them.
-- The audit log deliberately records WHICH fields changed and never their
-- values: a credential history in plain text would be worse than no history.

create table if not exists public.payment_credentials (
  -- Singleton. One platform, one shortcode; a second row would silently mean
  -- half the deposits going to a different paybill.
  id              boolean primary key default true check (id),

  provider        text    not null default 'daraja'
                    check (provider in ('daraja', 'intasend')),
  -- 'sandbox' talks to Safaricom's test host and moves no real money.
  environment     text    not null default 'sandbox'
                    check (environment in ('sandbox', 'production')),

  shortcode       text,
  shortcode_type  text    not null default 'paybill'
                    check (shortcode_type in ('paybill', 'till')),

  -- Sealed. Never readable from this table on its own.
  consumer_key        text,
  consumer_secret     text,
  passkey             text,
  initiator_name      text,
  initiator_password  text,

  -- B2C authorisation needs one of two things, and which one an operator has
  -- depends on where they got it. Safaricom's portal will show a ready-made
  -- security credential — the initiator password already encrypted against
  -- their public certificate — and pasting that is the shortest path. The
  -- alternative is the raw password plus the certificate, from which the
  -- credential is computed in the service. The certificate is public by
  -- definition and stored as given; the other two are sealed.
  security_credential text,
  certificate         text,

  -- The secret path segment on the callback URL. Generated here on first save
  -- so the operator never has to invent one, and rotatable from the console.
  webhook_token   text,

  -- Off until the operator turns it on. Saving credentials does not by itself
  -- start taking money: a half-entered paybill that silently went live would
  -- fail every deposit with no indication why.
  enabled         boolean not null default false,

  -- What the last live connection check found. Written by the service, read by
  -- the console, so the operator sees the truth rather than "saved".
  checked_at      timestamptz,
  check_ok        boolean,
  check_detail    text,

  updated_by      uuid references public.users(id) on delete set null,
  updated_at      timestamptz not null default now()
);

alter table public.payment_credentials enable row level security;

create table if not exists public.payment_config_log (
  id          uuid primary key default gen_random_uuid(),
  -- Field names only, never values.
  fields      text[] not null,
  provider    text,
  environment text,
  shortcode   text,
  enabled     boolean,
  reason      text   not null,
  admin_id    uuid references public.users(id) on delete set null,
  created_at  timestamptz not null default now()
);

alter table public.payment_config_log enable row level security;

create index if not exists payment_config_log_created_idx
  on public.payment_config_log (created_at desc);

/**
 * Saves a credential change.
 *
 * Every argument is optional: null means "leave what is there". That is what
 * lets the console show a shortcode and let the operator change only the
 * passkey without re-typing secrets it never displays back to them.
 *
 * Passing the empty string clears a field, which is the only way to remove a
 * credential deliberately.
 */
create or replace function public.fpesa_set_payment_credentials(
  p_admin               uuid,
  p_reason              text,
  p_provider            text    default null,
  p_environment         text    default null,
  p_shortcode           text    default null,
  p_shortcode_type      text    default null,
  p_consumer_key        text    default null,
  p_consumer_secret     text    default null,
  p_passkey             text    default null,
  p_initiator_name      text    default null,
  p_initiator_password  text    default null,
  p_webhook_token       text    default null,
  p_enabled             boolean default null,
  p_security_credential text    default null,
  p_certificate         text    default null
) returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_before public.payment_credentials;
  v_after  public.payment_credentials;
  -- Typed, and appended to with an explicit ::text cast below. Without the
  -- cast `v_fields || 'shortcode'` is read as array-to-array concatenation and
  -- fails on the first change with "malformed array literal".
  v_fields text[] := array[]::text[];
  -- gen_random_uuid is built into Postgres. gen_random_bytes is pgcrypto,
  -- which on Supabase lives in the `extensions` schema and is therefore not on
  -- this function's search_path — using it made the very first save fail with
  -- "function does not exist". 32 hex characters, 122 bits, from the same
  -- strong random source.
  v_fresh  text   := replace(gen_random_uuid()::text, '-', '');
begin
  if p_reason is null or length(btrim(p_reason)) < 3 then
    raise exception 'REASON_REQUIRED';
  end if;

  insert into public.payment_credentials (id) values (true)
  on conflict (id) do nothing;

  select * into v_before from public.payment_credentials where id;

  update public.payment_credentials set
    provider           = coalesce(nullif(btrim(p_provider), ''), provider),
    environment        = coalesce(nullif(btrim(p_environment), ''), environment),
    shortcode          = case when p_shortcode is null then shortcode
                              when btrim(p_shortcode) = '' then null
                              else btrim(p_shortcode) end,
    shortcode_type     = coalesce(nullif(btrim(p_shortcode_type), ''), shortcode_type),
    consumer_key       = case when p_consumer_key is null then consumer_key
                              when p_consumer_key = '' then null else p_consumer_key end,
    consumer_secret    = case when p_consumer_secret is null then consumer_secret
                              when p_consumer_secret = '' then null else p_consumer_secret end,
    passkey            = case when p_passkey is null then passkey
                              when p_passkey = '' then null else p_passkey end,
    initiator_name     = case when p_initiator_name is null then initiator_name
                              when btrim(p_initiator_name) = '' then null
                              else btrim(p_initiator_name) end,
    initiator_password = case when p_initiator_password is null then initiator_password
                              when p_initiator_password = '' then null
                              else p_initiator_password end,
    security_credential= case when p_security_credential is null then security_credential
                              when p_security_credential = '' then null
                              else p_security_credential end,
    certificate        = case when p_certificate is null then certificate
                              when btrim(p_certificate) = '' then null
                              else btrim(p_certificate) end,
    -- Generated on first save if the caller did not supply one, so the callback
    -- URL always has a secret in it.
    webhook_token      = case when p_webhook_token is null
                                then coalesce(webhook_token, v_fresh)
                              when btrim(p_webhook_token) = '' then v_fresh
                              else btrim(p_webhook_token) end,
    enabled            = coalesce(p_enabled, enabled),
    -- A credential change invalidates whatever the last check proved.
    checked_at         = case when p_consumer_key is not null
                                or p_consumer_secret is not null
                                or p_passkey is not null
                                or p_shortcode is not null
                                or p_environment is not null
                              then null else checked_at end,
    check_ok           = case when p_consumer_key is not null
                                or p_consumer_secret is not null
                                or p_passkey is not null
                                or p_shortcode is not null
                                or p_environment is not null
                              then null else check_ok end,
    updated_by         = p_admin,
    updated_at         = now()
  where id
  returning * into v_after;

  if v_before.provider            is distinct from v_after.provider            then v_fields := v_fields || 'provider'::text; end if;
  if v_before.environment         is distinct from v_after.environment         then v_fields := v_fields || 'environment'::text; end if;
  if v_before.shortcode           is distinct from v_after.shortcode           then v_fields := v_fields || 'shortcode'::text; end if;
  if v_before.shortcode_type      is distinct from v_after.shortcode_type      then v_fields := v_fields || 'shortcode_type'::text; end if;
  if v_before.consumer_key        is distinct from v_after.consumer_key        then v_fields := v_fields || 'consumer_key'::text; end if;
  if v_before.consumer_secret     is distinct from v_after.consumer_secret     then v_fields := v_fields || 'consumer_secret'::text; end if;
  if v_before.passkey             is distinct from v_after.passkey             then v_fields := v_fields || 'passkey'::text; end if;
  if v_before.initiator_name      is distinct from v_after.initiator_name      then v_fields := v_fields || 'initiator_name'::text; end if;
  if v_before.initiator_password  is distinct from v_after.initiator_password  then v_fields := v_fields || 'initiator_password'::text; end if;
  if v_before.security_credential is distinct from v_after.security_credential then v_fields := v_fields || 'security_credential'::text; end if;
  if v_before.certificate         is distinct from v_after.certificate         then v_fields := v_fields || 'certificate'::text; end if;
  if v_before.webhook_token       is distinct from v_after.webhook_token       then v_fields := v_fields || 'webhook_token'::text; end if;
  if v_before.enabled             is distinct from v_after.enabled             then v_fields := v_fields || 'enabled'::text; end if;

  if array_length(v_fields, 1) is null then
    return jsonb_build_object('changed', '[]'::jsonb);
  end if;

  insert into public.payment_config_log
    (fields, provider, environment, shortcode, enabled, reason, admin_id)
  values
    (v_fields, v_after.provider, v_after.environment, v_after.shortcode,
     v_after.enabled, btrim(p_reason), p_admin);

  return jsonb_build_object('changed', to_jsonb(v_fields));
end;
$$;

/** Records what a live connection check found. Written by the service itself. */
create or replace function public.fpesa_record_payment_check(
  p_ok     boolean,
  p_detail text
) returns void
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  insert into public.payment_credentials (id) values (true)
  on conflict (id) do nothing;

  update public.payment_credentials
     set checked_at = now(),
         check_ok = p_ok,
         check_detail = left(coalesce(p_detail, ''), 400)
   where id;
end;
$$;
