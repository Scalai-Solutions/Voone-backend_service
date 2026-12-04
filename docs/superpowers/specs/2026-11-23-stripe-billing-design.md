# Stripe billing for clinics: design

Status: draft for Hritik's review. Nothing is built.
Scope: backend (`Voone-backend_service`) and frontend (`Voone-frontend_service`).

Marking: **(decided)** came from Hritik or Sergio. **(my call)** is mine and open to correction.

## Intent

Voone charges each clinic a fixed fee in advance, renewing automatically until the clinic cancels. This is the Netflix or Prime model. Today nothing collects money: a `Clinic` stores billing details (`billingName`, `billingTaxId`, `billingEmail`, address) and a `voonePlan` label, and nothing else.

Success means three things:

- A clinic pays once and then keeps being charged without anyone at Voone doing anything.
- A clinic whose payment fails is never cut off by surprise in front of its own clients.
- A programme cannot go live unless the clinic's first payment went through.

## The model

- **One plan (decided).** 129.00 € per month or 1,290.00 € per year (ten months for twelve), both **plus 21% IVA**, so the clinic is charged 156.09 € or 1,560.90 €.
- **One price per clinic (decided).** A clinic with several locations pays once. Billing belongs to the clinic, not to a location.
- **No limits (decided).** The 100, 150 and 300 active-card caps and the 8, 15 and 30 notification caps go away.
- **Voone is the seller (decided).** Voone's name and tax ID are on the invoice. Stripe is only the payment processor, not the merchant of record, so Stripe's "Managed Payments" (an extra 3.5%) stays off, and so do Stripe Tax and Connect.
- **First payment by card, later by SEPA (decided).** A card confirms in seconds, so the programme can start straight away. After that the clinic may switch to SEPA direct debit in the customer portal.
- **Failed renewal: 14 days of grace (my call, Hritik asked for a grace period, the length is mine).** Everything keeps working and the clinic sees a "payment failed" banner while Stripe retries. After grace, new sign-ups and visit recording are blocked until the clinic pays. The clinic's QR poster stays up, because a 404 on it would embarrass the clinic in front of its clients.
- **Entry (decided).** Two ways in, both ending at the same payment page.
  - The admin portal's onboarding wizard (exists today), whose last step hands the clinic a payment link.
  - An invite link sent by a Voone admin, for a new clinic (onboarding, then payment) or an existing one (payment only).
- **Existing live clinics (my call).** Sapphira and any other live clinic are not touched until the admin sets a billing start date for that clinic. Before that date nothing changes. From that date the normal rule applies, with the grace period counted from it.

## Goals, non-goals, anti-goals

Goals:

- Recurring card and SEPA billing, with invoices and receipts emailed by Stripe.
- Webhooks as the only way billing state changes.
- An admin view of every clinic's billing state, and a payment link the admin can send.
- A clinic view with a banner when payment is due and a button to Stripe's customer portal.

Non-goals for this version:

