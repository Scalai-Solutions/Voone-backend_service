# Clinic payments, per-clinic prices and platform revenue Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Admins see each clinic's last payment date and amount, can set a custom monthly/yearly price per clinic, and see platform revenue in the metrics panel.

**Architecture:** Paid invoices from Stripe's `invoice.paid` webhook are stored in a new `ClinicPayment` table (plus a re-runnable backfill script) and read by the admin clinics payload and the metrics service. Custom amounts live on `ClinicBilling`; checkout sends them to Stripe as `price_data` on the global product, and custom-priced clinics use a second customer-portal configuration without plan switching. The frontend adds two list columns, a price editor and payment history on the clinic page, a revenue section in Métricas, and effective prices on the payment page.

**Tech Stack:** Backend: Express, Prisma/Postgres, vitest, Stripe SDK. Frontend: Next.js 16, `node --test` for `src/lib/*.test.ts`.

**Spec:** `docs/superpowers/specs/2026-12-29-clinic-payments-and-prices-design.md` (backend repo, committed on branch `docs/clinic-payments-and-prices`).

## Global Constraints

- Backend work happens in `/Users/weekend/Voone/loyalty/Voone-backend_service` on branch `docs/clinic-payments-and-prices` (already holds the spec); frontend work in `/Users/weekend/Voone/loyalty/Voone-frontend_service` on a new branch `feat/clinic-payments-and-prices` cut from `origin/main`. Never commit `AGENTS.md` or `next-env.d.ts` edits made by `next dev`/`next build`.
- DB tests: `DATABASE_URL='postgresql://weekend@localhost:5432/voone?schema=public'` (local Postgres). The `.env` DATABASE_URL is remote Supabase: never use it. Never read the production database. Never run `railway deploy`, change live Railway variables, or run the backfill against production without Hritik's go-ahead.
- Tests use `FakeGateway` (`tests/billing/fake-gateway.ts`); no test calls Stripe. Nothing in this plan creates or changes anything in a real Stripe account.
- Amounts are integer cents, EUR only. A custom amount is before IVA (the existing 21% tax rate is added as today). `ClinicPayment.amountPaidCents` includes IVA; `taxCents` is the IVA part; net = `amountPaidCents - taxCents`.
- Only invoices with `amount_paid > 0` become a `ClinicPayment`.
- A clinic with no custom amount must hit Stripe with exactly today's checkout parameters (a `price` id, no `price_data`) and today's portal.
- Sandbox clinics (`isSandbox: true`) never show payments or revenue.
- Spanish UI copy. Money through `formatCents` (`@/lib/money`).
- Every commit message ends with `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`.
- Backend gates before the end: `npm run lint`, `npm run typecheck`, `npm run build`, `npm test` (serial, local DB). Frontend: `npm run lint` (one known warning in `password-setup-form.tsx`), `npx tsc --noEmit` (known `/opina` PageProps/LayoutProps errors only), `npm test`, `npm run build`.
- Deploy order: backend, then frontend.

## Review Focus

Failure modes the tasks' main tests do not exercise on their own; each is pinned by a named test in the owning task.

1. `invoice.paid` arriving before `checkout.completed` (no stored customer id yet): the payment is still recorded, the clinic found through the subscription's `clinicId` metadata. (Task 3)
2. The same invoice delivered twice, or also found by the backfill: exactly one row. (Tasks 3, 8)
3. A custom-priced clinic must never open the plan-switching portal, and a missing custom portal configuration is an error, not a fallback. (Task 4)
4. Clearing a custom price must send the global price id back to Stripe for a live subscription, and "apply" never prorates. (Tasks 2, 4)
5. The clinics list adds the last payment with one query for the page, not one per clinic. (Task 6)
6. Stripe unreachable: the admin price view and the payment page degrade (fallback amounts), and a clinic with no custom price can still check out. (Tasks 4, 11)

---

## Backend

### Task 1: Schema — custom amounts and `ClinicPayment`

**Files:**

