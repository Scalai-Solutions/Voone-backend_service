# Test members: real members that never count

Status: draft for Hritik's review. Nothing is built. Replaces `2026-12-07-sandbox-clinic-design.md` (the "Modo prueba" twin clinic).
Scope: backend (`Voone-backend_service`) and frontend (`Voone-frontend_service`).
Marking: **(decided)** came from Hritik or the Voone team. **(my call)** is mine and open to correction.

## Intent

Feedback on Modo prueba (decided): a test member should have everything a normal member has, such as points, tiers, prizes and notifications. The only difference is that nothing they do counts towards the clinic's metrics. Test members also appear in the Members list with a "Test" tag, so the clinic can tell which ones are test.

That is a different model from the twin clinic. The twin was a separate hidden clinic; a test member lives in the real clinic, next to real members, and is one flag on the member.

Success means:

- A clinic can add a test member, give them a pass, scan them, pay a visit, earn points and a tier, redeem a prize and receive notifications, exactly as a client would.
- No clinic figure moves because of them: member totals, revenue, points, rewards, tiers, referrals, ratings, notification counts and quota, bonos, wallet figures. The Voone admin and platform totals do not move either.
- The clinic always sees which members are test.

## Decided

- **Replace the twin (decided).** The twin, banner, menu entry and cookie go away. One way to test.
- **No cross-rewards (decided).** A referral pays out only when both people are real or both are test. A test member never earns a real referrer a reward or a place in the ranking, and a real member never earns a test member points. Test-to-test referrals work fully.

## Approach

A `Member.isTest` boolean (default false) in the real clinic, with every aggregate excluding it. The first design rejected this because every aggregate needs the filter and a missed one silently pollutes a metric. The feedback needs test members visible in the real Members list with real behaviour, which a twin cannot give, so this design takes that cost and controls it three ways:

1. **The survey is done.** About 85 backend sites: roughly 60 are the same one-line filter (`member: { isTest: false }`, which works because the per-member tables already have a `member` relation; `Referral` uses `referrer`), and about 25 need a decision (below).
2. **Order of work.** The filters and the isolation test land first. The screens that can create a test member land last. A test member therefore cannot exist while any metric is unfiltered.
3. **One test proves it.** An isolation test runs a test member through the whole product and asserts that every metric output is unchanged (see Acceptance test).

Rejected: keeping the twin as well (two test systems to explain, and the twin cannot show a test member in the real list).

## How it works

### The flag

- `Member.isTest Boolean @default(false)`, additive hand-written migration, index on `(clinicId, isTest)` (my call).
- Set only by staff. The public sign-up (`/alta`, `POST /clinics/:slug/members` as a client) never accepts it. Staff add (`POST /clinics/:slug/members/pass`) takes it from a staff-only field; the Next proxy sets it server-side and never trusts a browser value, the way it already sets `consentSource`. Re-adding an existing member never flips the flag.
- Owner and manager can mark or unmark a member as test from the member's page (`PATCH`; staff role cannot) (my call). Every metric is computed from the flag at read time, so a change applies to the member's whole history at once. Marking a member as test removes their past visits and points from every figure; unmarking adds them back. The confirmation dialog says so.

### What a test member does, unchanged

Points and ledger, tiers and placement, rewards and redemption, savings, bonos, wallet pass issue and refresh, referral code, rating page, and all notifications reaching their pass: points and tier alerts, scheduled automations (birthday, bono reminder, referral promo, reward expiring), review requests, and single, segment and broadcast sends that include them (my call: test members are in audiences so the clinic sees what a client sees).

### What never counts

| Area                 | Rule                                                                                                                                                                   | Where (survey)                                                                                                                                                          |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Clinic overview      | Members, revenue (all-time and month), wallet adds, points credited, claw-backs, redemptions, recent activity, top clients, rewards redeemed, referrals, 5-star clicks | `dashboard.service.ts` `clinicOverview`, 14 sites                                                                                                                       |
| Other clinic figures | Recalibration advice, `cardsAtSave`, wallet refresh counts, bono `issuedCount`, rated list                                                                             | `onboarding.service.ts`, `templates.service.ts`, `refresh-status.ts`, `bono-plan.service.ts`, `review-feedback.service.ts`                                              |
| Voone platform       | Totals, revenue, tiers, rewards, referrals, ratings, deliveries, two raw SQL queries, `/admin/overview`, clinic `members` counts                                       | `platform-metrics.service.ts` (shared `member` and `visit` filters cover the first seven), `dashboard.service.ts` `platformOverview`, `admin-clinics.route.ts` `_count` |
| Notifications        | Audience and segment `memberCount`, audit `recipientCount`, sent and delivery counts, automation report                                                                | `notification.service.ts`, `audit.service.ts`, `dispatch.service.ts`, `automation-report.service.ts`                                                                    |
| Quota                | `notificationsUsedThisMonth` is not incremented by a send whose recipients are all test members. A send that also reaches real members counts once, as today           | `countManualNotification`                                                                                                                                               |
| Referrals            | `register()` refuses when `referrer.isTest !== referred.isTest`: no `Referral` row, no welcome credit. `countReferral` then needs no change                            | `referral.service.ts`                                                                                                                                                   |

