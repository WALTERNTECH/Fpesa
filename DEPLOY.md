# Where Fpesa runs

Both halves run on Vercel, from this one repository.

| | Project | Serves |
|---|---|---|
| Trading app | `fpesa-trader` | https://fpesa-trader.vercel.app |
| Operations console | `fpesa-admin` | https://fpesa-admin.vercel.app |

`APP_MODE` decides which client is built and copied into `public/`, because
Vercel reads one `vercel.json` and the thing that differs between the two
deployments cannot live in that file. Only one bundle ever reaches the served
output, so the half that can read a live seed is never sitting in the same
deployment as the half that takes deposits.

Render ran all three services until 29 October 2026, when the workspace was
suspended for billing. `deploy/render.yaml` still describes them; move it back
to the repo root to use it. Leave it where it is otherwise — the Vercel CLI
reads a root `render.yaml`, decides its services are containers to deploy, and
then refuses the build config.

## How a market runs without a process

This is the part worth understanding before changing anything.

There is no price engine running. There is no tick timer, no WebSocket, and no
settlement timer. A price is **derived** rather than accumulated:

    price[i] = price[i-1] * exp(drift*dt + sigma*sqrt(dt)*N(seed, "epoch:i"))

Tick *i* is a pure function of the epoch record, so the price at any instant
exists whether or not anything was running at that instant. The seed lives in
`fairness_epochs.live_seed` and is copied into `seed` — published — when the
epoch closes.

**`live_seed` and `next_seed` are production secrets.** Whoever holds a live
seed can compute the rest of that epoch. Nothing may select them into a
response; `publicView()` in `services/epoch-store.ts` is the only shape that
should ever leave the server.

What follows from the same change:

- A position settles at the price its expiry actually fell on, not wherever
  price had got to when a timer fired.
- A barrier touch is found by replaying the stretch the position was open for,
  so a stop-out that happened while nothing was running is still a stop-out.
- Epochs rotate lazily. The first request after one is due closes it, publishes
  its seed, and opens the next **using the seed whose hash was already
  published** — which is what keeps the commitment meaningful.
- Trades are 60 seconds or shorter and epochs are five minutes, so a position
  always expires in its own epoch or the next one, and the next one's seed was
  promised before the position was taken.

The client polls `/api/market/stream` instead of holding a socket. Because the
feed is derivable the server can answer "what happened between these two
instants" exactly, so a poll returns every tick since the last one with its
real timestamp. Nothing is interpolated and no tick is skipped.

## Environment

Already set on both projects:

| Variable | `fpesa-trader` | `fpesa-admin` |
|---|---|---|
| `APP_MODE` | `trader` | `admin` |
| `SUPABASE_URL` | set | set |
| `PRICE_MODE` | `synthetic` | — |
| `PUBLIC_URL` | the trader URL | — |
| `UPSTREAM_URL` | — | the trader URL |
| `CRON_SECRET` | set | — |

You must add these two to **both** projects yourself. They are secrets and go
straight from their own dashboard into Vercel:

| Variable | Where it comes from |
|---|---|
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase → Project Settings → API. Full write access to every balance. |
| `JWT_SECRET` | The same value on both. At least 32 characters. |

Until both are set, `/api/health` returns 500 and nobody can sign in. The pages
still load, because they are static.

**`JWT_SECRET` must not change once an M-Pesa shortcode has been saved.** The
key encrypting the stored credentials derives from it, so a new one turns every
saved secret unreadable and deposits go quietly back to refused. Set
`CREDENTIALS_KEY` separately if you want to rotate `JWT_SECRET` freely — but
then every service touching payments needs that same `CREDENTIALS_KEY`.

## The sweep

Almost nothing needs a schedule once prices are derived: a market with no
visitors needs no ticks generated for it. Three things do, and
`/api/cron/sweep` does them:

- A position whose owner closed the tab still has to settle. Its outcome was
  already decided by the price path; this is only what tells them.
- Epochs keep rotating on time, so the chain stays contiguous.
- Money that arrived or left without a callback gets noticed.

**It is scheduled from Postgres, not from Vercel.** Vercel's Hobby plan allows
one cron run per day, which is nowhere near enough; pg_cron is already in this
database, runs every minute, and costs nothing extra. The daily entry in
`vercel.json` stays as a second pair of eyes.

```sql
-- what is scheduled
select jobname, schedule, active from cron.job where jobname = 'fpesa-sweep';
-- where it points and when it last ran
select sweep_url, last_run_at from public.scheduler;
```