- Clinics charging their own patients (Connect, Bizum).
- Free trials, discount codes, usage billing, seat billing.
- Our own dunning emails (Stripe's failed-payment emails are used).
- A public self-serve sign-up page (invite links only).
- Spanish e-invoicing beyond what Stripe's invoices give (see Open risks).

Anti-goals, any of which makes this a failure even if it technically works:

- A programme live without a successful payment.
- A clinic charged the wrong amount, or twice.
- A clinic switched off at once on a failed payment.
- A lost or double-processed webhook leaving the database disagreeing with Stripe.
- Existing clinics switched off by the rollout.

## How it works

### Stripe objects (sandbox first, live later)

- One Product, "Voone", with two recurring EUR prices: monthly 129.00 and yearly 1,290.00, both tax-exclusive.
- One fixed 21% IVA tax rate (`txr_…`), applied to every subscription. Every clinic is in Spain, so this is simpler than Stripe Tax.
- Customer portal configured: update payment method, update email, address and tax ID, invoice history, cancel at period end, switch between the two prices, no pause.
- Smart Retries over about 14 days. Final action: leave the subscription past due, not cancel.
- Checkout asks for billing address, business name and tax ID (CIF), and offers card only on the first payment.

Created in the sandbox `Voone sandbox` (`acct_1Uf1vHEIGOQOH4S1`) on 2026-11-24. These ids are not secret; live mode gets its own set.

- Product `prod_VgavkWakJykBtD`
- Monthly price `price_1UfDk4EIGOQOH4S1ZpzvIcjS` (129.00 EUR, tax-exclusive)
- Yearly price `price_1UfDk5EIGOQOH4S14nieDmVe` (1,290.00 EUR, tax-exclusive)
- Portal configuration `bpc_1UfDkPEIGOQOH4S1dHoSjBp5`, passed explicitly when creating portal sessions
- Still to create by hand: the 21% IVA tax rate (`txr_…`)

### Data (backend)

A new `ClinicBilling` record, one per clinic, kept apart from `Clinic` so billing churn never touches the clinic row:

| Field                                      | Meaning                                                                                        |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| `clinicId`                                 | Unique.                                                                                        |
| `stripeCustomerId`, `stripeSubscriptionId` | Stripe's ids.                                                                                  |
| `status`                                   | `NONE`, `ACTIVE`, `PAST_DUE`, `CANCELED`.                                                      |
| `interval`                                 | `MONTH` or `YEAR`.                                                                             |
| `currentPeriodEnd`                         | Paid up to this moment.                                                                        |
| `pastDueSince`                             | Set by the first failed renewal charge, cleared by a paid invoice. Grace is 14 days from here. |
| `billingStartsAt`                          | Admin-set date for an existing clinic. Null for a clinic that must pay before it goes live.    |
| `lastStripeEventAt`                        | Orders events, so an old event never overwrites a newer state.                                 |

Plus a `StripeEvent` table (Stripe event id, unique, with received and processed times) so a redelivered webhook is a no-op, and a `BillingInvite` table (hashed token, clinic, expiry, used-at, whether it includes onboarding).

`voonePlan` stays in the schema for now, but nothing reads it for limits. Dropping the column is a later clean-up, not part of this work.

### One rule decides access

A pure function `billingAccess(billing, now)` returns `{ allowed, banner }`. Everything else asks it; nothing else decides.

- `allowed` is true while: status is `ACTIVE`; or `PAST_DUE` and `now < pastDueSince + 14 days`; or the clinic has `billingStartsAt` in the future; or `billingStartsAt` has passed and the 14-day grace from that date has not.
- `banner` is `none`, `payment_failed` (with the date access stops), or `payment_required`.

### Backend surface

- `POST /admin/clinics/:clinicId/billing/invites`: admin only. Creates an invite and returns the link.
- `GET /billing/invites/:token`: public. Creates a Checkout Session for that clinic and returns its URL. It exposes no clinic data. The link expires and can be re-sent.
- `POST /clinics/:slug/billing/portal`: clinic owner only. Returns a customer portal session URL, with the dashboard as the return address.
- `GET /clinics/:slug/billing`: status and banner for the dashboard.
- `POST /webhooks/stripe`: raw body, signature checked, no auth. Handles `checkout.session.completed`, `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.paid`, `invoice.payment_failed`. Each event is stored first and applied once.
- Stripe sits behind a small `BillingGateway` interface (create checkout, create portal session, read subscription), so tests use a fake and never call Stripe.
- Configuration: `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_MONTHLY`, `STRIPE_PRICE_YEARLY`, `STRIPE_TAX_RATE_ES_21`. All optional in env parsing, so a deploy without them runs with billing off, like the wallet providers do.

### Where access is enforced

- **Activation:** publishing a clinic's first programme (`OnboardingService.publish`, draft to ACTIVO) is refused with a Spanish message unless billing is `ACTIVE` or the clinic has a `billingStartsAt`. Payment unlocks the "Activar" button; it does not publish by itself (my call, so the team still reviews the programme before it goes live).
- **After grace:** member sign-up and visit recording (`VisitService.record`, the member creation paths) refuse with a clear 402-style message when `billingAccess` says no. Reads, the dashboard, the QR poster and wallet passes keep working. Points already earned are never touched.
- **Admin `isActive`:** unchanged. It stays a manual switch, separate from billing.

### Frontend surface

- Admin clinic page: a billing panel showing status, period end and interval, a "Enviar enlace de pago" button that copies the invite link, and a field for the billing start date of an existing clinic.
- Clinic dashboard: a banner from `GET /clinics/:slug/billing`, and a "Gestionar facturación" button that opens the customer portal.
- A public payment page at `/pago/[token]` that forwards to Stripe Checkout, plus success and cancelled pages.
- The landing pricing section is already removed. When it returns it shows one card, 129 € per month plus IVA, and drops "por sede".

### Testing

- `billingAccess` is a table of pure cases: each status, both sides of the grace boundary, the existing-clinic start date.
- The webhook handler is tested with a fake gateway and real database rows: out-of-order events, a redelivered event, a payment failing and then succeeding, a cancelled subscription, a bad signature.
- Activation and visit refusal are tested through the existing route and service tests.
- One end-to-end pass in the Stripe sandbox, using the Stripe CLI to forward webhooks and Stripe's test cards, before any live key is used.

## Open risks and things only Hritik can settle

1. **Invoicing and Verifactu.** Hritik said "Voone generates the invoices". I read that as Stripe's invoices carrying Voone's legal name, tax ID and address, not a separate invoicing system. I have not checked whether Stripe's invoices satisfy Spain's Verifactu rules or when they start applying to Voone. This needs checking with Voone's accountant before the first live invoice, and may need a Spanish invoicing add-on.
2. **Card first, SEPA later must be proven in the sandbox.** A subscription started with card only might not allow the customer portal to add SEPA. If so, the subscription must be created allowing both, with card as the first-payment default. Test this first.
3. **A billing contract.** The portal's terms link currently points at `/aviso-legal`. A proper terms-of-service for clinics paying Voone does not exist yet and is needed before going live.
4. **Notification quota.** `planQuota` in `admin-clinics.route.ts` sets a monthly notification allowance from the plan. I have not yet confirmed whether anything blocks sending when it is reached. If it does, it is lifted for every clinic.
5. **Existing clinics.** Which clinics are live today, and the billing start date for each.
6. **Canary Islands, Ceuta, Melilla.** No IVA applies there. Ignored unless a clinic is located there.

## What Hritik provides

- The monthly and yearly `price_…` ids.
- A 21% IVA tax rate in Stripe (Billing, Tax rates), and its `txr_…` id. Not yet created.
- Voone's legal name, tax ID and address in Stripe's invoice settings.
- A restricted sandbox API key and the webhook signing secret, entered straight into Railway, never pasted in chat.
- The live Stripe activation (identity checks) and, after deploy, the live webhook endpoint registered in Stripe.

## Left to the builder

File layout, exact field types, migration naming, the wording of the Spanish messages beyond what is quoted above, and the visual design of the banner and payment pages, following the existing dashboard style.
