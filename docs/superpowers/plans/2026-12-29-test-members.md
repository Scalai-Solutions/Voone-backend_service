# Test Members Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Test members (`Member.isTest`) live in the real clinic, behave like any member, show a "Test" tag, and never move any clinic or platform figure or change any real data.

**Architecture:** One boolean on `Member`, set once at creation by staff. Every aggregate excludes it via shared helpers; notification-level rows are classified through their deliveries; a broad static guard test plus one isolation acceptance test (real database, real app over HTTP) prove it. The frontend gains a server-side `kind` filter, tags, a create form and hardened proxies. The twin clinic is retired last.

**Tech Stack:** Backend: Express, Prisma, Postgres, vitest (`npm test`, local database, see `tests/assert-local-database.ts`), CI = `npm run lint`, `format:check`, `typecheck`, `test`, `build`. Frontend: Next.js 16 (read `node_modules/next/dist/docs/` before writing Next code), `npm test` (node:test), eslint.

**Spec:** `docs/superpowers/specs/2026-12-29-test-members-design.md` (backend repo). Approved by Hritik 2026-12-29; its "Questions" are settled as recommended: no toggle after creation, "everyone" broadcasts reach test members without counting them, owner and manager only create.

## Global Constraints

- Repos: backend `/Users/weekend/Voone/loyalty/Voone-backend_service`, frontend `/Users/weekend/Voone/loyalty/Voone-frontend_service`. Branch `feat/test-members` in each; backend branches from the design commit (so the spec travels), frontend from `origin/main`. Commits end with `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`. Push as normal ssh; PRs are opened as `Hrit99` (`gh auth switch -u Hrit99`, then back to `hpihalcamp`) and merged by Hritik.
- Migration additive, hand-written SQL, `isTest BOOLEAN NOT NULL DEFAULT false`, index `(clinicId, isTest)`. Real clinics must see no change until a test member exists.
- A test member is excluded from every figure; it is NOT excluded from its own balance, tier, rewards, deliveries, wallet object, card refresh, tier placement, per-member allowance checks, maintenance scripts, or `walletInfrastructure`'s global FAILED count.
- Public pass payloads (`/wallet/passes/:code`) never expose `isTest`.
- Never use `--no-verify`; the Wiz push gate must pass. Never read the production database.
- Prettier covers `docs/`; run `npx prettier --write` on any doc you change.
- HTTP contract shared by both repos (the frontend builds against it):
  - Member summaries gain `isTest: boolean`.
  - `GET /clinics/:slug/members`, `GET /members/tiers` and the admin per-clinic equivalents accept `kind=all|real|test` (default `all`; `tiers` default `real`). Responses carry `X-Total-Count` (full total for the query), `X-Real-Count` and `X-Test-Count` (clinic-wide real and test member counts, ignoring `q`, `tier`, `kind`).
  - `POST /clinics/:slug/members/pass` accepts, from the staff proxy only, `isTest: true`, optional `birthDate` (ISO date), `sex`, `referralCode`. Errors: `409 MEMBER_KIND_MISMATCH` (matched member has the other kind), `409 TEST_MEMBER_CONTACT` (public sign-up matched a test member's phone or email).
  - Segment criteria gain `testOnly: boolean`.
- Frontend sends `isTest` only from server code (route handlers), never from a browser body.

## Review Focus

Failure modes the spec implies that no single task's tests exercise; the isolation test (Task 10) pins each:

- A test visit leaves `lastAutomationSentAt`, `totalNotificationsSent` or `sentAllTime` unchanged (POINTS and TIER notifications are clinic-level rows).
- A real/real referral stays real after a test member is created next to it, and a test-to-test one pays.
- A staff add of a test member whose email or phone matches a real client changes nothing (409).
- `X-Total-Count` still lets the last page be reached while counts show real members only.
- A mixed send counts once against quota; a test-only send never does; its status follows real deliveries.
- No review request is queued for a test member.

---

## File Structure

Backend: `src/modules/members/test-member.ts` (new: filters and kind parsing), `prisma/migrations/20261229120000_member_is_test/migration.sql`, edits in `dashboard`, `onboarding`, `templates`, `wallet-refresh`, `bonos`, `review-feedback`, `referrals`/`onboarding/runtime`, `members`, `notifications`, `routes/v1`, `scripts`, new tests under `tests/test-members/`.
Frontend: `src/lib/api-client.ts` types and calls, `src/app/api/staff/**` and `src/app/api/admin/**` proxies, members table/detail/scan/creator components, metrics and analitica pages, admin pages.

---

### Task 1: Schema, migration, shared helpers, member shapes (backend)

**Files:**

- Modify: `prisma/schema.prisma` (Member), `src/modules/members/member-directory.service.ts` (`MemberSummary`, `selection()`, `toSummary()`), `src/routes/v1/members.route.ts` (`toMemberSummary` ~:110, `toStaffMemberSummary` ~:147), `src/routes/v1/admin-clinics.route.ts` (`toAdminMemberSummary` ~:313)
- Create: `prisma/migrations/20261229120000_member_is_test/migration.sql`, `src/modules/members/test-member.ts`
- Test: `tests/test-members/test-member.test.ts`

**Interfaces:**

- Produces in `test-member.ts`:
  - `export const REAL_MEMBER = { isTest: false } as const;`
  - `export const REAL_VISIT_MEMBER = { member: { isTest: false } } as const;` (spread into any per-member table's `where`)
  - `export type MemberKind = "all" | "real" | "test"; export const parseMemberKind(value: unknown, fallback: MemberKind): MemberKind`
  - `export const memberKindWhere(kind: MemberKind): Prisma.MemberWhereInput` (`all` -> `{}`, `real` -> `{isTest:false}`, `test` -> `{isTest:true}`)
  - `export const NOT_TEST_ONLY_NOTIFICATION: Prisma.NotificationWhereInput = { NOT: { deliveries: { some: {}, every: { member: { isTest: true } } } } }`
  - `export const REFERRAL_BOTH_REAL: Prisma.ReferralWhereInput = { referrer: { isTest: false }, referred: { isTest: false } }`
- Produces: every member summary shape returns `isTest: boolean`, except the public pass payload at `GET /wallet/passes/:code`, which must not.

- [ ] **Step 1: Write the failing test** `tests/test-members/test-member.test.ts`: `parseMemberKind("real","all")==="real"`, unknown input returns the fallback; `memberKindWhere` returns the three shapes above; `NOT_TEST_ONLY_NOTIFICATION` against a real database: create a clinic, a real and a test member, three notifications (all deliveries to the test member; deliveries to both; no deliveries) and assert `prisma.notification.findMany({where: NOT_TEST_ONLY_NOTIFICATION})` returns exactly the last two. Also a members-directory test that a created test member's summary has `isTest: true` and a real one `false`.
- [ ] **Step 2: Run** `npx vitest run tests/test-members/test-member.test.ts`. Expected: FAIL (module and column missing).
- [ ] **Step 3: Implement.** Add `isTest Boolean @default(false)` and `@@index([clinicId, isTest])` to `Member`; hand-write the migration; run `npx prisma generate`; create `test-member.ts`; add `isTest` to `selection()`, `MemberSummary`, `toSummary`, `toMemberSummary`, `toStaffMemberSummary`, `toAdminMemberSummary`. Confirm the public `/wallet/passes/:code` mapper does not include it.
- [ ] **Step 4: Run** the new test, then `npm run typecheck && npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(members): Member.isTest, shared filters, isTest in member shapes`.

---

### Task 2: Clinic figures exclude test members (backend)

**Files:**

- Modify: `src/modules/dashboard/dashboard.service.ts` (`clinicOverview`: member.count, both paidVisit.aggregate, walletObject.count (`member: { clinicId, ...REAL_MEMBER }`), pointsTransaction findMany/aggregate x2/count, memberReward.findMany, paidVisit.groupBy top clients, referral.count x2 via `REFERRAL_BOTH_REAL`, reviewFeedback.count), `src/modules/onboarding/onboarding.service.ts` (~~:1023 aggregate and ~~:1033 groupBy), `src/modules/templates/templates.service.ts` (~~:153 `cardsAtSave` member.count), `src/modules/wallet-refresh/refresh-status.ts` (`holders`, eligible, syncedSince, failedSince: one shared predicate), `src/modules/bonos/bono-plan.service.ts` (~~:70, :93, :134 `_count.issued` becomes `issued: { where: { member: REAL_MEMBER } }`; leave `removePlan` ~:151 unfiltered), `src/modules/wallet-refresh/clinic-card-refresh.ts` (return real-only count, still enqueue all), `src/modules/review-feedback/review-feedback.service.ts` (`listRated` hides test ratings)
- Test: `tests/test-members/clinic-figures.test.ts`

**Interfaces:**

- Consumes: Task 1 helpers.
- Produces: `clinicOverview(clinicId)` and the other functions return figures identical to those of a clinic with no test members.

- [ ] **Step 1: Write the failing test.** Seed a clinic with real members, paid visits, points, a reward redemption, a counted referral, a wallet object, a rating and a bono; record the outputs of `clinicOverview`, the recalibration inputs, `refresh-status`, bono plan `issuedCount`, `cardsAtSave` computation and `listRated`. Add a test member with a paid visit, points, a reward, a wallet object, a rating, a bono and a test-to-test referral. Assert every output is deep-equal to the recorded one; assert the test member's own balance and rewards are still readable (not zero); assert `removePlan` on a plan held only by a test member retires it instead of deleting; assert the card refresh enqueues the test member's card but reports only the real count.
- [ ] **Step 2: Run** `npx vitest run tests/test-members/clinic-figures.test.ts`. Expected: FAIL with figures that include the test member.
- [ ] **Step 3: Implement** the filters listed under Files. Keep `dashboard.service.ts:277` (name lookup of already-filtered ids) unchanged.
- [ ] **Step 4: Run** the new test, then `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(metrics): clinic figures exclude test members`.

---

### Task 3: Platform and admin figures exclude test members (backend)

**Files:**

- Modify: `src/modules/dashboard/platform-metrics.service.ts` (shared `member` and `visit` filter objects get the test filter; hand filters on memberReward, pointsTransaction REDEEM, referral via `REFERRAL_BOTH_REAL`, reviewFeedback, `notification.count` broadcasts via `NOT_TEST_ONLY_NOTIFICATION`; raw SQL `tierRows`: `AND m."isTest" = false` and exclude test visits in the CTE; raw SQL `deliveryRows`: join `Member` and require `isTest = false`), `src/modules/dashboard/dashboard.service.ts` (`platformOverview` member count), `src/routes/v1/admin-clinics.route.ts` (the four `_count` selects become `members: { where: { erasedAt: null, isTest: false } }`; `listAdminMembers` ~:532 tags via `isTest`, adds `kind` support through `memberKindWhere`, default `all`)
- Test: `tests/test-members/platform-figures.test.ts`

**Interfaces:** Consumes Task 1 helpers. Produces `platformMetrics()`, `platformOverview()`, admin clinic list `members` count, unchanged by test members; admin member rows carry `isTest`.

- [ ] **Step 1: Write the failing test** like Task 2's, for `platformMetrics()` (read every field, including the tier table and delivery table), `platformOverview()`, and the admin clinic list; include a test member with a visit, a reward, a rating, a delivery, and a test-only broadcast. Assert unchanged; assert `/admin/members` returns the test member with `isTest: true`; assert `averagePerMemberCents` follows the real total.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** the filters.
- [ ] **Step 4: Run** the test, then `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(metrics): platform and admin figures exclude test members`.

---

### Task 4: Referrals match by kind at every step (backend)

**Files:**

- Modify: `src/modules/onboarding/runtime/referral.service.ts` (`register()`), `src/modules/onboarding/runtime/visit.service.ts` (`countReferral` ~:1086-1150: re-check both flags; rank count at ~:1121 uses `REFERRAL_BOTH_REAL`-equivalent on the counted rows of the same kind), `src/modules/members/member-directory.service.ts` (`referralSummary` ~~:326), `src/modules/notifications/automations/triggers/referral-promo.trigger.ts` (~~:50)
- Test: `tests/test-members/referrals.test.ts`

**Interfaces:**

- `register()` gains a refusal result `{ registered: false, reason: "KIND_MISMATCH" }` when `referrer.isTest !== referred.isTest`; no `Referral` row, no welcome credit. Existing return shape otherwise unchanged.
- `countReferral(...)`: if the pair's flags differ, returns without setting `countedAt`, without a reward, without rank.

- [ ] **Step 1: Write the failing test.** real/real referral registers, counts at first treatment payment, rewards, ranks (existing behaviour kept); test/test registers, counts, rewards the test referrer and ranks among test only; real referrer + test referred and test referrer + real referred are refused (no row, no credit); a pre-existing mismatched `Referral` row written directly into the database is skipped by `countReferral` (no reward, no rank, `countedAt` null); referral counts in `clinicOverview` and `referralSummary` ignore any row with a test side.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the test, then `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(referrals): test and real members never reward each other`.

---

### Task 5: Member directory: kind filter, split counts, real-only tiers (backend)

**Files:**

- Modify: `src/modules/members/member-directory.service.ts` (`searchWhere` ~:249, `list`, `count` ~:197, `tiers()` ~:207, new `kindCounts(clinicId)`), `src/routes/v1/member-directory.route.ts` (query schema gains `kind`; set headers `X-Total-Count`, `X-Real-Count`, `X-Test-Count`; add the three header names to any CORS exposed-headers list found by grep)
- Test: `tests/test-members/directory.test.ts`

**Interfaces:**

- `MemberDirectoryService.list/count({ clinicId, query?, tier?, kind?: MemberKind, limit, offset })`; `tiers(clinicId, kind: MemberKind = "real")`; `kindCounts(clinicId): Promise<{ real: number; test: number }>` (ignores erased members).
- Route default `kind=all`; `X-Total-Count` = count for the full query including kind; `X-Real-Count`/`X-Test-Count` = `kindCounts`.

- [ ] **Step 1: Write the failing test** (HTTP through `buildApp`, as in `tests/members`): list default returns real and test with `isTest` set; `kind=real` and `kind=test` filter; `X-Total-Count` matches the filtered query and the last page is reachable; `X-Real-Count`/`X-Test-Count` ignore `q`, `tier` and `kind`; `tiers()` counts real only and `kind=test` counts test only; erased members excluded from all.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the test, then `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(members): kind filter and split counts in the directory`.

---

### Task 6: Notifications: classification, counts, quota, status, audience split (backend)

**Files:**

- Modify: `src/modules/notifications/notification.service.ts` (`memberCount` ~:1351 split into `memberCount` (sends, unchanged semantics) and `realMemberCount`; broadcast audit `recipientCount` ~:233-239 and `countsFor` ~:1494 use the real count; `countManualNotification` ~:1534 becomes `countManualNotification(notificationId: string)` and increments `notificationsUsedThisMonth` only when the notification is not test-only (has at least one delivery and not every delivery is to a test member); callers at ~:848 and ~:1478 pass the id; `refreshNotificationStatus` ~~:1396 derives status from real deliveries when any exist, from all deliveries when the notification is test-only; new `countSegment(clinicId, segment)` = `resolveSegment` filtered to real members), `src/modules/notifications/audience.service.ts` (`withCount` ~~:89 uses `countSegment`), `src/modules/notifications/dispatch.service.ts` (~~:152 `recipientCount` real-only), `src/modules/notifications/automation-report.service.ts` (~~:178-189, ~:243-250, ~:329-337, ~:386-393, ~:427-431: `NOT_TEST_ONLY_NOTIFICATION` on notification queries; candidate and delivery-name queries exclude test members), `src/modules/dashboard/platform-metrics.service.ts` (already handled in Task 3)
- Test: `tests/test-members/notifications.test.ts`

**Interfaces:**

- Consumes: Task 1 helpers. Produces: `countSegment`, `realMemberCount`, `countManualNotification(notificationId)`.

- [ ] **Step 1: Write the failing test.** (a) A test visit's POINTS notification leaves `totalNotificationsSent`, `sentAllTime`, `lastAutomationSentAt` and `recentBirthdayNotifications` of the automation report unchanged. (b) A SINGLE send to a test member leaves `notificationsUsedThisMonth` unchanged; a SINGLE to a real member increments it; a segment send reaching one real and one test member increments it once. (c) A segment whose real delivery fails and test delivery succeeds ends `FAILED` (uncounted), not `PARTIAL_FAILED`. (d) `AudienceService.withCount` and the broadcast audit `recipientCount` exclude test members while the send still creates a delivery for the test member. (e) A notification with no deliveries is not test-only.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the test, then `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(notifications): test-only sends never count; audience counts exclude test members`.

---

### Task 7: Test-only sends and review-request suppression (backend)

**Files:**

- Modify: `src/modules/notifications/notification.service.ts` (`NotificationSegmentInput` gains `testOnly?: boolean`; `resolveSegment` ~:1238 restricts to test members when set; `assertBroadcastCapacity` ~~:1310 skipped when the audience is `testOnly`), `src/modules/notifications/notification.schema.ts` or wherever the segment zod schema lives (accept `testOnly`), `src/modules/notifications/automations/triggers/review-request.trigger.ts` (~~:91 `notifyIfDue` returns null when the member is a test member, in addition to the existing sandbox-clinic check), `rating-page.trigger.ts` (same suppression where it sends a review prompt, keep rating collection working)
- Test: `tests/test-members/test-only-sends.test.ts`

**Interfaces:** Consumes Task 6. Produces segment criterion `testOnly`.

- [ ] **Step 1: Write the failing test.** A `testOnly` segment resolves only test members (with consent); three real broadcasts exhaust the 24h limit but a `testOnly` send still succeeds; a `testOnly` send leaves the quota unchanged; `notifyIfDue` for a test member queues nothing and for a real member still queues; with no test members `testOnly` resolves nobody.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the test, then `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(notifications): testOnly segment; no review requests for test members`.

---

### Task 8: Creation and identity rules (backend)

**Files:**

- Modify: `src/routes/v1/members.route.ts` (`staffMemberSchema` ~:157 gains `isTest`, `birthDate`, `sex`, `referralCode`; `/members/pass` ~:484-535: match by email or phone, then if `existing.isTest !== isTest` answer 409 `MEMBER_KIND_MISMATCH` and write nothing; create sets `isTest`, `consentMarketing: isTest`, `birthDate`, `sex`; after create call the referral registration with the code when present; public sign-up route ~:780-808 ignores and rejects a body containing `isTest` with 400), `src/modules/members/membership.service.ts` (`signUpMember` ~:40-111: when the match by phone or email is a test member, throw a typed error mapped to 409 `TEST_MEMBER_CONTACT` before any update), `src/modules/members/membership.schema.ts` (`memberUpdateSchema` ~:327 stays without `isTest`; add a `.strict()`-style rejection or explicit strip so a PATCH carrying `isTest` never writes it), `src/routes/v1/member-pass.route.ts` and the public pass mapper (no `isTest`)
- Test: `tests/test-members/creation.test.ts`

**Interfaces:** Consumes Task 4 (`register()` result). Produces the contract errors listed in Global Constraints.

- [ ] **Step 1: Write the failing test** (HTTP): staff add with `isTest: true` creates a member with `isTest`, `consentMarketing: true`, optional `birthDate` and `sex` stored; a staff add with `isTest: true` whose email matches a real member returns 409 `MEMBER_KIND_MISMATCH` and the real member's name, email, phone and counters are unchanged; the reverse (real add matching a test member) also 409; public sign-up with `isTest: true` in the body returns 400 and creates nothing; public sign-up whose phone matches a test member returns 409 `TEST_MEMBER_CONTACT` and leaves the test member's counters untouched; PATCH with `isTest` in the body leaves the flag unchanged; `GET /wallet/passes/:code` JSON has no `isTest`; a test create with a test member's referral code registers a test-to-test referral, with a real referrer's code it creates the member without a referral and says so in the response.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the test, then `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(members): staff-created test members and identity rules`.

---

### Task 9: Ops scripts and the guard test (backend)

**Files:**

- Modify: `scripts/report-notification-automations.ts` (~~:55, :73, :100, :127: same filters as the automation report), `scripts/refresh-wallet-cards.ts` (~~:55, :60: report real counts, still process all)
- Create: `tests/test-members/guard.test.ts`, `tests/test-members/guard-allowlist.ts`

**Interfaces:** Produces a static guard: scan every `.ts` under `src/` and `scripts/` for `.count(`, `.aggregate(`, `.groupBy(`, `_count`, `$queryRaw`, `$queryRawUnsafe` and `.findMany(` immediately followed by `.length`, on the models `member`, `paidVisit`, `pointsTransaction`, `memberReward`, `memberSaving`, `memberBono`, `referral`, `reviewFeedback`, `notification`, `notificationDelivery`, `walletObject`, `passClaim`, `memberWalletMessage`. Each hit must either contain one of the filter tokens (`isTest`, `REAL_MEMBER`, `REAL_VISIT_MEMBER`, `REFERRAL_BOTH_REAL`, `NOT_TEST_ONLY_NOTIFICATION`, `memberKindWhere`) within the same call, or appear in `guard-allowlist.ts` as `{ file, snippetStartsWith, reason }`.

- [ ] **Step 1: Write the guard test** and run it. Expected: FAIL, listing every unfiltered aggregate.
- [ ] **Step 2: Triage.** For each hit: filter it (if it is a figure) or add an allow-list entry with a one-line reason (maintenance scripts, advisory locks, per-member reads, `removePlan`, per-member allowance checks, `walletInfrastructure`, the name lookup at `dashboard.service.ts:277`). Do not allow-list a figure.
- [ ] **Step 3: Update the two ops scripts.**
- [ ] **Step 4: Run** `npx vitest run tests/test-members/guard.test.ts` then `npm test`. Expected: PASS. Prove the guard bites: temporarily remove one filter, see it fail, restore.
- [ ] **Step 5: Commit** `test(members): guard against unfiltered member aggregates; ops scripts`.

---

### Task 10: Isolation acceptance test (backend)

**Files:**

- Create: `tests/test-members/isolation.test.ts`, `tests/test-members/isolation-fakes.ts` (reuse `tests/sandbox/isolation-fakes.ts` providers via import if compatible, else a thin copy)

**Interfaces:** Consumes everything above. Follows the pattern of `tests/sandbox/isolation.test.ts` (real app over HTTP, real database, recording fakes for Apple, Google, APNs and `fetch`, background work drained before each snapshot).

- [ ] **Step 1: Write the test.** Seed a clinic (real members, visits, points, a redeemed reward, a counted real referral, ratings, a bono, notifications, a non-zero quota) and a bystander clinic. Snapshot S0 of: `clinicOverview`, the other clinic figures, `/admin/overview`, `platformMetrics`, admin lists, audience and audit counts, `notificationsUsedThisMonth`, `cardsAtSave`, the automation report, directory headers (`X-Real-Count`), tier counts. Then, as staff, drive test members through: creation (including a request matching a real client's email, which must 409 and change nothing), pass issue, a paid visit, points, a tier change, a reward redemption, a bono, a rating, a SINGLE send, a segment send, a `testOnly` broadcast, a test-to-test referral and a cross referral. Snapshot S1.
- [ ] **Step 2: Assert** S1 deep-equals S0 for every figure; the test member's own balance, tier, rewards, deliveries and wallet object are real and non-zero; the cross referral wrote no row and no credit, the test-to-test one did; no review request was queued for a test member; public sign-up rejects `isTest`; a sign-up matching a test member gets 409; the directory lists test members tagged with a reachable last page; every provider call named only ids of this clinic's members.
- [ ] **Step 3: Run** `npx vitest run tests/test-members/isolation.test.ts`. Expected: PASS (if it fails, fix the earlier task's code, never the test). Then run `npm run lint && npm run format:check && npm run typecheck && npm test && npm run build`.
- [ ] **Step 4: Commit** `test(members): isolation acceptance test for test members`. Push the branch and open the backend PR as Hrit99 (title "feat: test members (flagged members that never count)"; body summarises the spec, the contract and the guard test).

---

### Task 11: Frontend: types, proxy hardening, points route (frontend)

**Files:**

- Modify: `src/lib/api-client.ts` (`Member` gains `isTest?: boolean`; `getMembersPage` ~:1040-1075 passes `kind` and reads `X-Real-Count` and `X-Test-Count`; `addMemberAsStaff` ~:1622 takes `{ name, phone, email, birthDate?, sex?, referralCode? }`), `src/lib/staff-api.ts` (add `X-Real-Count`, `X-Test-Count` to `FORWARDED_HEADERS`), `src/app/api/staff/members/route.ts` (POST: guard is owner or manager only (use the `requireSandboxSession`-style literal role check in `src/lib/staff-guard.ts`, renamed `requireOwnerOrManagerSession`), hard-sets `isTest: true`, schema accepts name, phone, email, birthDate, sex, referralCode and strips everything else; GET forwards `kind`), `src/app/api/staff/members/[memberId]/route.ts` (PATCH forwards only the `UpdateMemberInput` keys, drops anything else including `isTest`), `src/lib/admin-clinic-staff-paths.ts` and `src/app/api/admin/clinics/[clinicId]/staff/[...path]/route.ts` (same field whitelist for member PATCH), `src/app/api/staff/members/[memberId]/points/route.ts` (look the member up with `GET .../members/:id`, not the first 50 rows)
- Test: `src/app/api/staff/members/route.test.ts` or `src/lib/*.test.ts` following existing test files (node:test)

**Interfaces:** Consumes the HTTP contract. Produces `requireOwnerOrManagerSession(request)` and the proxies above.

- [ ] **Step 1: Write failing tests** for pure helpers extracted where route handlers are hard to unit-test: `pickMemberPatch(body)` keeps only allowed keys and drops `isTest`; `testMemberBody(parsed)` always returns `isTest: true` and drops unknown keys; the role check rejects `staff` and `voone_admin` and accepts `owner` and `manager`. Test the points handler's lookup uses the single-member URL (inject a fake `staffFetch`).
- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test`, `npx eslint`, `npx tsc --noEmit` (known pre-existing `PageProps` errors excluded). Expected: PASS.
- [ ] **Step 5: Commit** `feat(members): test-member proxies, field whitelist, points lookup by id`.

---

### Task 12: Frontend: members table, tags, create form, CSV (frontend)

**Files:**

- Modify: `src/features/members/api/useMembers.ts` (`usePagedMembers`, `useMemberTiers`, `fetchAllMembers` take and key on `kind`; `useAddMember` invalidates `admin-members`, `audiences`), `src/components/dashboard/members-table.tsx` (Todos / Reales / Test control; line "N miembros · M de prueba" from `X-Test-Count`; empty-state logic respects `kind`; "Test" badge in `MemberRow`; Test column in the export), `src/components/dashboard/settings-actions.tsx` (`MembersCsvExport`: Test column, use `fetchAllMembers` instead of the 200 cap), `src/components/dashboard/test-member-creator.tsx` (form: name, phone, email, optional birthday and referral code; success line carries the tag; hidden when `useStaffScope().clinicId` is set; delete-member copy updated: "no se puede deshacer; para corregir un miembro de prueba, bórralo y vuelve a añadirlo"), `src/components/dashboard/member-detail.tsx` (tag next to the title)
- Create: `src/components/shared/test-badge.tsx` (`<TestBadge />`, text "Test")
- Test: `src/lib/member-kind.test.ts` for the pure helpers (`kindLabel`, `emptyStateFor(kind, counts)`, `csvRow(member)`)

**Interfaces:** Consumes Task 11 client functions. Produces `TestBadge`, `kind` in query keys.

- [ ] **Step 1: Write failing tests** for the pure helpers: empty state with zero real members and `kind=real` returns "sin resultados" (not "aún no hay miembros" when test members exist); csv row has the Test column; label strings.
- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement.** Read `node_modules/next/dist/docs/` for any Next API you touch.
- [ ] **Step 4: Run** `npm test`, `npx eslint`, typecheck. Expected: PASS.
- [ ] **Step 5: Commit** `feat(members): Test tag, kind filter, create form and CSV column`.

---

### Task 13: Frontend: metrics pages, tags elsewhere, cache, copy (frontend)

**Files:**

- Modify: `src/app/(dashboard)/dashboard/metrics/page.tsx` and `src/app/(admin)/admin/clinics/[clinicId]/analitica/page.tsx` (+ `src/lib/admin-api.ts` ~:96): request `kind=real`, take `totalMembers` from `X-Real-Count`; `src/lib/member-metrics.ts` `buildMetrics` also drops `isTest`; `src/components/dashboard/scan-to-credit.tsx` (tag in the match list, visit-sheet header, camera overlay and notices), `src/components/admin/member-search.tsx` (tag), `src/app/(admin)/admin/notifications/[clinicId]/page.tsx` (tag next to birthday, bono and delivery names when the backend returns `isTest`; if the report payload lacks it, add it in the backend report in the same PR pair), `src/components/dashboard/template-form.tsx` and `src/features/templates/api/useTemplateRefreshStatus.ts` (copy and stop condition use the same real-only counts), `src/components/shared/bono-plans-editor.tsx` and `src/components/admin/services/bono-plans-admin-editor.tsx` (delete copy no longer claims "sin clientes" when only test members hold the plan, if the payload exposes it; otherwise keep neutral wording), `communications-page-client.tsx` and `members-table.tsx` audience copy: one line "Los miembros de prueba reciben los envíos pero no se cuentan.", `src/features/members/api/useUpdateMember.ts` and the delete hook invalidate `admin-members`, `audiences`, bono plans, template refresh status, recalibration
- Test: `src/lib/member-metrics.test.ts` (extend)

**Interfaces:** Consumes Tasks 5, 11, 12.

- [ ] **Step 1: Write failing tests**: `buildMetrics` with a list containing test members returns totals and top clients without them; the metrics page data function requests `kind=real` (inject fake fetch) and uses the real count header for the total.
- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement.** If the backend automation report lacks `isTest` on candidate and delivery names, add it there (backend task commit on the same branch) and note it in the PR.
- [ ] **Step 4: Run** `npm test`, `npx eslint`, typecheck, `npm run build`. Expected: PASS. Manually check `npm run dev` rendering of the members page against the local backend with a seeded test member if the local stack is available; otherwise state that it was not run.
- [ ] **Step 5: Commit** `feat(metrics): real-only figures on the metrics pages, tags and cache fixes`. Push and open the frontend PR as Hrit99.

---

### Task 14: Retire the twin, step one (backend)

**Files:**

- Create: `scripts/wipe-sandbox-twins.ts` (lists every `Clinic` with `isSandbox: true`, prints id, name, member count, last activity; with `--apply` wipes each through the existing `src/modules/sandbox/sandbox.wipe.ts` entry point; default is dry run)
- Modify: `.railway/railway.ts` (`SANDBOX_ENABLED: "false"`), `docs/superpowers/specs/2026-12-29-test-members-design.md` (status line: approved and built; link to the PR)
- Test: `tests/test-members/wipe-script.test.ts` (dry run changes nothing; `--apply` empties a seeded twin and leaves the real clinic untouched)

- [ ] **Step 1: Write the failing test.** **Step 2: Run, FAIL.** **Step 3: Implement.** **Step 4: Run** the test and the full CI set. Expected: PASS.
- [ ] **Step 5: Commit** `chore: retire the Modo prueba twin (flag off, wipe script)`. Do NOT run the script against production and do NOT change the live Railway variable: that happens only after Hritik merges and confirms. Removal of the sandbox module and the column drop is a later PR, not part of this plan.