The shared secret lives in `public.scheduler.secret`, generated there by
`gen_random_uuid()`, and the server reads it back through
`fpesa_scheduler_secret()`. It is never typed anywhere, never pasted into a
dashboard, and never travels through anything but the two ends that need it.
Its only power is to trigger a settle-and-reconcile pass — it grants no access
to any data. `CRON_SECRET` in the environment is still accepted, for Vercel's
own daily call.

If the trader ever moves to another address, change one row:

```sql
update public.scheduler set sweep_url = 'https://NEW-HOST/api/cron/sweep', updated_at = now() where id;
```

Five minutes of lag would be fine, let alone one. A trader with the app open
settles in under a second, because their own poll triggers it. The schedule is
only for the ones who are not there, and the outcome was decided by the price
path either way.

## What is still a persistent-host feature

`PRICE_MODE=live`, which tracks an external XAU/USD feed, needs something
polling upstream between requests. The feed reports `source: "unsupported"`
and refuses to open positions rather than quietly serving a synthetic index to
someone who configured a real one. The five synthetic indices are the product;
this only matters if you go back to gold.

# Putting Fpesa on fpesa.markets

Two routes. **Route A takes about fifteen minutes and needs nothing from this
zip** — the app is already deployed and running, and you are only pointing the
domain at it. Take that one first, get the site live, get your IntaSend keys.

Route B is for moving onto your own hosting later.

---

## Route A — point fpesa.markets at the running deployment

### 1. Claim the domains in Render

Dashboard → **fpesa** service → **Settings** → **Custom Domains** → Add:

- `fpesa.markets`
- `www.fpesa.markets`

Then → **fpesa-admin** service → Custom Domains → Add:

- `ops.fpesa.markets`

Render shows you the exact DNS record to create for each one. **Use the values
it shows you** — the apex record in particular is an IP that Render owns and can
change, so copying it off the screen is the only reliable way to get it right.

### 2. Add the records at Spaceship

Spaceship → your domain → **Advanced DNS** (or DNS Records). You will be adding
roughly this shape, with Render's values in the right-hand column:

| Type | Host | Value |
|------|------|-------|
| A | `@` | *(the IP Render shows for the apex)* |
| CNAME | `www` | *(the `.onrender.com` hostname Render shows)* |
| CNAME | `ops` | *(the `.onrender.com` hostname for the admin service)* |

Delete any parking or placeholder records Spaceship added on purchase —
a leftover `A @` pointing at their parking page will fight yours.

DNS usually propagates in minutes. Render issues the TLS certificate
automatically once it can see the record; the domain sits in "Verifying" until
then. If it is still pending after an hour, the record is wrong — check for a
trailing dot or a duplicate.

### 3. Update two settings

Once `https://fpesa.markets` loads, set these in Render → Environment:

**fpesa** (trading service)

```
PUBLIC_URL = https://fpesa.markets
```

**fpesa-admin** (console)

```
UPSTREAM_URL = https://fpesa.markets
```

`PUBLIC_URL` is what the M-Pesa callback address is built from, so it has to be
the real domain before payments can work. `UPSTREAM_URL` is how the console
reads live prices from the trading service.

*(Both are already set to these values — they are listed so you know what they
are for, and what to change if the domain ever changes.)*

### 4. Your IntaSend webhook address

```
https://fpesa.markets/api/webhooks/intasend/76729d6a3601b2f5d912e302022f7a2c09be340514d342f9
```

That long segment is a secret. It is what stops anyone who guesses the path from
posting fake payment confirmations, so treat it like a password: do not put it
in a screenshot or a support ticket. If it leaks, tell me and I will rotate it.

In the IntaSend dashboard, set that as the webhook/callback URL and set a
**challenge** string of your choosing. Then send me:

- `INTASEND_SECRET_KEY`
- `INTASEND_WEBHOOK_CHALLENGE` — the challenge you just set

---

## Before you take real money

These are not domain steps, but none of them are optional.

1. **Move off the Render free tier.** Both services sleep after 15 minutes idle.
   That stops the price engine and every settlement timer — a five-second trade
   left open across a sleep settles against a restarted price engine, which is a
   payout you cannot defend. Upgrade both services to a paid instance.

2. **Fund the payout wallet and set the float.** Console → The book → Money
   behind the book. Until it is above zero no live position can open. Largest
   live trade is float ÷ 12.

3. **Re-tune the house edge** after a few live days — see `TRADE_HOUSE_EDGE` in
   `server/src/env.ts` for how, and why 11% is currently wrong for a product
   where one tap places three trades.

4. **Licensing.** BCLB is the regulator for this in Kenya.

---

## Route B — running it on your own hosting

