# Clinic payments, per-clinic prices and platform revenue

Status: draft for approval.
Scope: backend (`Voone-backend_service`) and frontend (`Voone-frontend_service`). Builds on `2026-11-23-stripe-billing-design.md`.
Marking: **(decided)** came from Hritik. **(my call)** is mine and open to correction.

## Intent

Voone's admins cannot see what each clinic has paid. Stripe knows, but Voone throws the invoice details away when the `invoice.paid` webhook arrives. And every clinic pays the same two global prices, so a negotiated price is impossible.

Three changes (decided):

1. The admin **Clinics list** gets two columns: **last payment date** and **payment amount**, so the team can see from Voone when and how much each clinic was charged.
2. Each clinic can have **its own monthly and yearly price**, set by an admin. With none set, the clinic pays the global price exactly as today.
3. The admin **Métricas** panel (`/admin/metrics`, already live) keeps showing the aggregated figures of all clinics and gains a **revenue** part. Per-clinic figures stay available, separate per clinic.

Success: an admin opens Clinics and sees, per clinic, when it last paid and how much; sets a price for one clinic and that clinic's next checkout charges it; a clinic without a custom price behaves exactly as before.

## Goals, non-goals, anti-goals

Goals: the three changes above; history of paid invoices per clinic on the clinic page; works with the existing webhook and checkout flow.

Non-goals:

- Setting up the live Stripe account. It is unfinished (US account); everything is built and tested in a sandbox (decided earlier).
- Discounts, coupons, other currencies (EUR only), trials, refunds and credit notes. A refund does not change the stored payment (my call, listed as a known gap).
- Invoicing or Verifactu compliance (still open in the billing design).
- Letting a custom-priced clinic switch plan itself in the Stripe portal.

Anti-goals (a failure even if it "works"):

- A clinic without a custom price must see no change at all: same Stripe call, same prices, same portal.
- A custom-priced clinic must never silently fall to the standard price (for example by switching plan in the portal).
- A price change must never charge anyone a surprise amount mid-period.

## Approaches

Per-clinic prices, three options (see the conversation):

- **A. Amounts stored in Voone, price sent to Stripe at checkout (chosen).** Simplest; can charge more or less than the default; nothing to manage in Stripe per clinic.
- B. A named Stripe price per clinic. Easier to find in the Stripe dashboard, but more Stripe objects and the portal still cannot switch plans.
- C. A discount per clinic. Keeps portal plan switching, but cannot charge more than the default and invoices show list price plus discount.

Payments: stored in Voone from webhooks (chosen over reading Stripe live per row: slow, rate limits).

## Design

### Data

- `ClinicBilling` gains `customMonthlyCents Int?` and `customYearlyCents Int?`. Null means "use the global price". Amounts are **before IVA** (decided by the existing design: both global prices are tax-exclusive, and the same 21% rate is added). Each interval is independent.
- New model `ClinicPayment`: `id`, `clinicId` (indexed with `paidAt`), `stripeInvoiceId` (unique), `invoiceNumber String?`, `amountPaidCents` (what the card was charged, IVA included), `taxCents`, `currency`, `paidAt`, `periodStart`, `periodEnd`, `hostedInvoiceUrl String?`.
- Only invoices with `amount_paid > 0` are stored (my call: a €0 invoice is not a payment).

### Recording payments

- `invoice.paid` is already received and normalised (it carries only customer and subscription ids today). The normalised event gains the invoice id, number, amount paid, tax, currency, paid-at time, period and hosted URL. The event service upserts a `ClinicPayment` by `stripeInvoiceId` in the same transaction that updates `ClinicBilling`, so a repeated webhook changes nothing.
- **The payment is recorded before the stale checks (my call).** The event service skips events older than `lastStripeEventAt` and invoices of a replaced subscription. A skipped invoice was still money collected, so the `ClinicPayment` upsert runs first, outside those checks (it is idempotent by `stripeInvoiceId`). The billing-state logic is left alone. The clinic is found by the Stripe customer id, so an invoice on a replaced subscription still counts for that clinic.
- A one-off script `scripts/backfill-clinic-payments.ts` lists each clinic's paid invoices from Stripe and upserts the same rows. Dry run by default; `--apply` writes. Safe to re-run.

### Admin API

