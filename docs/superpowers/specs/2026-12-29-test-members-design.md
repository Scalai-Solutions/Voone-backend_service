# Test members: real members that never count

Status: approved and built. PR link added when the PR is opened. Replaces `2026-12-07-sandbox-clinic-design.md` (the "Modo prueba" twin clinic).
Scope: backend (`Voone-backend_service`) and frontend (`Voone-frontend_service`).
Marking: **(decided)** came from Hritik or the Voone team. **(my call)** is mine and open to correction.

## Intent

Feedback on Modo prueba (decided): a test member has everything a normal member has (points, tiers, prizes, notifications). Nothing they do counts towards the clinic's metrics, and nothing they do touches real data. Test members appear in the Members list with a "Test" tag.

A test member lives in the real clinic, next to real members, as one flag on the member (`Member.isTest`). The twin clinic is retired (decided), and a referral pays out only when both people are real or both are test (decided).

Success means:

- A clinic can add a test member, give them a pass, scan them, pay a visit, earn points and a tier, redeem a prize and receive notifications, exactly as a client would.
- No clinic figure moves, and no real member, referral, reward, counter or message is changed, because of them. The Voone admin and platform totals do not move either.
- The clinic always sees which members are test.

## What the audit changed

v1 said "about 60 one-line filters" and "`countReferral` needs no change". Both were wrong. The audit found:

- A staff add of a test member with a real client's email or phone would **rename and rewrite that real client** (the staff-add route matches by email or phone and updates).
- A **referral can be turned into a cross-reward through the toggle**: mark someone test between sign-up and first payment, and the real referrer still gets a reward and a rank.
- `Notification`, `NotificationAuditLog` and `TemplateChange` have **no member relation**, so the `member: { isTest: false }` filter does not exist for them. Several stored counters (`notificationsUsedThisMonth`, `cardsAtSave`, `recipientCount`) are written once and **cannot be repaired by a later toggle**.
- Audience counts and sends share one function, so a naive filter would stop test members receiving sends.
- Staff-created members have `consentMarketing: false`, so test members could not receive single or segment sends at all.
- Review requests would carry a real Google-review link; the twin used to block them.
- Frontend: the metrics pages build their figures from a **50-row list** where testers (newest members) sit on top, so a client-side filter gives wrong totals. Two proxy routes forward raw browser bodies. The points route looks the member up in the first 50 rows and fails for any member outside them (an existing bug that more members make worse).

The rules below fix each of these.

## Approach

A `Member.isTest Boolean @default(false)` in the real clinic, with every figure excluding it. Rejected: keeping the twin as well (two systems, and a twin cannot show a test member in the real list).

Safety comes from three things: the filters and the isolation test land before any screen can create a test member; the flag is fixed at creation (below), so history never changes sides; and a broad guard test catches any later aggregate that forgets the filter.

## Rules

### R1. The flag is set once, at creation, and never toggled (my call, changed from v1)

v1 allowed owner and manager to mark or unmark an existing member. The audit shows this cannot be made safe: a toggle rewrites history in read-time figures but not in stored values (monthly quota, `cardsAtSave`, audit `recipientCount`, referral rewards already issued, `countedAt` and rank). It also lets a client be hidden from the clinic's revenue with no record.

- Created only by the staff add path, by owner or manager. The Next proxy sets `isTest: true` itself and ignores any browser value. The public sign-up never accepts the flag and the backend rejects it.
- No toggle. To turn a mistake into a real member, delete the test member and add them again. Deleting keeps their rows excluded (the flag stays on the erased row).
- The generic member PATCH forwards only a fixed list of fields and drops `isTest`; the admin staff proxy does the same.

### R2. Identity: a test member can never overwrite or capture a real person

- Staff add with `isTest` compares the match by email or phone with the request. If the matched member's flag differs, the route answers 409 and writes nothing (never updates a real member to test, or a test member to real).
- Staff adds of test members and member PATCH keep emails apart too: a PATCH to an email a live member of the other kind holds answers 409 `MEMBER_KIND_MISMATCH`, and a staff test add whose email is another test member's, with a phone that is not theirs, answers 409 `MEMBER_EMAIL_IN_USE` (the same tester added again by phone is still a 200 update; a created member is a 201).
- A public sign-up whose phone or email matches a test member answers 409 with a plain message; it does not bump the test row's counters or silently skip the client's pass. Staff delete the test member and the client signs up.
- Test members should use the tester's own phone or email, because they must receive the pass and the messages.

### R3. Referrals: pairs must match, checked at every step

- `register()` refuses when `referrer.isTest !== referred.isTest` (no `Referral`, no welcome credit).
- `countReferral` re-checks both flags and skips a mismatched pair (defence, since the flag cannot change after creation but the check costs one comparison).
- Every referral figure filters **both** sides (`referrer` and `referred`): `clinicOverview` referral counts, platform referral counts and rank, `referral-promo.trigger`, the directory's `referralSummary`, and the rank count in `countReferral`.
- Test-to-test must be reachable: the staff test-create accepts an optional referral code, so the acceptance test can create a test-to-test referral.