You need a host that runs **Node 22** and lets you keep a process alive: a VPS,
a container platform, or Node-capable app hosting. Shared cPanel hosting that
only serves PHP and static files will not run this.

### What is in the box

```
server/        Express API, price engine, WebSocket, settlement
client/        the trading app (React, built to static files)
client-admin/  the operations console (React, built to static files)
supabase/      database schema and functions
scripts/       verify-epoch.mjs — replays a price epoch from its published seed
```

One process serves everything. `APP_MODE` decides which face it shows:
`trader` serves the trading app and the API, `admin` serves the console only.

### Build

```bash
npm install
npm run build
```

That installs all three workspaces and compiles the server to `server/dist`.
The clients build to `client/dist` and `client-admin/dist`, which the server
serves directly — there is no separate web server to configure.

### Run

```bash
NODE_ENV=production npm start
```

It listens on `PORT` (default 10000). Put a reverse proxy in front of it for
TLS — Caddy is the least work, nginx is fine:

```
fpesa.markets {
    reverse_proxy localhost:10000
}
```

The proxy must pass WebSocket upgrades through to `/ws`, or prices will not
stream. Caddy does this by default; nginx needs `proxy_set_header Upgrade` and
`Connection "upgrade"`.

### Environment

Copy `.env.example` to `.env` and fill it in. The ones without safe defaults:

| Variable | What it is |
|---|---|
| `SUPABASE_URL` | your Supabase project URL |
| `SUPABASE_SERVICE_ROLE_KEY` | service role key — server only, never the browser |
| `JWT_SECRET` | 32+ random characters; changing it logs everyone out |
| `PUBLIC_URL` | `https://fpesa.markets` — the M-Pesa callback is built from this |
| `INTASEND_SECRET_KEY` | from IntaSend |
| `INTASEND_WEBHOOK_TOKEN` | the secret path segment above |
| `INTASEND_WEBHOOK_CHALLENGE` | the challenge you set in IntaSend |

Everything else has a working default; the comments in `server/src/env.ts`
explain what each one does and what it costs you to change it.

Two settings that must never be wrong together: `PAYMENTS_MOCK=true` with
`NODE_ENV=production` credits deposits without taking any money. The server
refuses to start in that combination rather than let it happen by accident.

### The console

Run a **second** process from the same code with `APP_MODE=admin` and
`UPSTREAM_URL=https://fpesa.markets`, on its own hostname
(`ops.fpesa.markets`). It shares the database but ships none of the trading app,
runs no price engine of its own, and issues its own session cookie scoped to its
own host — which is why a stolen console session cannot reach the trading API.

Do not merge the two into one process. The separation is the security boundary.

### The sandbox

A **third** process, `APP_MODE=sandbox`, on its own hostname. It exists to make
the price engine's determinism inspectable: it runs its own market and shows
every future tick of it, plus the exact profit any position opened right now
would make.

Give it `JWT_SECRET`, `SANDBOX_PASSPHRASE` (12 characters or more) and nothing
else. In particular it must **not** have `SUPABASE_URL`,
`SUPABASE_SERVICE_ROLE_KEY`, `MPESA_CONSUMER_SECRET`, `MPESA_PASSKEY`,
`MPESA_SECURITY_CREDENTIAL`, `MPESA_INITIATOR_PASSWORD`, `INTASEND_SECRET_KEY` or a
webhook token — it refuses to start if any of them are present, and names the
offending variable when it does. It keeps its book in memory and has no payment
provider, so it needs none of them.

Three things worth being clear about, because the screen invites the wrong
conclusion:

- **Its prices are not the live market's.** The seeds are generated by that
  process when it boots. Same code, different random numbers.
- **It cannot be repointed at live.** It does not read the live price feed, and
  no endpoint anywhere returns a running engine's seed while its epoch is open.
  Wiring the oracle to the trading service would mean holding the outcomes of
  positions real customers have staked money on, while the site publishes a
  commitment saying nobody does. That is the line the commitment scheme exists
  to draw.
- **There is nothing to learn from watching it.** The path is a driftless random
  walk. The only reason it is knowable in advance is that the secret is being
  handed over on purpose.

Restarting the service wipes every balance and position in it. That is intended:
nothing in there should ever be worth keeping.

### Database

The schema is already applied to the live Supabase project. If you ever point
this at a fresh project, apply everything in `supabase/migrations/` in filename
order, then the functions that were added later — ask me and I will export them
as a single file.

Every table has row-level security on with no policies: the API reaches the data
with the service role key and the browser never receives a Supabase key of any
kind. That is deliberate. Do not add a policy to "make it work" from the client.