- The admin clinics list payload gains `lastPayment: { paidAt, amountCents, currency } | null` (the newest `ClinicPayment`), computed for the page's clinics in one query, never one query per clinic.
- The clinic detail payload gains the billing prices (custom amounts and the effective amount for each interval) and the last 12 payments.
- New admin endpoint to set or clear a clinic's custom prices (`monthlyCents`, `yearlyCents`, each an integer number of cents or null; bounds to be set by the builder, e.g. €1 to €10,000). It follows the existing admin-route auth and any existing admin audit pattern.
- Only clinics that are not sandbox clinics are shown; sandbox twins have no billing.

### Checkout

- The checkout request uses `price_data` (currency `eur`, the same Stripe product as the global prices, `unit_amount`, `recurring.interval`) when the clinic has a custom amount for the chosen interval; otherwise the existing `price` id. The IVA tax rate, `default_tax_rates` and every other option stay identical.
- The Stripe product is read once from the global monthly price and cached (my call: no new environment variable).
- **Global amounts come from Stripe (my call).** The backend holds only Stripe price ids, and the frontend hardcodes 129 € / 1.290 € in `lib/billing.ts`. The backend reads `unit_amount` from the two global Stripe prices (cached for about ten minutes, next to the product) and exposes the global and effective amount per interval. The price editor and `/pago/[token]` use those, so what is shown cannot disagree with what is charged. The hardcoded table stays only as a fallback if Stripe cannot be reached.
- The custom amount is read when the clinic opens checkout, not frozen on the invite. The payment-link page (`/pago/[token]`) must show the clinic's effective prices, not the global ones.

### Customer portal

- A second portal configuration (new optional env `STRIPE_PORTAL_CONFIGURATION_CUSTOM`) has plan switching off: payment method, details, invoices and cancel only.
- A clinic with any custom amount opens that portal. If it is not configured, opening the portal for such a clinic fails with a clear error. It never falls back to the switching portal (anti-goal).
- A custom-priced clinic that wants to change plan asks an admin, who changes it by hand.

### Changing a price for a paying clinic

- Saving a custom price affects only future checkouts.
- A separate admin action "apply to current subscription" updates the subscription's price with the matching `price_data` (or back to the global price id when the custom amount is cleared), for the subscription's current interval, with `proration_behavior: "none"`: the new amount starts at the next renewal.

### Metrics

- `PlatformMetrics` gains a `revenue` block: collected this month and in total (excluding IVA, since IVA is not Voone's revenue; my call), number of clinics that have paid, and number of clinics currently past due. The Madrid calendar month, as the rest of the panel.
- `clinicsBreakdown` rows gain `lastPaymentAt` and `collectedTotalCents`.
- The existing figures (members, money, rewards, tiers with average spend, communications, referrals, reviews) are unchanged. Anything further the team wants is a follow-up.

### Frontend

- Clinics list (`clinics-list.tsx`): two columns, "Último pago" (date, empty state "Sin pagos") and "Importe" (€, IVA included, my call; the net amount is shown on the clinic page). The grid template changes; small screens stack as they do now.
- Clinic detail: a billing card with the price editor (monthly and yearly, with the global price shown as the default and a "Quitar precio propio" action), the apply-to-subscription action and the payment history.
- Métricas: a revenue section with the new figures, and the new breakdown columns.
- Copy in Spanish; money through the existing `formatCents`.

## Constraints

- Build and test in a Stripe sandbox only; no live Stripe change, no live variable change, no backfill against production without Hritik's go-ahead.
- Tests use the fake `BillingGateway`; `BillingGateway` gains a method to list a customer's paid invoices and one to update a subscription's price.
- DB tests use the local Postgres only.
- Backend deploys first, then the frontend (the frontend reads the new fields).

## Open items for Hritik

1. The Stripe dashboard link you sent (account VOONE DIGITAL SL, `acct_1TjCdl…`) is empty in both live and Sandbox: no products, no tax rate. The test prices in the billing design belong to a different Stripe account. Which Stripe account is the app's secret key for, in the environment where this will be tested?
   Until this is answered, the plan marks four things as unverified against real Stripe: `price_data` at checkout, the apply-to-subscription update, the second portal configuration and the backfill. The code is tested with the fake gateway either way.
2. The new portal configuration must be created in Stripe by hand (Stripe dashboard, Billing, Customer portal), like the first one.

## Left to the builder

Exact column and index names, endpoint paths, price bounds, error codes, query shape for "latest payment per clinic", the Stripe `price_data` call details, and test structure.
