# Modo prueba: a sandbox twin of each clinic

Status: draft for Hritik's review. Nothing is built.
Scope: backend (`Voone-backend_service`) and frontend (`Voone-frontend_service`).
Marking: **(decided)** came from Hritik or the Voone team. **(my call)** is mine and open to correction.

## Intent

Clinics, and the Voone team helping them, need to try the product the way a client would: sign up a member, scan, record a payment, earn points, reach a tier, redeem a reward, install the wallet pass. Doing that in the real clinic pollutes the clinic's real business: member totals, revenue, tier counts, metrics, notification counts, referral rankings. The team first asked for "ghost users" so they could see issues on production for clients without leaving a trace (decided). Hritik has since described it as something we give to clinics: they can check it and do things, but it must not affect their real business, calculations or databases (decided).

Success means three things:

- A clinic owner can switch into "Modo prueba", do everything a client or receptionist does, and see exactly what a real client would see (the clinic's real programme, design and rewards).
- Nothing done in test mode changes any real number, row or person: no real member, no real dashboard figure, no real notification count, no real client contacted, no real referrer rewarded.
- Test mode can never be confused with the real clinic, and can never write to it.

## What we found

There is no test or ghost flag anywhere in the schema or the code, and the tutorial (`src/features/tour`) is a UI overlay with no data behind it, so it cannot be reused. Every query in the app is scoped by `clinicId`. A flag on `Member` would need about nine separate filters, and the visit and points aggregates (`PaidVisit`, `PointsTransaction`) are summed by clinic, not by member, so they would need a denormalised flag too. Erasing a member keeps their ledger, visit, reward and referral rows, so "no trace" is not possible with a flag. Referral rewards are scoped by `clinicId` (`ReferralService.register` filters on it), so a twin cannot reward a real referrer.

## Goals, non-goals, anti-goals

Goals:

- One hidden sandbox clinic per real clinic, created on first use, that copies the real clinic's configuration and starts with no members.
- The owner or manager switches in and out from the profile menu. While in, a permanent banner says so, and every read and write hits the sandbox.
- A reset that deletes everything the sandbox holds and re-copies the real configuration.
- Full isolation proven by a test: run complete flows in the sandbox, then show the real clinic's rows, dashboard, metrics, notification counts, audiences and the platform totals unchanged.

Non-goals for this version:

- Voone staff "view as this member" or impersonation (a separate, read-only tool; see Approaches).
- More than one sandbox per clinic, copying real members, sandbox billing, sandbox for Voone admins.
- Replacing the guided tutorial.

Anti-goals, any of which makes this a failure even if it technically works:

- Test mode writes to the real clinic while the banner says "prueba".
- A real person is contacted: real email, real SMS, or a real client's wallet pass.
- A sandbox row appears in any real number: member totals, revenue, tiers, metrics, quotas, audiences, platform totals, the Voone admin lists.
- The sandbox is reachable by the public (`/alta`, `/club`, public sign-up).
- Creating or resetting a sandbox re-points, changes or deletes a real user, a real wallet class or a real billing record.

## Approaches

1. **A `isTest` flag on `Member` in the real clinic.** The clinic sees its real data and the test member side by side. Rejected: every query that counts members, visits, points, notifications, audiences or revenue needs the filter (the survey listed about nine choke points plus the clinic-wide aggregates), and any query added later has to remember it. It cannot leave "no trace", it cannot stop a test member's referral from rewarding a real referrer without extra rules, and it puts a fake person on the real clinic's real wallet class.
2. **A sandbox twin clinic per real clinic (recommended and chosen by me).** A hidden `Clinic` row linked to the real one, with a copy of its configuration and its own members and data. Isolation comes from clinic scoping that already exists, so the work is a short, enumerable list of guards (below) instead of a filter everywhere. Reset is a clean delete. Cost: the twin has to be excluded from the places that loop over all clinics, the session has to be able to switch clinic safely, and outbound side effects have to be blocked.
3. **One shared Voone demo clinic for everyone.** Simple, but a clinic would see someone else's programme, not their own, which defeats "see exactly what a client would see". Rejected for that reason.
4. **Admin "view as member" (read-only).** The right tool for Voone staff diagnosing a real client's issue, because a twin cannot reproduce a real member's data. It writes nothing, so isolation is trivial. It is a separate piece of work, to be designed after this one (my call).

## How it works

### The twin

- New nullable `Clinic.sandboxOfId` (unique, references the real clinic) and `Clinic.isSandbox` (default false). A real clinic has at most one twin.
- Created lazily on first "Entrar en modo prueba" by a dedicated function, **not** `provisionClinic`: that function upserts an owner `User` and would re-point the real owner's login to the twin. A twin has no `User` rows.
- `isActive = false` (my call). That alone keeps it out of the notification dispatcher (it scans only active clinics), the automation report, `platformOverview`'s clinic count and the admin "active" figures. Staff routes need a resolver that accepts it (see guards).
- Name: `PRUEBA · <real name>`. Slug generated like any clinic. `contactEmail`, `contactPhone` and every `billing*` column are **not** copied (change-request mail and pass emails fall back to them).
- **Copied from the real clinic:** `ClinicTemplate` (design, texts, colours, logo URL; `programName` prefixed `PRUEBA ·`), the catalogue (`CatalogItem`, same `externalId`s, so the programme's item references stay valid), legacy `ClinicTreatment`, the live `OnboardingProgram` (a new row, version 1, same `output`, `answers`, `engineVersion` and generator tag), `BonoPlan`, `ClinicNotificationSettings` (with the daily-run markers cleared), `ClinicAutomation`, `perkValues`, `privacyPolicyVersion`.
- **Never copied:** `WalletClass` (the twin shares the Apple Pass Type, and gets its own Google class created lazily on its first test pass, from its own template), `ClinicBilling`, `BillingInvite`, `User`, `Member` and every per-member table, `Notification`, `NotificationAuditLog`, `ChangeRequest`, locations and audiences.
- **Stale copy.** Nothing re-syncs when the real clinic publishes a new programme or edits its template. The banner shows "Tu programa ha cambiado: reinicia para verlo" when the real programme version or template differs from what was copied, and "Reiniciar" does the re-copy (my call; no automatic re-sync, which would have to re-place test members).

### Switching in and out

- The clinic id never comes from the browser. A server route verifies the real session (owner or manager of the real clinic), asks the backend to resolve or create the twin for that clinic, and sets a signed, HttpOnly `voone_sandbox` cookie. `getCurrentSession` reads it, re-verifies the link, and returns the twin's `clinicId` and `clinicSlug` as the session's clinic, plus `realClinicId`, `realClinicSlug` and `sandbox: true`. NextAuth v4 has no `unstable_update`, and its `update()` takes a client payload, so a cookie override read server-side is the safe route (my call; the builder may instead set a JWT claim from a server-only route, provided the client payload is ignored).
- Because the session is a 30-day login snapshot, the sandbox state must not be copied into the JWT from the browser. Leaving test mode clears the cookie.
- The toggle does a hard navigation, not `router.refresh()`: the React Query cache holds clinic-scoped data under keys that carry no clinic id.
- A permanent banner in `(dashboard)/layout.tsx`, next to the billing banner: "Modo prueba: nada de esto afecta a tu negocio", with Salir and Reiniciar. The tour's stored progress is keyed per user, so it is shared across both contexts; key it by clinic.
- Who may enter: owner and manager of the real clinic (my call).

### Reset

Wipe the twin's data, keep the `Clinic` row and its `ClinicTemplate` row (update the template in place so its Google class survives; recreating it would mint a new Google class on every reset), then re-copy. The wipe reuses steps 1 to 9 of the existing clinic hard-delete (`admin-clinics.route.ts` ~893-945: deliveries, rewards, savings, visits, referrals, ledger, pass claims, wallet objects, members) and adds what the clinic delete only removes by cascade: `Notification`, `NotificationAuditLog`, `ChangeRequest`, `TemplateChange`, and a reset of `notificationsUsedThisMonth` (nothing resets it today). Before deleting members, revoke each wallet object through its provider (as member erasure does), and delete the Apple credential and device-registration rows for the twin's serials, which have no foreign key and would be orphaned. The real clinic's hard delete must wipe its twin first.

## Guards: the short list that makes it safe

**Fail closed.** The worst failure is a write to the real clinic while the banner says "prueba".

1. **Backend scope check on every staff router** (members, member directory, treatments, bonos, onboarding clinic-side, change-requests, images, billing, dashboard, templates, points, admin clinic GET and PATCH). Today only notifications, audiences and clinic-users compare `x-voone-clinic-id` with the clinic in the URL. Add a shared middleware: the clinic resolved from the URL must equal `x-voone-clinic-id`; a request that carries `x-voone-sandbox: 1` must resolve to a sandbox clinic; a request to a sandbox clinic without the header is refused. The Next layer sets both headers from the session only.
2. **Fix `POST /members/:id/points/credit`** (and `redeem`, `claw-back`): they trust the member's own clinic and the Next handler passes a browser-supplied `memberId` with no slug. Compare the caller's clinic with the member's.
3. **Split `findClinicBySlug`.** Today one function serves public pages and every staff route and 404s inactive clinics. Make it public-only and reject sandboxes. Add `findClinicForStaff` (accepts sandboxes, inactive included) and use it in the staff routers, in `clinicIdForSlug` (`routes/v1/index.ts` ~434, which also requires `isActive`) and in `members.route.ts`. The public sign-up stays on the strict one, so a twin cannot be signed up to from `/alta`.
4. **Public routes that ignore `isActive`:** `GET /templates/current?clinicId=` and the wallet pass routes (`/wallet/passes/:code`, `.pkpass`). The twin's members must still be able to install a pass on the tester's phone (that is the point), so the wallet add flow keeps working for sandbox members, behind the code that only the tester has. `templates/current` for a sandbox is served only to staff requests.
5. **Outbound side effects are blocked or contained in a sandbox:**
   - No email of any kind (pass-link email, password setup, change requests). The pass link is shown as a QR and a link on screen instead (my call).
   - Change requests, team user creation and invites, the billing portal, payment links and clinic billing details are refused.
   - Scheduled automations (birthday, bono reminders, referral day) do not run, because the dispatcher scans active clinics only. Review-request messages are blocked (they ask for a Google review of the real clinic). Event-driven points and tier alerts are allowed: they reach only the tester's own pass (my call; see open questions).
6. **Exclude sandboxes from everything that loops or aggregates across clinics:** `/admin/clinics` and `/admin/members` (no `isActive` filter today, default page size 10, so a twin would take a slot), the Voone admin dashboard that sums them, `platformOverview` (counts all members; `isActive` filter only on clinics), `walletInfrastructure`'s global failed-objects count, the `/admin/change-requests` inbox, `automation-report`, and the ops scripts that iterate clinics or members (`refresh-wallet-cards`, `report-notification-automations`, `check-legacy-balances` and the backfills). Add `isSandbox: false` to each.
7. **Billing.** A twin with an active programme counts as "established" and is never blocked, which is what we want. It has no `ClinicBilling` row, and `assertCanPublishFirstProgramme` never runs because the programme is copied by the twin function, not published.
8. **Identity.** Phone and member code are unique per clinic, so a test member cannot collide with a real one. The staff route matches an existing member by email or phone within the clinic, which is now the twin, so a reused real client's email in test mode creates a test member, never renames a real one.
9. **Wallet.** Test passes say `PRUEBA` in the programme name so they cannot be mistaken at reception. The twin has its own ClinicTemplate id, so it gets its own Google class (class id contains the template id) on the first test pass; copying real `WalletClass` rows would make the twin PATCH the real class. Google publishing status follows the environment (`demo` today). Apple uses the shared Pass Type with the twin's own serials.

## Acceptance test

An isolation test, not a feature test: seed a real clinic with members, visits, points, rewards, notifications and a billing row; record a snapshot of every aggregate; enter test mode; create test members, record payments, earn a tier, redeem a reward, refer one test member from another, send a broadcast, install a pass; reset; then assert the real clinic's rows, the dashboard figures, metrics inputs, audiences, notification counts and quota, the platform totals and the admin lists are byte-for-byte what they were, that no email or provider call happened, and that a request carrying the sandbox header can never write to the real clinic and vice versa.

## Constraints

- Migrations are additive, hand-written SQL. The change ships dark behind a setting (`SANDBOX_ENABLED`, default off), so merging it changes no clinic.
- CI runs lint, `format:check` (it covers `docs/`), typecheck, tests and build in both repos.
- Real clinics must see no change until the setting is on.

## Decided by me, open to correction

- Four defaults, pending your answers to the questions below: clinics first; real passes allowed on the tester's own phone, with a twin Google class; points and tier alerts allowed to the tester's own pass but scheduled automations and review requests off; test data kept until the clinic presses Reiniciar.
- Twin inactive, staff resolver separate from the public one; cookie-based session override; owner and manager only; no email from a sandbox; manual reset with a "programme changed" prompt instead of auto-sync.

## Settled after the builder check (my calls)

- **Provider calls in the acceptance test.** Allowed: issuing a pass for a sandbox member, revoking sandbox passes on reset and on the real clinic's delete, event-driven points and tier updates to sandbox passes, and a sandbox broadcast. The test runs against fake providers and asserts that every provider call refers only to sandbox object ids and serials, that every notification recipient is a sandbox member, and that no mail was sent and no real-clinic object was touched.
- **Quota.** The twin has its own `notificationsUsedThisMonth`, reset by Reiniciar. A sandbox send never touches the real clinic's counter or audit log. The acceptance test asserts the real clinic's counters are unchanged.
- **Flag.** `SANDBOX_ENABLED` is a backend environment variable read at runtime, default off. An optional `SANDBOX_CLINIC_IDS` allowlist (comma-separated; empty means every clinic when enabled) allows a pilot on one clinic first. The backend tells the frontend whether the toggle is available for the signed-in clinic, so the frontend has no flag of its own.
- **Flows without email.** The staff route requires an email for a member, and a made-up address is fine because nothing is sent. The pass link and QR are shown on screen. No member flow found depends on an emailed link or code.
- **Voone admins.** They cannot enter a sandbox in this version. The admin-by-id routes still resolve a twin by its id, so a direct admin look is possible later without a new resolver; the admin lists never show twins.
- **Real clinic hard delete.** It wipes the twin first through the same path as reset, plus deletes the twin's template and class rows. A failed provider revocation is logged and does not block the delete, because the admin chose to delete and a stuck provider must not trap the clinic's data.
- **Build order if a default is reversed.** The wallet part sits behind one seam (issue a pass, or show a preview), so "preview only" replaces it without touching the rest. "Suppress all alerts" removes the event-driven exceptions. "Wipe on exit" makes Salir call the reset.

## Open facts to check while building

- Whether Google imposes a limit on classes per issuer. The code has no quota handling and a twin adds one class per clinic.
- Whether `OnboardingProgram.output` or `answers` embed any id other than the catalogue `externalId` (the engine's `CatalogItem.id` is the `externalId`, so a copy with the same ids is expected to be valid).
- Whether `GET /templates/current` is called from the browser directly with the clinic id as a prop in any twin-relevant page.

## Left to the builder

File layout and names, the exact cookie format, the Spanish wording of the banner and messages beyond what is quoted, and the visual design of the toggle, banner and reset confirmation, following the existing dashboard style.

## Questions only Hritik can settle

0. **Is the Google Wallet issuer still in demo mode?** Classes are created as "under review", and `GOOGLE_WALLET_PUBLISHING_STATUS` is unset in production (so `demo`). In demo mode only allow-listed Google accounts can add a pass, so a clinic owner's own account could not install a test pass and "real pass on your phone" would work on Apple only. If the issuer is approved, Google works as designed. If not, test members get an Apple pass and a preview for Google, until it is approved.
1. **Who is it for first?** Clinics trying things (this design), or Voone staff diagnosing a real client's issue (a different tool: read-only "view as member").
2. **Wallet passes in test mode:** real pass on the tester's own phone (default), or a preview image only.
3. **Messages in test mode:** let points and tier alerts reach the tester's pass (default), or suppress all.
4. **Test data lifetime:** keep until Reiniciar (default), or wipe on every exit.