### R4. Notifications: test members receive, nothing counts

Test members receive every message a normal member does (points and tier alerts, automations, single, segment, broadcast).

- **Consent.** A test member is created with `consentMarketing: true` (the tester consents for themselves) and the staff add accepts optional `birthDate` and `sex`, so single and segment sends, the birthday automation and age and sex segments can be tried.
- **Classification of a notification.** A notification is "test-only" when it has at least one delivery and every delivery is to a test member. Notifications with no deliveries (legacy shared-class broadcasts, unfanned broadcasts, empty segments) are not test-only.
- **Counts and reports exclude test-only notifications** with `NOT: { deliveries: { some: {}, every: { member: { isTest: true } } } }`: platform `communications.broadcasts`, the automation report (`recent`, `totalNotificationsSent`, `sentAllTime`, birthday and bono candidates, delivery names) and its ops script. A test visit creates one POINTS or TIER notification; those no longer move `lastAutomationSentAt` or the totals.
- **Quota.** `countManualNotification` takes the notification id and increments `notificationsUsedThisMonth` only when the notification is not test-only. A mixed send counts once, as today. Status (`SENT`, `PARTIAL_FAILED`, `FAILED`) is derived from real deliveries only, so a test card cannot change whether a real send counts.
- **Audience counts and sends are split.** `resolveSegment` stays the send path. A new `countSegment` excludes test members and feeds `AudienceService.withCount`, the broadcast audit `recipientCount` and `countsFor`. One shared `memberCount` helper serves both today, so it is split too.
- **Test-only sends.** A new `testOnly` segment criterion lets a clinic try a broadcast on its test members without messaging clients. It does not use the clinic's 3 broadcasts per 24 hours and never touches the quota.
- **Review requests are suppressed for test members** (my call, the twin did the same): the message carries a real Google-review link. A rating left on the rating page is excluded from every figure.

### R5. Every figure, with the filter that fits it

| Area                 | Filter                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Where                                                                                                                                                                        |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Per-member tables    | `member: { isTest: false }`                                                                                                                                                                                                                                                                                                                                                                                                                             | `WalletObject`, `NotificationDelivery`, `MemberWalletMessage`, `ReviewFeedback`, `PointsTransaction`, `MemberSaving`, `PassClaim`, `PaidVisit`, `MemberBono`, `MemberReward` |
| Referrals            | `referrer` and `referred` both `isTest: false`                                                                                                                                                                                                                                                                                                                                                                                                          | R3                                                                                                                                                                           |
| Clinic overview      | all 14 aggregates                                                                                                                                                                                                                                                                                                                                                                                                                                       | `dashboard.service.ts` `clinicOverview`                                                                                                                                      |
| Other clinic figures | recalibration (two queries: aggregate and groupBy), `cardsAtSave`, wallet refresh `eligible`, `syncedSince`, `failedSince` (the same predicate everywhere, because the UI stops polling when synced plus failed reaches `cardsAtSave`), bono `issuedCount` (`removePlan` keeps counting every bono: it is a safety check, so a test bono retires a plan instead of deleting it), card refresh `queued` count (real-only; every card is still refreshed) | `onboarding.service.ts`, `templates.service.ts`, `refresh-status.ts`, `bono-plan.service.ts`, `clinic-card-refresh.ts`                                                       |
| Voone platform       | the shared `member` and `visit` filters in `platform-metrics.service.ts`, hand filters on rewards, redemptions, referrals, ratings, and the two raw SQL queries (`AND m."isTest" = false`, and the delivery query joins `Member`), `platformOverview`, admin clinic `_count.members`, admin clinic and member lists                                                                                                                                     | `platform-metrics.service.ts`, `dashboard.service.ts`, `admin-clinics.route.ts`                                                                                              |
| Member directory     | list shows everyone with `isTest`. `X-Total-Count` stays the full total (it drives pagination); a new `X-Real-Count` and `X-Test-Count` carry the split; `tiers()` counts real members only                                                                                                                                                                                                                                                             | `member-directory.service.ts`, `member-directory.route.ts`                                                                                                                   |
| Reviews              | `listRated` tags or hides test ratings                                                                                                                                                                                                                                                                                                                                                                                                                  | `review-feedback.service.ts`                                                                                                                                                 |

Deliberately not excluded: per-member balances and ledger reads, tier placement after a programme swap, per-member allowance checks in `visit.service.ts`, card refresh itself, the maintenance scripts that must see every member, and `walletInfrastructure`'s global FAILED count (a failure on a test card is a real infrastructure signal) (my call). Billing is clean: it counts programmes, not members, and bills quantity 1. One side effect to accept: if a clinic's payment lapses, it also cannot add test members or record test visits (the twin was exempt).

### R6. Guard test (broader than v1)

A test scans all of `src` and `scripts` for `.count(`, `.aggregate(`, `.groupBy(`, `_count`, `$queryRaw`, and `findMany(...).length` on the member-derived models and notifications, and fails on any occurrence not in a documented allow-list with a reason. A new aggregate added later fails the build until it is filtered or listed.

