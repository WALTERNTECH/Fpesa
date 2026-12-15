# Moving Fpesa off Render

Render suspended every service for billing on 2026-10-29 and `fpesa.markets`
has been returning 503 since. This is how to get it back up somewhere else.

**First, the cheapest option, because it would be silly not to say it:** if the
suspension is an unpaid invoice, settling it restores all three services exactly
as they were, in minutes, with no migration at all. Everything below is worth
doing anyway — being deployable from a Dockerfile rather than from one
provider's dashboard is what stops this happening again — but if you need the
platform up *today*, pay the bill first and migrate calmly afterwards.

## Why not Vercel

Vercel runs serverless functions: invoked per request, frozen once they respond.
Fpesa's server needs the opposite of that.

| What it does | Why serverless breaks it |
|---|---|
| Price engine ticks 4×/second | No process between requests, so no ticks |
| WebSocket hub at `/ws` | Connections cannot be held open |
| A `setTimeout` per open position | The function is gone before it fires |
| Eight background loops (fx, solvency, exposure, reconciliation…) | Same |

Deployed to Vercel as-is, prices would freeze and open positions would never
settle. The trader bundle alone is a static Vite build and would be perfectly
happy there — but the engine needs a host that runs a process and keeps it
running.

## What is in this repo now

A `Dockerfile` that builds all three bundles and runs the server. It works
anywhere a container runs — Railway, Fly, Koyeb, Cloud Run, a VPS. `APP_MODE`
picks which bundle gets served, so **one image covers all three services**:

| Service | `APP_MODE` | Serves |
|---|---|---|
| trader | `trader` | the trading app, the API, the WebSocket |
| console | `admin` | the operations console only |
| sandbox | `sandbox` | the demo market, no database, no payments |

## Deploying — Railway

Browser only, no CLI to install. Railway auto-detects the Dockerfile.

1. **railway.app** → sign in with GitHub → **New Project** → **Deploy from GitHub
   repo** → `WALTERNTECH/Fpesa`.
2. It finds the `Dockerfile` on its own. Leave build and start commands empty —
   overriding them is how you end up back in a provider-specific setup.
3. **Variables** → paste in the environment (next section).
4. **Settings → Networking → Generate Domain** to get a URL for testing.
5. Check `https://<that-url>/api/health` returns `{"ok":true}` and that `feed`
   shows `anchored: true`. If the feed is not anchored the engine is not
   ticking, and nothing else matters until it is.

Fly.io and Koyeb work the same way from the same Dockerfile if you prefer
either; Fly needs `flyctl` installed, the other two are browser-only.

**On cost:** a process that never sleeps is not free anywhere. Budget roughly
$5/month for the trader. Free tiers that idle are fine for the console and the
sandbox, but not for the trader — a sleeping engine means a price gap on every
wake and traders staring at a dead chart.

## Environment

Copy the values out of the Render dashboard while you still can — Render keeps
suspended services' variables visible. Do not retype secrets from memory.

### Trader — the service that matters

Refuses to boot without the first three:

```
SUPABASE_URL
SUPABASE_SERVICE_ROLE_KEY
JWT_SECRET

APP_MODE=trader
NODE_ENV=production
PUBLIC_URL=https://www.fpesa.markets

TRADE_HOUSE_EDGE          (11% at time of writing; now also settable in the console)
OPERATOR_FLOAT
DIGITAL_ENABLED=false     (leave false — see HANDOFF.md)
```

Everything else in `.env.example` has a working default.

**No payment variables.** M-Pesa is no longer configured by environment at all:
the shortcode, keys, passkey and B2C initiator are entered in the console under
**Payments**, stored sealed in the database, and read by the running service.
They travel with the database, so moving host does not move them — which is
most of the reason this migration is now a short list.

One caveat worth knowing before you move: the credentials are sealed with a key
derived from `JWT_SECRET` unless `CREDENTIALS_KEY` is set. **Carry `JWT_SECRET`
across unchanged**, or set `CREDENTIALS_KEY` to the same value on both hosts.
Change it and the console will tell you the credentials cannot be read and ask
for them again — nothing is broken beyond that, but deposits stop until you do.