- Modify: `prisma/schema.prisma` (`ClinicBilling`, `Clinic`, new model)
- Create: `prisma/migrations/20261229180000_clinic_payments_and_prices/migration.sql` (generate with `npx prisma migrate dev --name clinic_payments_and_prices` against the local DB, then rename to this timestamp if needed)
- Test: `tests/billing/schema.test.ts` (extend)

**Interfaces:**

- Produces: `ClinicBilling.customMonthlyCents Int?`, `ClinicBilling.customYearlyCents Int?`; model `ClinicPayment { id String @id @default(uuid()); clinicId String; clinic Clinic @relation(onDelete: Cascade); stripeInvoiceId String @unique; invoiceNumber String?; amountPaidCents Int; taxCents Int; currency String @default("eur"); paidAt DateTime; periodStart DateTime?; periodEnd DateTime?; hostedInvoiceUrl String?; createdAt DateTime @default(now()); @@index([clinicId, paidAt]); @@index([paidAt]) }`; `Clinic.payments ClinicPayment[]`.

- [ ] **Step 1: Write the failing tests** in `tests/billing/schema.test.ts`: `"a ClinicPayment is unique by stripeInvoiceId"` (second create with the same id rejects with P2002), `"deleting a clinic deletes its payments"`, `"custom amounts default to null"`.
- [ ] **Step 2: Run** `DATABASE_URL=… npx vitest run tests/billing/schema.test.ts`. Expected: FAIL (fields/model missing).
- [ ] **Step 3: Edit the schema and create the migration** per Interfaces. Run `npx prisma generate`.
- [ ] **Step 4: Run** the same test. Expected: PASS.
- [ ] **Step 5: Commit** `feat(billing): ClinicPayment table and per-clinic custom amounts`.

### Task 2: Stripe gateway — checkout `price_data`, portal choice, invoices, global prices, subscription price

**Files:**

- Modify: `src/modules/billing/billing.types.ts`, `billing.gateway.ts`, `billing.config.ts`, `stripe.gateway.ts`, `billing.errors.ts`
- Modify: `tests/billing/fake-gateway.ts`
- Test: `tests/billing/stripe-gateway.test.ts` (extend)

**Interfaces:**

- Produces in `billing.types.ts`:
  - `PaidInvoice { invoiceId: string; number: string | null; amountPaidCents: number; taxCents: number; currency: string; paidAt: Date; periodStart: Date | null; periodEnd: Date | null; hostedInvoiceUrl: string | null }`
  - the `invoice.paid` variant of `BillingEvent` gains `invoice: PaidInvoice | null` (null when `amount_paid` is 0)
  - `CreateCheckoutInput.customAmountCents?: number`; `CreatePortalInput.allowPlanSwitch: boolean`
  - `GlobalPrices { productId: string; amountCents: Record<BillingInterval, number> }`
- Produces on `BillingGateway` (and `FakeGateway`, which records calls and returns test-set values): `listPaidInvoices(customerId: string): Promise<Array<PaidInvoice & { subscriptionId: string | null }>>`, `getGlobalPrices(): Promise<GlobalPrices>`, `updateSubscriptionPrice(input: { subscriptionId: string; interval: BillingInterval; amountCents: number | null }): Promise<void>`.
- Produces in `billing.config.ts`: env `STRIPE_PORTAL_CONFIGURATION_CUSTOM` (optional) → `BillingSettings.portalConfigurationCustomId?: string`. In `billing.errors.ts`: `PortalNotConfiguredError` (503-class, Spanish message "El portal de facturación para precios personalizados no está configurado.").
- `StripeApi` gains `prices.retrieve(id)`, `invoices.list(params)`, `subscriptions.update(id, params)`.

