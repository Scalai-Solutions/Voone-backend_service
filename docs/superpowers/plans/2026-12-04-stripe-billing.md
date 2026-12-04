# Stripe billing for clinics: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans (inline). Steps use checkbox syntax.

**Goal:** Clinics pay 129 €/month or 1,290 €/year plus 21% IVA through Stripe; billing state changes only through webhooks; a first programme cannot go live unpaid; after a 14-day grace new sign-ups and visits stop.

**Architecture:** Ports and adapters. A pure `billingAccess` rule decides access. A `BillingGateway` port hides Stripe (real adapter normalises Stripe objects and webhook events; tests use a fake). A `BillingEventService` applies normalised events idempotently in one transaction. A `BillingGuard` is injected (optionally) into the services that enforce, so every existing test and a deploy with no Stripe variables behave exactly as today.

**Tech stack:** Express, Prisma/Postgres, Vitest, `stripe` npm package, Next.js frontend.

**Spec:** `docs/superpowers/specs/2026-11-23-stripe-billing-design.md`

## Global constraints

- Billing is **off** unless `STRIPE_SECRET_KEY` is set. Off means no route mounted that needs Stripe (they answer 503), and the guard allows everything.
- Only sandbox keys are used until the user connects the live account and confirms. No live write from code or from the Stripe tools without the user's go-ahead.
- Secrets (`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`) are `preserve()` in `.railway/railway.ts`, never pasted in chat or committed. Price and tax-rate ids are not secret but are still set per environment.
- Migrations are additive hand-written SQL, `prisma/migrations/<timestamp>_snake/migration.sql`.
- Spanish user-facing messages. Errors use `AppError` subclasses; add `BillingRequiredError` (402, exposed).
- Gate every commit on `npx eslint . --max-warnings=0`, `npx tsc --noEmit` and the touched tests. Tests run against local Postgres: `DATABASE_URL=postgresql://voone:voone@localhost:5432/voone?schema=public npx vitest run <file>`.
- Existing clinics must never be switched off by the rollout.

## Rulings made while planning (spec is authority; these fill its gaps)

1. **Legacy clinics.** `billingAccess` takes `{hasLiveProgramme}`. A clinic with no `ClinicBilling` row (or status `NONE` and no `billingStartsAt`) that already has a live programme is allowed with banner `none`, indefinitely, until an admin sets `billingStartsAt`. Without this the first deploy would block every live clinic. Cost if wrong: a legacy clinic keeps working unbilled until someone sets its date.
2. **First publish.** Allowed if billing is off, or the clinic has a live programme already, or status is `ACTIVE`, or `billingStartsAt` is set (any date). Otherwise `BillingRequiredError`.
3. **Event atomicity.** The `StripeEvent` insert, the state change and `processedAt` happen in one transaction. A unique violation on the event id is a no-op (redelivery). A failure rolls everything back so Stripe retries. This replaces "store first, apply once" with the same guarantee and no half-applied rows.
4. **Ordering.** An event whose `createdAt` is older than `lastStripeEventAt` is recorded and ignored.
5. **Stripe API shape drift.** `current_period_end` and an invoice's subscription id moved in newer API versions; the adapter reads both places.
6. **Past-due start.** `invoice.payment_failed` sets `pastDueSince` to the event time if null; `invoice.paid` clears it.
7. **Notification quota.** Nothing blocks sending at the allowance (survey), so no code change.
8. **Wizard order.** Programme publishing is step 1 of the wizard, before payment. The admin sends the payment link first (admin clinic page panel); the wizard shows a "Pago" check on the activate step. Publishing without payment returns the Spanish message below.

## Files

Backend create: `src/modules/billing/{billing-access.ts, billing.types.ts, billing.errors.ts, billing.gateway.ts, stripe.gateway.ts, billing-event.service.ts, billing.service.ts, billing.guard.ts}`, `src/routes/v1/{billing.route.ts, stripe-webhook.route.ts}`, `prisma/migrations/20261204120000_clinic_billing/migration.sql`, tests under `tests/billing/` (`billing-access.test.ts`, `stripe-gateway.test.ts`, `billing-event.service.test.ts`, `billing.service.test.ts`, `billing.route.test.ts`, `billing-enforcement.test.ts`, `fake-gateway.ts`).
Backend modify: `prisma/schema.prisma`, `src/config/env.ts`, `src/app.ts`, `src/routes/v1/index.ts`, `src/modules/onboarding/onboarding.service.ts` (publish), `src/modules/onboarding/visit.service.ts` (record), `src/modules/members/membership.service.ts` and `src/routes/v1/members.route.ts` (sign-up, staff pass), `.railway/railway.ts`, `.env.example`, `package.json`.
Frontend: admin billing panel, dashboard banner, `/pago/[token]` plus success and cancelled pages, dedicated proxy handlers, `lib/api-client.ts` additions.