### Do not carry these across

Two variables exist for testing and must **not** come with the others:

```
TEST_RIG            leave unset
TEST_RIG_ACCOUNTS   leave unset
```

`TEST_RIG` arms the outcome rig, which decides fixed-payout tickets instead of
letting the closing digit decide them. It is correct to have used it on a
pre-launch book, and it is not correct to relaunch with it on: the screen says a
digit settles the ticket and the rig would be settling it instead. Copying the
whole Render environment across in one go is exactly how it travels by accident.

After deploying, check `/api/health` reports `testRig: { armed: false }`. It
announces itself there deliberately so the state never has to be inferred.

### A pre-launch cleanup worth doing first

The book itself is sound — `users.is_test` keeps test accounts out of cash,
owed and at-risk, and out of `fpesa_reserve_withdrawal`, so headroom reads a
true KSh 5,842 against cash of 16,848. Nothing is broken.

But `NICENURSE` is flagged as a test account and carries a **real balance of
KSh 208,902 built from 32 forced outcomes**, against five successful deposits in
the platform's whole history. It is fenced off rather than cleaned up. Before
taking public deposits, delete its forced trades and reset the balance, so the
figure cannot be mistaken later for money someone is owed. Check first:

```sql
select username, is_test, real_balance from public.users where username = 'NICENURSE';

select count(*), sum(profit) from public.trades
 where user_id = (select id from public.users where username = 'NICENURSE')
   and outcome_forced;
```

### Console

Same database, its own origin. `APP_MODE=admin`, plus `UPSTREAM_URL` pointing at
the trader's public URL, and the same Supabase and JWT values. No payment keys —
it never touches the provider.

### Sandbox

`APP_MODE=sandbox`, `JWT_SECRET`, `SANDBOX_PASSPHRASE`. It **refuses to boot**
if `SUPABASE_URL`, a service key, a payment key or a webhook token is present —
that refusal is the thing that makes a market with its seed on display safe, so
do not "fix" it by adding them.

## Pointing the domain

DNS is on Cloudflare and currently aimed at Render.

1. Add `www.fpesa.markets` as a custom domain on the new trader service; it will
   give you a CNAME target.
2. Cloudflare → DNS → edit the existing `www` record to that target.
3. Leave the apex `fpesa.markets` redirecting to `www` as it does now.
4. **Set the record to DNS-only (grey cloud) until the certificate is issued.**
   Orange-cloud proxying in front of a host that has not yet issued a cert is
   the usual reason a certificate sits "pending" forever.
5. Once it is live, proxying can go back on if you want Cloudflare in front.

Then update, in the same pass:

- `PUBLIC_URL` on the trader
- `UPSTREAM_URL` on the console

There is no longer a callback URL to update anywhere. Safaricom is told the
address on every single request, built from `PUBLIC_URL`, so getting that right
is the whole of it — and getting it wrong breaks every deposit silently: the
prompt succeeds, the callback goes to a dead host, and the balance only moves
when the reconciliation sweep catches it. The console's Payments tab prints the
exact address it will send, which is the fastest way to check.

## After it is up

```
/api/health                     ok:true, feed.anchored:true
/api/market/config              houseEdge, digitalEnabled:false
/api/fairness                   chain.linksValid:true, and the epoch number
                                CONTINUES from before the outage rather than
                                restarting at 1 — that is the durable chain
                                doing its job
/api/market/execution           samples climb as trades are placed
```

Then one real deposit end to end, because the callback URL is the one thing
nothing else exercises.

## Still open, unrelated to hosting

- **15 of 19 deposits were failing**, mostly customers cancelling because the
  M-Pesa prompt showed a Meru shop's name instead of yours. That was the
  reseller's shortcode, and going direct is what fixes it: on your own paybill
  the prompt carries your own name. Connect it in the console under Payments
  and send one real test prompt to see what customers will see.
- The digital product is built and dormant — see `HANDOFF.md`.
- `TRADE_HOUSE_EDGE` is 11% but traders pay about 16.4%; the gap is stop-outs
  firing at five times the published rate.