Not excluded (they must keep working for test members): per-member balance reads, tier placement after a programme swap, per-member allowance checks in `visit.service.ts`, card refresh (`clinic-card-refresh.ts`), the maintenance scripts (`recompute-points`, the backfills), and `walletInfrastructure`'s global FAILED count, which is a real infrastructure signal (my call).

### Members list and screens

- **Tag.** A "Test" badge next to the name in the members table, the member page and the scan result (so reception sees it at once). The Voone admin member lists show it too.
- **Filter.** A control above the table: Todos (default), Reales, Test.
- **Totals.** The page total and the clinic figures count real members only. Because the list shows everything, the table says "N miembros · M de prueba" so the numbers visibly reconcile (my call).
- **CSV export** adds a Test column.
- **Create.** "Añadir miembro de prueba" in Miembros: name, phone and email (a real phone or email of the tester, because they must receive the pass and the notifications; a made-up address gets nothing). It replaces the one-click fake member of the twin.
- **Metrics page.** `buildMetrics(members)` (`src/lib/member-metrics.ts`) computes tier, age, wallet and top-client breakdowns in the browser from the list, so it filters test members out. The list call is also capped at the first 50, which is an existing limit and not changed here.

### Retiring the twin

1. Ship test members with the twin untouched; both coexist briefly.
2. Set `SANDBOX_ENABLED=false` (the menu entry disappears; the IaC file is updated in the same PR).
3. A one-off ops script lists every twin and wipes its data through the existing `sandbox.wipe` path. I cannot read the production database, so the script reports what it found and nothing is assumed.
4. A follow-up PR removes the sandbox module, the `voone_sandbox` cookie, banner, proxy routes and guards, and a later migration drops `Clinic.isSandbox` and `sandboxOfId`. The `isSandbox: false` filters stay until that drop.

## Goals, non-goals, anti-goals

Goals: everything above. Non-goals: a clean-room reset, a separate dataset, billing for test members, Voone-admin impersonation.

Anti-goals, any of which is a failure even if it works:

- A test member's activity moves any clinic or platform figure.
- A test member shows up unlabelled to the clinic.
- A test referral rewards a real person, or the reverse.
- A client can set the flag on themselves (public sign-up, a browser field).
- The flag silently changes a real member's history (re-add, import, PATCH by staff role).

## Acceptance test

An isolation test, not a feature test. Seed a clinic with real members, visits, points, rewards, referrals, ratings, bonos, notifications and a quota counter; snapshot every output: `clinicOverview`, the other clinic figures, `/admin/overview`, `platformMetrics`, admin lists, audience counts, audit counts, `notificationsUsedThisMonth` and the automation report. Add test members; run them through sign-up, a paid visit, points, a tier change, a reward redemption, a bono, a rating, a single send, a segment send, a test-to-test referral and a cross referral. Assert:

- every snapshot is identical to before;
- the test member's own balance, tier, rewards, deliveries and wallet object are all real (not zero, not skipped);
- the cross referral wrote no row and no credit, the test-to-test one did;
- the list returns the test members with `isTest: true`, and the public sign-up route rejects the flag.

A second, cheaper guard: a test lists every `prisma.member`, `paidVisit`, `pointsTransaction`, `memberReward`, `referral`, `reviewFeedback` aggregate in `src/modules/dashboard` and `platform-metrics` and fails if one lacks the filter, so a new aggregate added later is caught (my call).

## Constraints

- Migration additive and hand-written. CI: lint, `format:check` (covers `docs/`), typecheck, tests, build, in both repos.
- No setting is needed (my call): the column defaults to false and nothing changes for a clinic until it creates a test member. The build order above is what keeps that true.

## Build order

1. Migration and the `isTest` field in the member shapes (backend).
2. Metric filters (clinic, platform, admin, notifications quota and counts, referral guard) and the two guard tests.
3. Staff create path, PATCH toggle, public-route rejection; the isolation test goes green.
4. Frontend: tag, filter, totals line, create form, scan and detail tags, CSV, `buildMetrics` filter.
5. Retire the twin (flag off, wipe script), then the removal PR.

## Questions only Hritik can settle

1. **Broadcasts.** I assumed a test member receives segment and broadcast sends like any member, but is not counted in the recipient figures. If the clinic would rather a broadcast to "everyone" never reach its testers, exclude them from audiences instead.
2. **Who can create and toggle.** I assumed owner and manager only. Receptionists (staff role) see the tag but cannot create or change it.
3. **Review requests.** A test member gets the same "rate us" message, and a rating they leave is excluded from the averages, but a Google review they post is real. Keep, or suppress review requests to test members?