- [ ] **Step 1: Write failing tests** in `tests/billing/stripe-gateway.test.ts` with a recording fake `StripeApi`:
  - `"checkout without a custom amount sends the global price id and no price_data"` (assert `line_items[0]` has `price` equal to the interval's id and no `price_data`; all other params as in the existing checkout test).
  - `"checkout with a custom amount sends price_data on the global product"` (assert `price_data` = `{ currency: "eur", product: <productId from the global price>, unit_amount: <cents>, recurring: { interval: "month" } }`, `tax_rates` still `[taxRateId]`, no `price`).
  - `"portal uses the standard configuration when plan switching is allowed"`, `"portal uses the custom configuration when plan switching is not allowed"`, `"portal throws PortalNotConfiguredError when plan switching is off and no custom configuration is set"`.
  - `"invoice.paid carries the invoice details"` (raw invoice: `id`, `number`, `amount_paid`, `tax` or `total_taxes[].amount`, `currency`, `status_transitions.paid_at`, `period_start/end` or the first line's period, `hosted_invoice_url`) and `"invoice.paid with amount_paid 0 has invoice null"`.
  - `"getGlobalPrices reads unit_amount and product of both prices"`.
  - `"updateSubscriptionPrice with an amount sends price_data and proration_behavior none; with null sends the global price id"` (the call retrieves the subscription's first item id first; both pass `proration_behavior: "none"`).
  - `"listPaidInvoices pages through status paid invoices"`.
- [ ] **Step 2: Run** `npx vitest run tests/billing/stripe-gateway.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** in `stripe.gateway.ts` per Interfaces. Keep the existing non-custom checkout object byte-identical (add `price_data` only in the custom branch). Read the invoice's tax from whichever of `total_taxes` / `tax` the Stripe API version returns, as the existing code does for subscription periods (both read, one wins). `getGlobalPrices` is uncached here (caching is the service's job, Task 4). Update `FakeGateway`.
- [ ] **Step 4: Run** the file and then `npx vitest run tests/billing`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(billing): gateway custom price_data, custom portal, paid invoices`.

### Task 3: Record payments from `invoice.paid`

**Files:**

- Create: `src/modules/billing/clinic-payment.ts`
- Modify: `src/modules/billing/billing-event.service.ts`
- Test: `tests/billing/billing-event.service.test.ts` (extend)

**Interfaces:**

- Consumes: `PaidInvoice`, the `invoice.paid` event's `invoice` (Task 2).
- Produces: `recordClinicPayment(db: Pick<Prisma.TransactionClient, "clinicPayment">, clinicId: string, invoice: PaidInvoice): Promise<void>`, an upsert by `stripeInvoiceId` (update leaves the row unchanged except filling null fields). Used again by Task 8.

- [ ] **Step 1: Write failing tests:**
  - `"invoice.paid stores a ClinicPayment"` (clinic with `ClinicBilling.stripeCustomerId`; row has amount, tax, paidAt, number).
  - `"the same invoice twice stores one row"` (two events with different event ids, same invoice id).
  - `"an invoice with amount 0 stores nothing"`.
  - `"invoice.paid before checkout.completed still records the payment"` (no stored customer id; the fake subscription's `clinicId` identifies the clinic).
  - `"a payment is recorded even when the billing state change is stale"` (event older than `lastStripeEventAt`; and an invoice of a replaced subscription: result is `"stale"` but the row exists).
  - `"an unmatched invoice stores nothing"`.
- [ ] **Step 2: Run** `npx vitest run tests/billing/billing-event.service.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `recordClinicPayment`, and in `apply()` call it right after the clinic is resolved and before the `lastStripeEventAt` stale check, only for `event.type === "invoice.paid" && event.invoice`. The existing return values and state logic are unchanged.
- [ ] **Step 4: Run** the file, then `npx vitest run tests/billing`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(billing): store every paid invoice as a ClinicPayment`.

### Task 4: Billing service — custom prices, checkout, portal, apply

**Files:**

- Modify: `src/modules/billing/billing.service.ts`, `billing.errors.ts`
- Test: `tests/billing/billing.service.test.ts` (extend)

**Interfaces:**

- Consumes: gateway methods and `GlobalPrices` (Task 2).
- Produces on `BillingService`:
  - `effectivePrices(clinicId: string): Promise<PriceView>` where `PriceView = Record<BillingInterval, { globalCents: number | null; customCents: number | null; effectiveCents: number | null }>` (a `null` global/effective means Stripe could not be read and there is no custom amount).
  - `setCustomPrices(clinicId: string, input: { monthlyCents?: number | null; yearlyCents?: number | null }): Promise<PriceView>`; `undefined` leaves a field, `null` clears it; upserts the `ClinicBilling` row.
  - `invitePrices(token: string): Promise<Record<BillingInterval, number | null>>` (effective base cents for the invite's clinic; throws `InviteNotFoundError` like `checkoutForInvite`).
  - `applyPriceToSubscription(clinicId: string): Promise<void>`; throws `NoSubscriptionError` without an ACTIVE or PAST_DUE subscription.
  - `adminView(clinicId: string): Promise<{ prices: PriceView; payments: Array<{ invoiceNumber: string | null; amountPaidCents: number; taxCents: number; currency: string; paidAt: Date; hostedInvoiceUrl: string | null }> }>` (last 12 payments, newest first).
- Global prices are read through `gateway.getGlobalPrices()` and cached in the service for 10 minutes using the injected `now`; a failed read is not cached.

- [ ] **Step 1: Write failing tests:**
  - `"checkout passes customAmountCents for the chosen interval when set"` and `"checkout passes none when only the other interval is custom"`.
  - `"a clinic with no custom amount checks out with no customAmountCents"` (and Stripe unreachable for `getGlobalPrices` does not block it).
  - `"portal allows plan switching only for a clinic with no custom amount"` (`allowPlanSwitch` false when either amount is set).
  - `"setCustomPrices sets, leaves and clears fields independently"`.
  - `"effectivePrices falls back to custom-only when Stripe cannot be read"` (global null, effective = custom or null).
  - `"applyPriceToSubscription sends the custom amount for the subscription's interval"`, `"…sends null (global price id) after the custom amount is cleared"`, `"…throws NoSubscriptionError without a subscription"`.
  - `"invitePrices returns effective amounts and rejects an unknown token"`.
  - `"adminView lists the last 12 payments newest first"`.
- [ ] **Step 2: Run** `npx vitest run tests/billing/billing.service.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** per Interfaces. `portalFor` sets `allowPlanSwitch: customMonthlyCents == null && customYearlyCents == null`; a thrown `PortalNotConfiguredError` propagates.
- [ ] **Step 4: Run** the file, then `npx vitest run tests/billing`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(billing): per-clinic custom prices in checkout, portal and subscription`.

### Task 5: Billing routes — admin prices, apply, public invite prices, admin view

**Files:**

- Modify: `src/routes/v1/billing.route.ts`, `src/routes/v1/index.ts` only if wiring needs it
- Test: `tests/billing/billing.route.test.ts` (extend)

**Interfaces:**

- Consumes: Task 4's service methods.
- Produces routes (all admin routes: staff key + `requireAdmin`, clinic exists, `assertNotSandbox`, 503 when billing is off):
  - `PATCH /admin/clinics/:clinicId/billing/prices`, body zod `{ monthlyCents: int 100..1000000 | null (optional), yearlyCents: same }`, at least one field; 200 → `PriceView`; 422 `INVALID_BODY` otherwise.
  - `POST /admin/clinics/:clinicId/billing/prices/apply` → `{ ok: true }`; `NoSubscriptionError` maps as in the existing portal route.
  - `GET /admin/clinics/:clinicId/billing` response gains `prices` and `payments` (from `adminView`) beside the existing fields; with billing off it stays `BILLING_OFF`.
  - `GET /billing/invites/:token/prices` (public, `inviteLimiter`) → `{ MONTH: number | null, YEAR: number | null }`; unknown/expired/used token → the same 404 as checkout.

- [ ] **Step 1: Write failing tests** in `tests/billing/billing.route.test.ts`: `"PATCH prices rejects non-admins"`, `"PATCH prices validates bounds and an empty body"`, `"PATCH prices stores and clears amounts"`, `"PATCH prices on a sandbox clinic is blocked"`, `"POST apply calls the gateway once and returns ok"`, `"GET admin billing includes prices and payments"`, `"GET invite prices returns effective amounts and 404s for a bad token"`, `"billing off answers 503 on the new admin routes"`.
- [ ] **Step 2: Run** `npx vitest run tests/billing/billing.route.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the routes in `createBillingRouter`, reusing the file's `requireAdmin`, `serviceOrThrow` and not-found handling.
- [ ] **Step 4: Run** the file, then `npx vitest run tests/billing`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(billing): admin price routes and public invite prices`.

### Task 6: Admin clinics payload — `lastPayment`

**Files:**

- Modify: `src/routes/v1/admin-clinics.route.ts` (the list and detail responses; `toAdminClinicSummary` or the handlers that call it)
- Test: create `tests/admin/clinic-last-payment.test.ts` (use `tests/admin/admin-clinics.harness.ts`)

**Interfaces:**

- Produces: every clinic object in `GET /v1/admin/clinics` and `GET /v1/admin/clinics/:clinicId` carries `lastPayment: { paidAt: string; amountCents: number; currency: string } | null` (`amountCents` = `amountPaidCents`, IVA included). Loaded with one `clinicPayment.findMany({ where: { clinicId: { in } }, orderBy: [{ clinicId: "asc" }, { paidAt: "desc" }], distinct: ["clinicId"] })` per response.

- [ ] **Step 1: Write failing tests:** `"list returns each clinic's newest payment"`, `"a clinic with no payments has lastPayment null"`, `"the list loads payments with one query"` (spy on `prisma.clinicPayment.findMany`, expect 1 call for a page of 3 clinics), `"detail returns lastPayment"`.
- [ ] **Step 2: Run** `npx vitest run tests/admin/clinic-last-payment.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** a small helper in the route file and merge its result where clinics are serialised, in every list/detail path that calls `toAdminClinicSummary` (the plain and `WithoutSetupTokens` variants).
- [ ] **Step 4: Run** the new file and `npx vitest run tests/admin`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(admin): last payment on the clinics list and detail`.

### Task 7: Platform metrics — revenue

**Files:**

- Modify: `src/modules/dashboard/platform-metrics.service.ts`
- Test: the existing platform-metrics test file (find with `grep -rl PlatformMetricsService tests`) — extend

**Interfaces:**

- Produces on `PlatformMetrics`: `revenue: { collectedThisMonthCents: number; collectedTotalCents: number; payingClinics: number; pastDueClinics: number }` (net of IVA: sum of `amountPaidCents - taxCents`; month = Madrid calendar month via the existing `inMonth`; `payingClinics` = real clinics with at least one payment; `pastDueClinics` = real clinics whose `ClinicBilling.status` is `PAST_DUE`). `ClinicMetricsRow` gains `lastPaymentAt: string | null` and `collectedTotalCents: number`. Sandbox clinics are excluded (`clinic: REAL_CLINIC`).

- [ ] **Step 1: Write failing tests:** `"revenue sums payments net of IVA, total and this month"`, `"a payment on 31 Dec 23:30 Madrid time counts in December"`, `"sandbox clinics' payments are excluded"`, `"pastDueClinics counts PAST_DUE real clinics"`, `"breakdown rows carry lastPaymentAt and collectedTotalCents"`.
- [ ] **Step 2: Run** the file. Expected: FAIL.
- [ ] **Step 3: Implement** with `clinicPayment.aggregate`/`groupBy` calls added to the existing `inRounds` list, and the assembly at the end of `metrics()`.
- [ ] **Step 4: Run** the file and `npx vitest run tests/dashboard`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(metrics): platform revenue from stored payments`.

### Task 8: Backfill script

**Files:**

- Create: `scripts/backfill-clinic-payments.ts`
- Test: `tests/billing/backfill-clinic-payments.test.ts`

**Interfaces:**

- Consumes: `gateway.listPaidInvoices`, `recordClinicPayment` (Task 3).
- Produces: `export async function backfillClinicPayments(deps: { prisma: PrismaClient; gateway: Pick<BillingGateway, "listPaidInvoices">; apply: boolean; log: (line: string) => void }): Promise<{ clinics: number; invoices: number; created: number }>`. For every `ClinicBilling` with a `stripeCustomerId` of a non-sandbox clinic, lists paid invoices (amount > 0) and, only with `apply`, upserts them; a dry run writes nothing and logs what it would add. The CLI part (parses `--apply`, builds the real `StripeGateway` from env, refuses to run when billing settings are missing) follows the pattern of `scripts/wipe-sandbox-twins.ts`.

- [ ] **Step 1: Write failing tests:** `"dry run writes nothing"`, `"apply stores every paid invoice"`, `"running twice does not duplicate"`, `"an invoice already stored by the webhook is not duplicated"`, `"clinics without a Stripe customer are skipped"`.
- [ ] **Step 2: Run** `npx vitest run tests/billing/backfill-clinic-payments.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the function and the CLI wrapper.
- [ ] **Step 4: Run** the file, then the full backend gates from Global Constraints. Expected: all green.
- [ ] **Step 5: Commit** `feat(billing): backfill script for past Stripe payments`.

---

## Frontend (repo `Voone-frontend_service`, branch `feat/clinic-payments-and-prices`)

### Task 9: Types and helpers

**Files:**

- Modify: `src/lib/api-client.ts` (`Clinic` gets `lastPayment: { paidAt: string; amountCents: number; currency: string } | null`), `src/lib/admin-api.ts` (`PlatformMetrics.revenue`; breakdown rows `lastPaymentAt`, `collectedTotalCents`), `src/lib/billing.ts` (`BillingStatusView` gains optional `prices?: PriceView; payments?: PaymentRow[]`)
- Create: `src/lib/billing-prices.ts`
- Test: `src/lib/billing-prices.test.ts`

**Interfaces:**

- Produces in `billing-prices.ts`: `type PriceView = Record<"MONTH" | "YEAR", { globalCents: number | null; customCents: number | null; effectiveCents: number | null }>`; `type PaymentRow = { invoiceNumber: string | null; amountPaidCents: number; taxCents: number; currency: string; paidAt: string; hostedInvoiceUrl: string | null }`; `withVatCents(baseCents: number): number` (`Math.round(base * 1.21)`); `euroInputToCents(text: string): number | null` (accepts "129", "129,50", "129.50"; null when empty or not a positive amount with at most 2 decimals); `centsToEuroInput(cents: number): string` ("129,50"); `formatPaymentDate(iso: string): string` (day, month short, year in Europe/Madrid).

- [ ] **Step 1: Write failing tests:** `withVatCents(12900) === 15609`, `withVatCents(129000) === 156090`, `euroInputToCents("129,50") === 12950`, `"129.5" → 12950`, `"" → null`, `"-5" → null`, `"1,234" → null`, `centsToEuroInput(12950) === "129,50"`, `formatPaymentDate("2026-12-31T23:30:00Z")` is the 1 Jan 2027 date in Madrid.
- [ ] **Step 2: Run** `npm test -- src/lib/billing-prices.test.ts` (or `node --test --experimental-strip-types src/lib/billing-prices.test.ts`). Expected: FAIL.
- [ ] **Step 3: Implement** helpers and the type additions.
- [ ] **Step 4: Run** the file and `npx tsc --noEmit`. Expected: PASS, no new type errors.
- [ ] **Step 5: Commit** `feat(admin): billing price helpers and payment types`.

### Task 10: Clinics list columns and Métricas revenue

**Files:**

- Modify: `src/components/admin/clinics-list.tsx`, `src/app/(admin)/admin/metrics/page.tsx`

**Interfaces:**

- Consumes: `Clinic.lastPayment`, `PlatformMetrics.revenue`, breakdown fields (Task 9).

- [ ] **Step 1: Clinics list.** Add two columns, "Último pago" (`formatPaymentDate`, "Sin pagos" in the muted colour when null) and "Importe" (`formatCents(amountCents)`, "—" when null), to both the header row and each row, updating the `lg:grid-cols-[…]` template on both (add `130px_120px`), and hiding the existing "Diseños" value only if space requires it (do not remove columns without need). Mobile stays stacked: show the two values on one line under the contact block.
- [ ] **Step 2: Métricas.** Add a "Ingresos" section with `MetricCard`s: "Cobrado este mes" (`revenue.collectedThisMonthCents`), "Cobrado en total", "Centros que pagan" (`payingClinics`), "Con pago fallido" (`pastDueClinics`), each with a one-line detail ("Sin IVA"); add "Último pago" and "Cobrado" columns to the per-clinic breakdown table, following its existing markup.
- [ ] **Step 3: Verify** `npx tsc --noEmit`, `npm run lint`, `npm run build`. Expected: no new errors.
- [ ] **Step 4: Verify in the browser** with `next dev` against a local backend seeded with two payments (or state clearly that the visual check was not possible): columns align at desktop and stack on mobile; empty state "Sin pagos".
- [ ] **Step 5: Commit** `feat(admin): last payment columns and revenue metrics`.

### Task 11: Clinic billing panel (prices, history), proxies, payment page

**Files:**

- Modify: `src/components/admin/clinic-billing-panel.tsx`, `src/lib/billing-server.ts` (types only if needed), `src/lib/api-client.ts` (`getBillingInvitePrices(token)`), `src/app/pago/[token]/page.tsx`
- Create: `src/app/api/admin/clinics/[clinicId]/billing/prices/route.ts` (PATCH proxy), `src/app/api/admin/clinics/[clinicId]/billing/prices/apply/route.ts` (POST proxy), modelled on `src/app/api/admin/clinics/[clinicId]/billing/route.ts`

**Interfaces:**

- Consumes: `BillingStatusView.prices/payments`, helpers (Task 9); backend routes (Task 5).

- [ ] **Step 1: Proxies.** The two routes forward to `/v1/admin/clinics/:clinicId/billing/prices` (PATCH, JSON body validated to `{ monthlyCents?, yearlyCents? }` integers/null before forwarding, never the raw body) and `…/prices/apply` (POST), admin session checked as the sibling route does.
- [ ] **Step 2: Panel.** Below the status block add: a "Precio del centro" section with Mensual and Anual inputs (euros, before IVA, placeholder = global price from `prices`, helper text "Sin precio propio: se cobra el precio estándar"), "Guardar precios" (calls the PATCH proxy via `adminRequest`/`jsonBody`, empty input = clear), a "Quitar precio propio" link per interval, and, when the status is ACTIVE or PAST_DUE and any custom price is set or was just cleared, a button "Aplicar a la suscripción actual" with the text "El nuevo importe se cobra desde la próxima renovación." Then a "Pagos" table (date, nº de factura, importe con IVA, link "Factura" to `hostedInvoiceUrl`), empty state "Todavía no hay pagos."
- [ ] **Step 3: Payment page.** `page.tsx` reads `getBillingInvitePrices(token)` (server-side, errors swallowed) and renders `base = cents`, `withVat = withVatCents(cents)` formatted with `formatCents`; when the call fails or a value is null, it uses the existing `PLAN_PRICES` text. `PLAN_PRICES` stays as the fallback only.
- [ ] **Step 4: Verify** `npx tsc --noEmit`, `npm run lint`, `npm test`, `npm run build`. Expected: green apart from the known items in Global Constraints.
- [ ] **Step 5: Verify in the browser** (local stack, billing on with fake or sandbox Stripe values if available; otherwise state that it could not be done): set a custom price, reload, the field and the payment page show it; clear it and the standard price returns.
- [ ] **Step 6: Commit** `feat(admin): per-clinic prices, payment history and effective prices on the payment page`.

### Task 12: Final gates and hand-off note

- [ ] **Step 1:** run both repos' full gates (Global Constraints) and confirm green.
- [ ] **Step 2:** list in the PR descriptions what could **not** be verified against real Stripe (per spec open item 1): `price_data` at checkout, apply-to-subscription, the custom portal configuration, the backfill; and the manual setup needed before use: create the second portal configuration (plan switching off) in Stripe and set `STRIPE_PORTAL_CONFIGURATION_CUSTOM`; run the backfill dry run, then `--apply`, with Hritik's go-ahead.
- [ ] **Step 3:** open no PR and merge nothing without Hritik's say-so.