## Screens (frontend)

- **Tag.** A "Test" badge on the members table row, member page, scan result (match list, visit sheet, camera overlay and notices), the create form's result line, the admin member search, and in the admin notification report next to birthday, bono and delivery names. The public pass payload never exposes `isTest`.
- **Filter and totals.** Todos (default), Reales, Test, as a **server parameter** (`kind`) on the page query, its cache key, the tier counts and the CSV call. The line reads "N miembros · M de prueba", with M from `X-Test-Count`, and the empty-state logic respects the filter (zero real members with Reales selected is not "no members yet").
- **Metrics pages** (clinic metrics and admin analytics) request `kind=real` from the backend and take the total from `X-Real-Count`; `buildMetrics` also drops `isTest` as a second check. They no longer read the newest 50 rows of a list that has testers on top.
- **Create.** "Añadir miembro de prueba" form with name, phone and email (the tester's own), optional birthday and referral code. Route guard is owner or manager only. Hidden in the Voone admin view of a clinic (no clinic scope). The proxy hard-sets `isTest: true`.
- **Fixes to existing code the feature depends on:** the points route reads the member by id instead of looking in the first 50 rows; both CSV exports (members table and Settings) gain the Test column, and Settings stops capping at 200; delete-member copy and cache invalidation (`admin-members`, audiences, bono plans, template refresh status, recalibration) after create and delete; template-refresh and bono copy that counted test members; one line of audience copy saying test members receive sends but are not counted.
- **Tour.** A clinic with only test members is treated as having members (my call).

## Retiring the twin

1. Ship test members with the twin untouched; both coexist briefly.
2. Set `SANDBOX_ENABLED=false` (the menu entry disappears; the IaC file changes in the same PR).
3. A one-off ops script lists every twin and wipes its data through the existing `sandbox.wipe` path. I cannot read the production database, so it reports what it found.
4. A follow-up PR removes the sandbox module, `voone_sandbox` cookie, banner, proxy routes and guards, then a migration drops `Clinic.isSandbox` and `sandboxOfId`. The `isSandbox: false` filters stay until that drop.

## Goals, non-goals, anti-goals

Goals: everything above. Non-goals: a clean-room reset, a separate dataset, billing for test members, Voone-admin impersonation, converting a member between real and test.

Anti-goals, any of which is a failure even if it works:

- A test member's activity moves any clinic or platform figure, stored counters included.
- A test action changes a real member (name, contact details, history, rewards, rank).
- A test member shows up unlabelled to the clinic or to Voone staff.
- A test referral rewards a real person, or the reverse.
- A client or a browser sets the flag.
- A test member can message real clients, or reach the real clinic's Google review page.

## Acceptance test

An isolation test, not a feature test. Seed a clinic with real members, visits, points, rewards, referrals, ratings, bonos, notifications and a quota counter. Snapshot every output: `clinicOverview`, the other clinic figures, `/admin/overview`, platform metrics, the admin lists, audience and audit counts, `notificationsUsedThisMonth`, `cardsAtSave`, the automation report, directory headers and the metrics pages' data. Then run test members through staff creation (including a request that matches a real client's email, which must 409 and change nothing), a paid visit, points, a tier change, a reward redemption, a bono, a rating, a single send, a segment send, a test-only broadcast, a test-to-test referral and a cross referral. Assert:

- every snapshot is identical to before;
- the test member's own balance, tier, rewards, deliveries and wallet object are all real, not zero or skipped;
- the cross referral wrote no row and no credit, the test-to-test one did and paid;
- no review request was queued for a test member;
- the public sign-up rejects the flag, and a sign-up matching a test member gets 409;
- the list returns test members tagged, with correct total and split headers.

## Constraints

- Migration additive and hand-written (column default false, index on `(clinicId, isTest)`). CI: lint, `format:check` (covers `docs/`), typecheck, tests, build, in both repos.
- No setting is needed (my call): nothing changes for a clinic until it creates a test member, and the build order guarantees every filter exists before a test member can.

## Build order

1. Migration, `isTest` in the member shapes, the broader guard test (failing).
2. Backend filters and rules R3 to R5, until the guard test and the isolation test (minus creation) pass.
3. Staff create path (R1, R2, consent, birthday, referral code), public-route rejection; the isolation test goes fully green.
4. Frontend: proxy hardening, `kind` parameter, tags, create form, metrics pages, existing-code fixes.
5. Retire the twin.

## Questions only Hritik can settle

1. **No toggle (R1).** v1 let owner and manager mark or unmark members. I removed it because it cannot be made safe. Confirm that deleting and re-adding is acceptable for fixing a mistake.
2. **Broadcasts to everyone.** I assumed they reach test members (the clinic sees what a client sees) without counting them, and that a `testOnly` send exists for trying a broadcast safely. If a clinic's testers should never receive an "everyone" broadcast, say so and I exclude them from it.
3. **Who creates test members.** Owner and manager only; receptionists see the tag but cannot create one.
