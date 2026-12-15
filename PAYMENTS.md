# Connecting the M-Pesa shortcode

Everything here is done in the operations console, under **Payments**. Nothing
in this document needs the hosting dashboard, a deploy, or a restart.

That is the point of the change. M-Pesa used to be configured by environment
variables, which meant a paybill number could only be connected — or corrected
— by whoever could reach the host. A wrong paybill is the single most expensive
thing to be slow at fixing, so it now lives where the person running the desk
can reach it.

## What replaced what

Fpesa talked to M-Pesa through a reseller, Palpluss. That is gone. The platform
now talks to Safaricom's Daraja API directly, which changes four things:

- **Money lands in your own paybill.** There is no provider wallet holding it.
- **The prompt carries your own name.** Customers were cancelling because the
  prompt showed a Meru shop's name — that was the reseller's shortcode. On your
  own paybill it is your name.
- **There is no separate fee balance to keep topped up.** The failure where a
  funded payout wallet still refused every payout, because a different pot was
  empty, cannot happen.
- **The payout wallet balance can no longer be read automatically.** Safaricom's
  balance API answers to a callback, not to the caller, so the operator float is
  whatever you set it to in the console. Lower it yourself when you take money
  out of the paybill — the solvency guard trusts that figure completely.

## What you need from Safaricom

From <https://developer.safaricom.co.ke>, on an app with your shortcode:

| Field | Where it comes from | Needed for |
|---|---|---|
| Shortcode | your paybill or till number | everything |
| Consumer key | the app's credentials | everything |
| Consumer secret | the app's credentials | everything |
| Passkey | the Lipa na M-Pesa Online product | deposits |
| Initiator name | the B2C API operator username | withdrawals |
| Security credential | generated in the portal | withdrawals |

Deposits need the first four. Withdrawals need all six. They are independent:
deposits work perfectly well while withdrawals are still unconfigured, and the
console says which of the two is live.

For withdrawals you can instead give the **initiator password** together with
Safaricom's **public certificate**, and the security credential is computed for
you. That is the longer path; it exists because the generated credential has to
be regenerated whenever the initiator password changes.

## Connecting it

1. Open the console, go to **Payments**.
2. Choose **Sandbox** first if you want to rehearse. Sandbox prompts appear and
   settle, but no real money moves and nothing reaches your paybill.
3. Enter the shortcode, consumer key, consumer secret and passkey. Press
   **Save**. This stores them; it does not start taking payments.
4. Press **Check connection**. It asks Safaricom for a token and tests the
   shortcode and passkey. It moves no money. It will tell you which of the two
   is wrong if either is.
5. Press **Switch M-Pesa on**. This is refused until all four deposit fields are
   present, because a shortcode that is live and incomplete fails every deposit
   at Safaricom, where the error text tells the customer nothing.
6. Send yourself a **test prompt** for KSh 1. This is the only complete proof
   that the paybill is live and yours — and it is where you see the name your
   customers will see. The shilling lands in the paybill and is credited to no
   trading account.

The trading service picks up the change within seconds. There is nothing to
register at Safaricom's end for deposits: the callback address is sent with
every single prompt.

## Things worth knowing

**Saved secrets are never shown again.** Not masked, not partially. The console
shows whether each one is held and when it last changed. Leave a field blank to
keep what is stored; type `clear` to remove it.

**The change log records which fields changed, never their values.** A
credential history in plain text would be worse than no history.

**Credentials are sealed with a key derived from `JWT_SECRET`,** unless
`CREDENTIALS_KEY` is set. If you change `JWT_SECRET` without setting
`CREDENTIALS_KEY`, the console will say the credentials cannot be read and ask
for them again. Nothing else breaks, but deposits stop until you re-enter them.
This matters when moving host — carry `JWT_SECRET` across unchanged.

**`PUBLIC_URL` on the trading service has to be right.** It is what the callback
address is built from, and getting it wrong breaks deposits silently: the prompt
succeeds, the result goes to a dead host, and the balance only moves when the
reconciliation sweep catches up. The Payments tab prints the exact address it
will send.

## Payouts awaiting a result

A Safaricom payout result arrives once, by callback, and **cannot be read back**
from any API. So when a payout gets no result, the platform does not refund it
on a timer.

That is deliberate. A blind refund after fifteen minutes would, on the day
Safaricom is slow or the callback address was briefly wrong, hand back money
that had in fact been paid — the platform paying twice for one withdrawal, with
nothing in the record to show it. The same applies when the payout request
itself times out: the request went out, so whether the money left is unknown,
and it is held rather than reversed.

Those payouts appear in **Payments → Payouts awaiting Safaricom's result**.
Check the M-Pesa statement, then settle each one as paid (with the receipt from
the statement) or as failed, which refunds the trader. The trader's money is
held, not lost, the whole time.

Deposits are not treated this way: a collection can be re-read from Safaricom at
any time, so it is confirmed automatically and a claimed success that cannot be
confirmed is never credited.

## If something is wrong

| What you see | What it means |
|---|---|
| "The consumer key and secret were not accepted" | Wrong pair, or a sandbox pair on production. They are different credentials. |
| "The shortcode or the passkey is wrong" | The password Daraja builds from both was rejected. |
| "Switched on but incomplete" | It is live and refusing every deposit. The missing fields are named. |
| "The saved credentials cannot be decrypted" | `JWT_SECRET` or `CREDENTIALS_KEY` changed. Enter them again. |
| Deposits fine, withdrawals refused | Normal, and expected until the B2C initiator is saved. |
| `PAYMENTS_MOCK is on` | Deposits are credited with no money taken. This must never be true on the live platform; the service refuses to start with it in production. |