## Tasks

### Task 1: Schema, migration, config, dependency

- Add enums `BillingStatus {NONE ACTIVE PAST_DUE CANCELED}`, `BillingInterval {MONTH YEAR}`; models `ClinicBilling` (unique `clinicId`, `stripeCustomerId?` unique, `stripeSubscriptionId?` unique, `status @default(NONE)`, `interval?`, `currentPeriodEnd?`, `pastDueSince?`, `billingStartsAt?`, `lastStripeEventAt?`, timestamps), `StripeEvent` (`id` = Stripe event id as primary key, `type`, `receivedAt`, `processedAt?`), `BillingInvite` (`id uuid`, `clinicId`, `tokenHash` unique, `expiresAt`, `usedAt?`, `includesOnboarding`, `createdAt`), FK cascade to `Clinic`.
- Hand-write the migration SQL; apply with `prisma migrate deploy` on local DB; `prisma generate`.
- `env.ts`: five optional vars through `blankIsUnset`; export `billingConfigured` helper (secret key + webhook secret + both prices + tax rate all present).
- `npm i stripe` (pin exact version). `.railway/railway.ts`: `preserve()` for the two secrets, plain declared vars for the three ids (empty until set); `.env.example` entries.
- Test: a migration smoke test in `tests/billing/schema.test.ts` creating a clinic, a `ClinicBilling`, rejecting a second row for the same clinic and a duplicate event id.

### Task 2: `billingAccess` (pure)

Signature: `billingAccess(billing: BillingSnapshot | null, now: Date, opts: {hasLiveProgramme: boolean}): {allowed: boolean; banner: {kind: "none"} | {kind: "payment_failed"; accessUntil: Date} | {kind: "payment_required"}}`. `GRACE_DAYS = 14`.
Table tests: each status; `PAST_DUE` both sides of the boundary (13d23h allowed, 14d0h not); future `billingStartsAt` allowed; passed start inside and beyond grace; legacy clinic with live programme and no row allowed; same clinic with `CANCELED` not allowed; `ACTIVE` with null `currentPeriodEnd` allowed; no row and no live programme not allowed. Also `canPublishFirstProgramme(billing, opts)` per ruling 2.

### Task 3: Gateway port and Stripe adapter

- `BillingGateway { createCheckout({clinicId, inviteId, customerEmail?, interval, successUrl, cancelUrl}): Promise<{url}>; createPortalSession({customerId, returnUrl}): Promise<{url}>; getSubscription(id): Promise<SubscriptionSnapshot>; verifyWebhook(rawBody: Buffer, signature: string): BillingEvent }`. `BillingEvent` is the normalised union from the architecture notes; throws `BillingSignatureError` on a bad signature.
- `StripeGateway` implements it: Checkout `mode: "subscription"`, `payment_method_types: ["card"]` first, the interval's price, `line_items[].tax_rates: [STRIPE_TAX_RATE_ES_21]`, `billing_address_collection: "required"`, `tax_id_collection.enabled`, `customer_update` for name and address, `client_reference_id` = clinic id, metadata `{clinicId, inviteId}` on session and `subscription_data`; portal session with the explicit configuration id.
- Tests with no network: `verifyWebhook` against Stripe's own `webhooks.generateTestHeaderString` (good signature, bad signature, stale timestamp), normalisation of fixture payloads for each of the five event types in both API shapes; `createCheckout` with an injected fake Stripe client asserting the exact parameters (prices, tax rate, card only, metadata).

### Task 4: `BillingEventService.apply(event)`

Per rulings 3 to 6. Resolves the clinic from event `clinicId` or `ClinicBilling.stripeCustomerId`. Marks the invite `usedAt` on checkout completion.
Tests (real DB, fake gateway): checkout completion creates the billing row ACTIVE; redelivered event is a no-op; an older event after a newer one is ignored; payment failed then paid clears `pastDueSince`; subscription deleted becomes CANCELED; an event for an unknown clinic is stored and ignored (200, logged); a throwing apply leaves no `StripeEvent` row.

