# Modo prueba (sandbox twin) implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A clinic owner or manager can switch into "Modo prueba", a hidden twin of their clinic with its own empty data, try everything a client or receptionist does, and leave the real clinic's rows, numbers and people untouched.

**Architecture:** A hidden `Clinic` row per real clinic (`isSandbox`, `sandboxOfId`) holding a copy of the real configuration and no members. Isolation is clinic scoping that already exists, plus a short list of guards: a staff-only clinic resolver, a fail-closed scope check on every staff route, outbound blocks, and `isSandbox: false` on every cross-clinic aggregate. The frontend switches the session's clinic through a server-set signed cookie, never from the browser.

**Tech Stack:** Express, Prisma/Postgres, Vitest (backend); Next.js 16 with NextAuth v4, node:test (frontend).

**Spec:** `docs/superpowers/specs/2026-12-07-sandbox-clinic-design.md` (approved). Read it first; the plan argues from it.

## Global Constraints

- Ships dark: `SANDBOX_ENABLED` (backend env, default off) and optional `SANDBOX_CLINIC_IDS` (comma-separated; empty means every clinic when enabled). Merging changes no clinic.
- Twin: `isActive = false`, name `PRUEBA · <real name>`, no `User` rows, `contactEmail`, `contactPhone` and every `billing*` column left null, never created through `provisionClinic` (its owner upsert re-points the real owner's login).
- Never copied: `WalletClass`, `ClinicBilling`, `BillingInvite`, `User`, `Member` and per-member tables, `Notification`, `NotificationAuditLog`, `ChangeRequest`, locations, audiences.
- No email of any kind from a sandbox. Change requests, team user creation and invites, billing portal, payment links and billing details are refused with 403 `SANDBOX_ACTION_BLOCKED`.
- Fail closed: a write to the real clinic while the banner says "prueba" is the worst failure.
- Local backend tests: `DATABASE_URL=postgresql://weekend@localhost:5432/voone?schema=public npx vitest run <file>`. Gate every commit on `npm run lint`, `npm run format:check` (covers `docs/`), `npm run typecheck`, and the touched tests. Frontend: `npm run lint`, `npm run typecheck`, `npm test`, `npm run build` (run all four; CI does).
- Migrations are additive, hand-written SQL. Commit as Hrit99 (`-c user.name="Hritik Pihal" -c user.email="43970492+Hrit99@users.noreply.github.com"`). Do not push or open a PR without the user's go-ahead.
- Defaults the spec marks as my calls and the user has not reversed: real pass on the tester's own phone; points and tier alerts reach the tester's own pass; scheduled automations and review requests off; data kept until Reiniciar. Google: if `GOOGLE_WALLET_PUBLISHING_STATUS` is `demo`, sandbox members get an Apple pass and a Google preview (Task 8).

## Review Focus

1. Twin creation must never touch a real `User`, a real `WalletClass`, or a real billing row. (Task 3 test.)
2. A request carrying the sandbox header must never write to a real clinic, and a request to a sandbox clinic without it must be refused, on every staff router, including `points` by member id. (Task 2 tests.)
3. A sandbox must be invisible to every cross-clinic aggregate and list, and to the public. (Tasks 1, 5, 10.)
4. A member created in the twin with a real client's email or phone must create a test member, never rename or message the real client. (Task 10 test.)
5. Reset must leave the twin's template row and Google class in place, remove every dependent row including those no foreign key covers, and revoke wallet objects before deleting members. (Task 4 test.)

---

## Backend (`Voone-backend_service`, branch `feat/sandbox-clinic` from `main` after the doc branch merges, or stacked on `docs/sandbox-clinic-design`)

### Task 1: Schema, flag, and aggregate exclusions

**Files:**

- Modify: `prisma/schema.prisma` (Clinic), new `prisma/migrations/20261207120000_clinic_sandbox/migration.sql`
- Modify: `src/config/env.ts`; create `src/modules/sandbox/sandbox.config.ts`
- Modify: `.railway/railway.ts`, `.env.example`
- Modify (add `isSandbox: false`): `src/routes/v1/admin-clinics.route.ts` (`adminClinicsWhere` ~334-367, `listAdminMembers` ~508, and any other all-clinics query it holds), `src/modules/dashboard/dashboard.service.ts` (`platformOverview` ~297, `walletInfrastructure` ~308, and the clinic-wide queries), `src/modules/notifications/automation-report.service.ts` (~164-187), `src/modules/change-requests/prisma.repository.ts` (`adminList` ~179-190), and the ops scripts that loop clinics or members (`scripts/refresh-wallet-cards.ts`, `report-notification-automations.ts`, `check-legacy-balances.ts`, `backfill-*.ts`, `recompute-points.ts`)
- Test: `tests/sandbox/schema.test.ts`, `tests/sandbox/sandbox-config.test.ts`, `tests/sandbox/aggregates.test.ts`

**Interfaces:**

- Produces: `Clinic.isSandbox: boolean (default false)`, `Clinic.sandboxOfId: string | null` (unique, FK to `Clinic`, `ON DELETE RESTRICT`); `sandboxSettings(env): { enabled: boolean; allowedClinicIds: string[] } `; `sandboxAvailableFor(settings, clinicId): boolean` (false unless enabled and, when the allowlist is non-empty, the id is in it).

- [ ] **Step 1: Write the failing tests.** `schema.test.ts`: a clinic defaults to `isSandbox=false`; a second twin for one real clinic violates the unique `sandboxOfId`. `sandbox-config.test.ts`: off by default; enabled with an empty allowlist means every clinic; with an allowlist only listed ids; blank is unset (same pattern as `tests/config/billing-env.test.ts`). `aggregates.test.ts`: with one real clinic and one sandbox each holding a member, `platformOverview().totalMembers` counts only the real one, `/admin/clinics` and `/admin/members` return no sandbox rows, `walletInfrastructure` ignores sandbox wallet objects, the admin change-request list and automation report exclude sandbox clinics.
- [ ] **Step 2: Run them, expect FAIL** (column missing, helpers missing).
- [ ] **Step 3: Implement** the migration and schema, the two env vars through `blankIsUnset`, `sandbox.config.ts`, and the `isSandbox: false` filters. Where a query reaches clinics through a member or object relation, filter on the relation (`member: { clinic: { isSandbox: false } }`).
- [ ] **Step 4: Run tests, lint, format, typecheck. Expect PASS.**
- [ ] **Step 5: Commit** `feat(sandbox): schema, flag and aggregate exclusions`.

### Task 2: Staff clinic resolver and fail-closed scope

**Files:**

- Modify: `src/modules/clinics/clinic.service.ts` (`findClinicBySlug` becomes public-strict; add `findClinicForStaff`)
- Modify: `src/routes/v1/index.ts` (the six `findClinic` deps ~119, 251, 265, 273, 294, 322 and `clinicIdForSlug` ~434), `src/routes/v1/members.route.ts` (staff routes only; public sign-up stays strict), `src/modules/clinics/club.service.ts` and `src/routes/v1/clinics.route.ts` (stay strict)
- Create: `src/common/middleware/sandbox-scope.ts`; mount it in `src/routes/v1/index.ts` for `/clinics/:slug`
- Modify: `src/routes/v1/points.route.ts` (`credit`, `redeem`, `claw-back`), `src/routes/v1/dashboard.route.ts` (`?clinicId=`), `src/modules/templates/templates.controller.ts` (`x-clinic-id` / `?clinicId=`)
- Test: `tests/sandbox/resolver.test.ts`, `tests/sandbox/scope.test.ts`

**Interfaces:**

- Produces: `findClinicBySlug(db, key)` additionally rejects `isSandbox`; `findClinicForStaff(db, key): Promise<ClinicWithTemplate>` accepts a sandbox (active or not) and still rejects a non-sandbox inactive clinic; `sandboxScope: RequestHandler` enforcing, for any request carrying the staff key to `/clinics/:slug/*`: header `x-voone-clinic-id` equals the resolved clinic's id; header `x-voone-sandbox: 1` present if and only if the clinic is a sandbox; any request without the staff key to a sandbox clinic is 404. A shared `assertMemberInCallerClinic(req, member)` used by the points routes.

- [ ] **Step 1: Write the failing tests.** `resolver.test.ts`: a sandbox clinic is 404 for `findClinicBySlug` and for the public `GET /clinics/:slug`, `/club`, and `POST /clinics/:slug/members` without staff headers; `findClinicForStaff` resolves it; an inactive real clinic is still refused by both. `scope.test.ts` (mount the real routers like `tests/billing/billing.route.test.ts` does): staff request with the twin's slug but the real clinic's id header is 403; twin slug without the sandbox header is 403; real slug with the sandbox header is 403; matching headers pass; the points routes refuse a member id belonging to another clinic than the header's. Include `members`, `directory`, `treatments`, `bonos`, `onboarding`, `change-requests`, `images` and `billing` paths in a table-driven case.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.** The Next layer will send both headers on every staff call (Task 9); the middleware treats "staff key present and neither header present" as a non-sandbox request to a real clinic only (so existing calls and tests keep working while the frontend change is not yet deployed), and refuses it for a sandbox clinic.
- [ ] **Step 4: Run these tests plus the existing members, directory, onboarding and billing route tests. Expect PASS.**
- [ ] **Step 5: Commit** `feat(sandbox): staff-only resolver and fail-closed scope check`.

### Task 3: Twin creation and copy

**Files:**

- Create: `src/modules/sandbox/sandbox.service.ts`, `src/modules/sandbox/sandbox.copy.ts`
- Test: `tests/sandbox/twin-create.test.ts`

**Interfaces:**

- Consumes: `generateClinicSlug` (`src/common/utils/short-code.ts`), `PrismaCatalogRepository.replaceForClinic`.
- Produces: `class SandboxService { constructor(prisma, deps) }` with `ensureTwin(realClinicId): Promise<{ twin: { id: string; slug: string }; created: boolean }>` and `copyStatus(twinId): Promise<{ stale: boolean }>` (stale when the real live programme version or template `updatedAt` differs from what was copied; record both on the twin, e.g. in a small JSON column `Clinic.sandboxCopiedFrom`, added to Task 1's migration).

- [ ] **Step 1: Write the failing test.** Seed a real clinic with template (own logo), catalogue, treatments, a live programme with a generator tag, bono plan, notification settings with run markers, automations, `perkValues`, an owner `User`, a `ClinicBilling` row, a `WalletClass`, a member. `ensureTwin` twice returns the same twin. Assert on the twin: `isActive=false`, `isSandbox=true`, name `PRUEBA · …`, `contactEmail`/`contactPhone`/`billing*` null, template copied with `programName` prefixed `PRUEBA ·` and a new id, catalogue rows with the same `externalId`s, one `ACTIVO` programme at version 1 with identical `output`, `answers`, `engineVersion`, settings with run markers cleared, automations and bono plans copied. Assert nothing else exists for the twin (no users, members, wallet classes, billing, invites, notifications, change requests), and that the real owner's `User.clinicId` is unchanged and no real row changed.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement** in one transaction; slug through the same retry loop provisioning uses.
- [ ] **Step 4: Run test, lint, format, typecheck. Expect PASS.**
- [ ] **Step 5: Commit** `feat(sandbox): create and copy the twin`.

### Task 4: Reset, wipe, and real-clinic delete

**Files:**

- Modify: `src/modules/sandbox/sandbox.service.ts` (`reset(realClinicId)`, `wipeTwinData(twinId)`), `src/routes/v1/admin-clinics.route.ts` (hard delete ~893-945 wipes the twin first)
- Test: `tests/sandbox/twin-reset.test.ts`

**Interfaces:**

- Produces: `reset(realClinicId): Promise<{ twin: { id; slug } }>`. Deleting every dependent row of the twin: the existing hard-delete steps for deliveries, rewards, savings, visits, referrals, ledger, pass claims, wallet objects, members, plus `Notification`, `NotificationAuditLog`, `ChangeRequest`, `TemplateChange`, member-bono rows, and the Apple credential and device-registration rows for the twin's serials (`voone-member-<id>`, no foreign key); resets `notificationsUsedThisMonth`; keeps the `Clinic` and its `ClinicTemplate` (updated in place, so its Google class survives); then re-runs the Task 3 copy. Before deleting members it calls the wallet provider's revoke for each wallet object; a provider failure is logged and does not stop the wipe.

- [ ] **Step 1: Write the failing test** with fake wallet providers: build a twin with members, visits, rewards, a referral between two test members, a notification, a change request row, an Apple credential row; call `reset`. Assert every dependent table is empty for the twin, the twin's template row id and `WalletClass` row are unchanged, the copy is current, revoke was called once per wallet object and only with sandbox ids, a failing revoke does not abort, and the real clinic's rows are identical to before. A second test: the real clinic's hard delete removes the twin and its data first.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run test and the existing admin-clinics tests. Expect PASS.**
- [ ] **Step 5: Commit** `feat(sandbox): reset and delete`.

### Task 5: Outbound containment

**Files:**

- Create: `src/modules/sandbox/sandbox.guard.ts` (`assertNotSandbox(prisma, clinicId)`, `isSandboxClinic`)
- Modify: `src/routes/v1/members.route.ts` (pass-link email at ~225, ~563 → skipped for a sandbox; the response says `emailSent: false`), `src/modules/change-requests` create path, `src/routes/v1/clinic-users.route.ts` (create, invite, password setup), `src/routes/v1/billing.route.ts` (portal, invites) and the clinic billing-details update, `src/modules/notifications/automations/triggers/review-request.trigger.ts` (`notifyIfDue`)
- Test: `tests/sandbox/containment.test.ts`

**Interfaces:**

- Produces: `assertNotSandbox(prisma, clinicId): Promise<void>` throwing `AppError` 403 `SANDBOX_ACTION_BLOCKED` (exposed, Spanish message "No disponible en modo prueba.").

- [ ] **Step 1: Write the failing tests** against a sandbox clinic with fake mailer and providers: change-request create, team create, invite, billing portal, payment link, billing-details update all answer 403 and write nothing; creating a member never calls the mailer; recording a visit does not enqueue a review request; the dispatcher tick does not select the sandbox clinic (inactive); an event-driven points credit on a sandbox member still produces the wallet update for that member only.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement** with the guard at the top of each handler (not in a shared middleware, so each refusal is explicit and testable).
- [ ] **Step 4: Run tests plus existing mail, change-request and billing tests. Expect PASS.**
- [ ] **Step 5: Commit** `feat(sandbox): contain outbound side effects`.

### Task 6: Sandbox API

**Files:**

- Create: `src/routes/v1/sandbox.route.ts`; mount in `src/routes/v1/index.ts` after the scope middleware's exemptions
- Test: `tests/sandbox/sandbox.route.test.ts`

**Interfaces:**

- Produces, all behind the staff key, role header `x-voone-role` OWNER or MANAGER, called with the REAL clinic's slug and no sandbox header: `GET /clinics/:slug/sandbox` → `{ available: boolean; exists: boolean; stale: boolean; twin?: { id; slug } }`; `POST /clinics/:slug/sandbox/enter` → `{ twin: { id; slug }; created: boolean }` (503 `SANDBOX_DISABLED` when `sandboxAvailableFor` is false; 403 for other roles); `POST /clinics/:slug/sandbox/reset` → `{ twin }`. Disabled means `available:false` on the GET and 503 on the others.

- [ ] **Step 1: Write the failing tests:** each role and flag combination; allowlist excludes other clinics; enter twice is idempotent; reset answers with a current copy; a sandbox slug passed here is refused.
- [ ] **Step 2: Run, expect FAIL. Step 3: Implement. Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** `feat(sandbox): enter, reset and status routes`.

### Task 7: Wallet in the twin

**Files:**

- Modify: `src/routes/v1/members.route.ts` (`issueWalletPasses` ~305-390, wallet add routes ~393-413, ~673-700), `src/modules/templates/templates.controller.ts` (`templates/current` for a sandbox is served to staff only)
- Test: `tests/sandbox/wallet.test.ts`

**Interfaces:**

- Consumes: `config.GOOGLE_WALLET_PUBLISHING_STATUS`.
- Produces: for a sandbox member, Apple pass issued as for any member (shared pass type, twin's own serials); Google object issued only when publishing status is `live`, otherwise the response carries `googlePreview: true` and issues none; wallet add pages keep working for sandbox members (reached by the pass code); `templates/current?clinicId=<twin>` is 404 without staff headers.

- [ ] **Step 1: Write the failing tests** with fake providers: sandbox member gets an Apple pass with the twin's serial and a name containing `PRUEBA`; Google is skipped and flagged in `demo`, issued in `live` into a class created from the twin's own template id; no call ever references a real clinic's class or serial.
- [ ] **Step 2: Run, expect FAIL. Step 3: Implement. Step 4: Run with the existing wallet tests. Expect PASS.**
- [ ] **Step 5: Commit** `feat(sandbox): wallet passes for test members`.

### Task 8: Backend isolation acceptance test

**Files:**

- Create: `tests/sandbox/isolation.test.ts` (real DB, fake providers and mailer)

- [ ] **Step 1: Write the test** exactly as the spec's Acceptance test: seed a real clinic with members, visits, points, rewards, a referral, notifications, an audience and a billing row; snapshot every aggregate (member list and counts, tier counts, dashboard overview figures, metrics inputs, audiences, notification counts and quota, platform totals, admin lists, ledger and visit sums); enter test mode; create test members (including one using a real client's email and phone), record payments, reach a tier, redeem a reward, refer one test member from another, send a broadcast, issue a pass; reset; assert every snapshot is identical, every provider call and notification recipient refers only to sandbox ids, no mail was sent, and that a request with sandbox headers against the real clinic's slug and the reverse is refused on every staff router.
- [ ] **Step 2: Run, fix what it finds in the earlier tasks (each fix with its own failing test first), expect PASS.**
- [ ] **Step 3: Run the whole backend suite (`npx vitest run`), lint, format, typecheck, build. Commit** `test(sandbox): isolation acceptance test`.

---

## Frontend (`Voone-frontend_service`, branch `feat/sandbox-clinic` from `main`)

### Task 9: Session overlay and headers

**Files:**

- Create: `src/lib/sandbox-cookie.ts` (sign and verify, pure), `src/app/api/staff/sandbox/enter/route.ts`, `.../exit/route.ts`, `.../reset/route.ts`, `.../status/route.ts`
- Modify: `src/lib/auth-shared.ts` (`VooneSession` gains `sandbox?: boolean`, `realClinicId?: string`, `realClinicSlug?: string`), `src/lib/auth.ts` (`getCurrentSession` overlays the verified cookie), `src/lib/staff-api.ts` (`staffFetch` adds `x-voone-clinic-id` and, in a sandbox, `x-voone-sandbox: 1`, from the session only), `src/lib/staff-guard.ts` if needed
- Test: `src/lib/sandbox-cookie.test.ts`, `src/lib/sandbox-session.test.ts`

**Interfaces:**

- Produces: `signSandboxCookie({ userId, realClinicId, twinId, twinSlug, expiresAt }, secret): string` and `verifySandboxCookie(value, secret, now): Payload | null` (HMAC-SHA256 with the NextAuth secret, rejects tampering and expiry); `overlaySandbox(session, cookie): VooneSession` (pure: returns the twin's `clinicId` and `clinicSlug` as the session's clinic and keeps `realClinicId`/`realClinicSlug`, only when the cookie's `userId` and `realClinicId` equal the session's). Enter route: requires an owner or manager session that is not already in a sandbox, calls the backend `POST /clinics/<real slug>/sandbox/enter`, sets the HttpOnly, Secure, SameSite=Lax cookie (8 h, sliding not needed). Exit clears it. Reset calls the backend with the REAL slug.

- [ ] **Step 1: Write failing tests:** cookie round trip; tampered, expired, wrong-secret, wrong-user and wrong-real-clinic cookies are all ignored (session unchanged); overlay keeps real ids; `staffFetch` headers include the clinic id always and the sandbox header only in a sandbox; a body or query field can never change the clinic.
- [ ] **Step 2: Run (`npm test`), expect FAIL. Step 3: Implement. Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** `feat(sandbox): session overlay, cookie and headers`.

### Task 10: UI

**Files:**

- Create: `src/components/sandbox/sandbox-banner.tsx`, `src/components/sandbox/sandbox-menu-item.tsx`, `src/components/sandbox/test-member-button.tsx`
- Modify: `src/app/(dashboard)/layout.tsx` (banner beside `BillingBanner`; pass `sandboxAvailable` and `inSandbox`), `src/components/dashboard/clinic-dashboard-shell.tsx` (profile menu item next to `TutorialMenuItem`), `src/components/dashboard/signup-qr-panel.tsx` and `src/lib/app-url.ts` callers (in a sandbox, show "No disponible en modo prueba" instead of public sign-up and club links), `src/features/tour/tour-storage.ts` (key by clinic id), `src/lib/query-keys.ts` consumers (hard navigation on toggle, `window.location.assign`)
- Test: `src/lib/sandbox-view.test.ts` (pure helpers for banner copy and visibility)

**Interfaces:**

- Produces: banner text "Modo prueba: nada de esto afecta a tu negocio" with Salir and Reiniciar (confirm dialog) and, when the status says stale, "Tu programa ha cambiado: reinicia para verlo"; menu item "Modo prueba" visible only to owner and manager when the backend reports `available`; "Crear miembro de prueba" fills name and a made-up email and phone and posts to the staff member route.

- [ ] **Step 1: Write failing tests** for the pure helpers (who sees the toggle, banner copy for stale, public links hidden in a sandbox, tour key includes the clinic id).
- [ ] **Step 2: Run, expect FAIL. Step 3: Implement. Step 4: `npm run lint && npm run typecheck && npm test && npm run build`, expect all clean.**
- [ ] **Step 5: Commit** `feat(sandbox): banner, toggle and reset UI`.

### Task 11: Manual end-to-end and rollout notes

- [ ] **Step 1:** Locally with `SANDBOX_ENABLED=true`: enter, create a test member, record a payment, install an Apple pass if a device is available, reset, exit; confirm the real dashboard never moved.
- [ ] **Step 2:** Add `SANDBOX_ENABLED` and `SANDBOX_CLINIC_IDS` to `.railway/railway.ts` as declared variables (plain, not secret) and to `.env.example`; document the rollout order in the PR: merge backend (dark), merge frontend, set `SANDBOX_CLINIC_IDS` to one pilot clinic, then `SANDBOX_ENABLED=true`.
- [ ] **Step 3:** Whole-branch review by a fresh reviewer, fix findings with tests first, then ask the user before pushing.