### Task 5: `BillingService` and `BillingGuard`

- `BillingService`: `createInvite(clinicId, {includesOnboarding})` returns `{url, expiresAt}` (token 32 random bytes base64url, sha256 stored, 14-day expiry); `checkoutForInvite(token, interval)`; `portalFor(slug)`; `statusFor(clinicId)` returns status, interval, `currentPeriodEnd`, banner; `setBillingStartsAt(clinicId, date|null)`.
- `BillingGuard { assertCanPublishFirstProgramme(clinicId); assertCanOperate(clinicId) }` built from prisma, `enabled`, a clock. `BillingRequiredError` messages in Spanish.
- Tests: invite expiry, used and unknown tokens answer the same neutral 404; an already-active clinic gets 409; guard allows everything when disabled; guard decisions follow `billingAccess`.

### Task 6: Routes and wiring

- `billing.route.ts`: `POST /admin/clinics/:clinicId/billing/invites` and `PATCH /admin/clinics/:clinicId/billing` (start date), both requiring `x-actor-role: voone_admin` and the production-safe staff key; `GET /billing/invites/:token` with `createFixedWindowLimiter`; `GET /clinics/:slug/billing`; `POST /clinics/:slug/billing/portal` owner only (`x-voone-role`).
- `stripe-webhook.route.ts`: mounted in `app.ts` before `express.json()` with `express.raw({type: "application/json"})`, no limiter or edge guard, 400 on a bad signature, 200 on duplicate or ignored, 500 on failure.
- Billing off: those routes answer 503 `BILLING_NOT_CONFIGURED`; `GET /clinics/:slug/billing` still answers `banner: none`.
- Tests mount the router factories like `tests/wallet/google-callback.test.ts`, including a signed raw-body webhook through the real `StripeGateway` with a test secret and a stubbed Stripe client.

### Task 7: Enforcement

Optional `billingGuard` dependency, default none.

- `OnboardingService.publish`: before the `$transaction` update, only when this is the clinic's first programme: `assertCanPublishFirstProgramme`. Message: "Para activar el programa, el centro debe completar primero el pago. Envía el enlace de pago desde la ficha del centro."
- `VisitService.record`, `MembershipService.signUpMember` and the staff pass creation: `assertCanOperate` first. A replay of an already-recorded visit and re-scans of existing members are exempt. Message: "El pago de este centro está pendiente. Hasta que se regularice no se pueden registrar nuevas altas ni visitas."
- Tests: with a guard that refuses, each path answers 402 with the message and writes nothing; with the real guard and rows: legacy clinic untouched, unpaid new clinic refused at publish, past-due in grace allowed, after grace refused, reads and QR unaffected.
- Run the full backend suite before the PR.

### Task 8: Frontend

Read `node_modules/next/dist/docs/` first (AGENTS.md warns of breaking changes).

- Admin clinic page: a billing panel (status, period end, interval, "Enviar enlace de pago" copying the link, billing start date field). Name components so they do not clash with the existing invoicing-details `BillingStep`.
- Dashboard: banner from `GET /clinics/:slug/billing` above `{children}` in the shell, and "Gestionar facturación" button for the owner only (literal `session.role === "owner"`).
- Public `/pago/[token]` (calls a new `apiFetch`-based function, redirects to Stripe), `/pago/exito`, `/pago/cancelado`; interval choice monthly or yearly with the plus-IVA prices.
- Dedicated Next proxy handlers (not the generic allowlist) for admin invite, start date, status and portal. `eslint`, `tsc`, tests.

### Task 9: Sandbox end-to-end (user steps flagged)

Needs the sandbox webhook secret and a restricted sandbox key set by the user in their own terminal, plus the IVA `txr_` id. Using the Stripe CLI forward webhooks to a local backend; run: card checkout; failing card then success; portal switch to yearly; cancel at period end. Prove open risk 2 (card first, SEPA later) and write the result into the spec. Live mode only after the user confirms.

## Review focus

- Event handler idempotent under concurrent duplicate delivery (two requests at once).
- A clinic with a live programme and no billing row never refused.
- Raw body untouched by `express.json()` (route order test through `buildApp` shape, not only the router).
- `STRIPE_*` unset: boot, existing tests and all routes unchanged.
- No price, secret or clinic data in any public invite response.
