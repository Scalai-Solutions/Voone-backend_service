# Wiring the new tier algorithm into programme generation: design

Status: draft for Hritik's review. Built so far: only the pure port (`src/modules/onboarding/tier-algorithm.ts`, PR #149), which nothing calls.
Marking: **(decided)** came from the Voone team or Hritik. **(my call)** is mine and open to correction.

## Intent

Voone generates each clinic's loyalty programme (tiers, milestone rewards, perks, the repeating Diamante reward) with an engine, and stores the result. The team has a new algorithm ("Algoritmo_2", Preset A) that works out the same ladder differently. This work lets Voone generate a programme with it, for new programmes, without touching any programme that is live.

Success means three things:

- A clinic onboarded with the new algorithm gets a programme whose thresholds are the algorithm's, and everything that reads a programme (points, tiers, rewards, the wallet card, the club page, admin editing) keeps working.
- No live programme changes. Sapphira's is untouched, and so are its members' points, tiers and rewards.
- Nothing reaches a member that the team forbade: above all, a medical treatment never earns points and is never a reward.

## What the team decided

- **New and regenerated programmes only (decided).** A live programme keeps the thresholds it has until someone deliberately switches it.
- **Preset A for every clinic, no selector (decided).** Multipliers are always 1 / 1 / 1.1 / 1.2 / 1.3 and are never an input (decided).
- **The first Bronze milestone is 1.25 visits in by default, and can be changed per clinic while onboarding (decided).** My call: the choice is exactly 1 or 1.25, set by Voone staff in the onboarding wizard.
- **Gold and Platinum arrive later than today's engine puts them (decided).** For a clinic visited every 6–8 weeks with an 80 € ticket, Gold is at 11,400 points (9,700 today).
- **Visit frequency is one of the algorithm's six options (decided).** "Every 2–3 months" counts 5.1 visits a year; the team is unsure and I keep 5.1 until told otherwise.
- **Platinum milestones 1–4 and Diamond milestone 1 are `tbd` in the file the team sent (open).** The team believes they gave values; their Excel may have them. Until then the clinic chooses the item for those five positions, and a programme cannot be published with one still unchosen.

## Approach: an adapter, not a second runtime

The stored `Program` is the contract. Every consumer reads it through one projection (`runtime/program-view.ts`, `programView`), and the club page, wallet card, calculator, comparison and edit tools read `presentProgram` or the `Program` itself. So the new generator **produces a `Program` of the same shape**, tagged `engineVersion: "2.0.0"` (my call), and nothing downstream needs a second code path to read it.

How the algorithm's output maps onto the stored shape:

| Algorithm                               | Stored `Program`                                                                                                                                           |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A tier's milestones                     | `lad.ms` entries of that tier's `tramo` (1–4), in ascending threshold order                                                                                |
| `<tier> to <next>` row                  | the `nivel` milestone that ends the `tramo`; exactly four, because `programView` makes each `nivel` row a tier floor and a missing one becomes `Infinity`  |
| `xpThreshold` (points)                  | `th` in progress euros: points ÷ 10, exact because the algorithm rounds to 10 points                                                                       |
| Diamond cycle                           | `rec.every` = points per cycle ÷ 10, starting at the fourth `nivel`                                                                                        |
| `booster_x2`                            | the existing `doble` perk (a `ventaja`), which doubles the next paid visit: exactly what the extra visit after a booster pays for                          |
| `diagnosis_cross_sell`                  | the existing `diag` perk, which needs a diagnosis row in the catalogue; with none, the slot becomes a `retail_product` reward and a note says so (my call) |
| `surprise_reward`                       | the existing `sorpresa` reward, which needs a non-empty pool of cheap items                                                                                |
| `retail_product` / `low_cost_treatment` | a `premio` with a `chosen` entry from the clinic's catalogue: retail items for the first, treatments for the second                                        |
| `<tier>_tier_benefits`                  | nothing extra: the `nivel` row issues no reward, and benefits come from `TIER_BENEFITS`                                                                    |
| `tbd`                                   | a `premio` with no `chosen` entry, which issues nothing, so it blocks publishing until the admin picks one                                                 |

Reused from today's engine unchanged: `estimate` (ticket and visits), the referral ladder, welcome points (15 €, which is 150 points), birthday and tier gifts, the perk pool, and `tierRules`.

**What "low cost" means (my call).** The reference only names the type. The type chooses the _category_; the existing cost-budget logic chooses the item. A slot's budget is the investment share (5% by default) of the progress euros the member spends in that stretch, so a reward costs the centre at most 5% of what the member pays to earn it. This keeps the economics of the current engine and invents no new threshold.

**Units.** `th` and `rec.every` stay progress euros, as the runtime expects.

**Accepted drift.** The algorithm rounds each Diamond cycle from an unrounded base; the runtime repeats a fixed `every`. They can differ by a few euros per cycle. Documented, not corrected.

## Source of truth, and a worked example

**Source of truth.** The team's Python reference, vendored at `tests/onboarding/reference/algoritmo_2.py`, which says it reproduces their Excel ("Algoritmo_2.xlsx", Preset A). We have not seen the Excel. Its output for the spec's four cases, and for each of the six frequencies (`weekly` 48, `every_3_weeks` 17.3, `monthly` 12.1, `every_6_8_weeks` 7.4, `every_2_3_months` 5.1, `every_4_6_months` 2.4 visits a year), is `tests/onboarding/reference/algoritmo_2.expected.json`. The port (#149) matches it row for row, and the generator's tests reuse that file. If the Excel ever disagrees with the Python, the Python is wrong and the fixture is regenerated.

**A `nivel` row's threshold is the algorithm's `<tier> to <next>` threshold: the points at which the next tier begins.** It is the tier floor of the next tier, not a point before it. Worked example, case A (every 6–8 weeks, 80 € ticket, `tTotal` 37), Bronce and the start of Plata, with `th` in progress euros (points ÷ 10):

| Algorithm row                                 | Points | Stored `lad.ms` entry                |
| --------------------------------------------- | ------ | ------------------------------------ |
| `bronze milestone 1` (`retail_product`)       | 1,000  | `tramo 1, premio, th 100`            |
| `bronze milestone 2` (`diagnosis_cross_sell`) | 1,800  | `tramo 1, ventaja (diag), th 180`    |
| `bronze milestone 3` (`booster_x2`)           | 2,600  | `tramo 1, ventaja (doble), th 260`   |
| `bronze to silver`                            | 4,200  | `tramo 1, nivel, tier plata, th 420` |
| `silver milestone 1` (`low_cost_treatment`)   | 5,600  | `tramo 2, premio, th 560`            |

The last `nivel` is `platinum to diamond` at 32,120 points: `tramo 4, nivel, tier diamante, th 3212`, and `rec.every` is 4,680 ÷ 10 = 468.

## Settled details

- **Where the first-milestone distance lives (my call).** On the programme's own output, in an `algorithm` block holding the generator and `firstMilestoneVisits` (1 or 1.25, default 1.25). `createDraft` takes it as an optional input; `cloneDraft` copies it with the rest; `redraftFromLive` reuses the live programme's stored value. It is an input to the algorithm (it is `bronzeFirstMilestoneT`), not a post-edit.
- **When no item fits a slot (my call).** The generator always returns a `Program` and never throws for catalogue reasons. A slot with no giftable item in its category within budget (no retail items, no non-medical treatment under budget, an empty surprise pool) is **pending**, exactly like a `tbd` slot: it names the slot in a blocking note and publish refuses. `diagnosis_cross_sell` still falls back to a retail reward first. The only error is the one that exists today: a catalogue with nothing that earns points.
- **Medical items (decided in principle, mine to confirm).** The existing classification is used unchanged for both rules: `manualRefusal` / `candidates` / `manualCandidates` exclude medical items from any reward pick, and `CATEGORIES.points` stops them earning. The new picker must call those and never filter on its own. A test builds a catalogue containing medical items and checks none is ever chosen.
- **Which generator made a programme (my call).** A programme is new-generator exactly when its `engineVersion` starts with `2.`. Anything else, including a programme with no tag or an older 1.x one (Sapphira's), is the old engine. Every router (edit routing, comparison, redraft) defaults to old, so a live programme can never be routed to the new rules.
- **The five open positions are data, not logic (my call).** Platinum milestones 1–4 and Diamond milestone 1 live in the preset table beside the others. When the team's values arrive they change that table, and apply to programmes generated afterwards only: no existing draft or live programme is regenerated or migrated because of it.

## Guarantees and review notes for the new programmes

The engine's own checks assume its own rules, so the new generator has its own set. Three of today's eleven guarantees are hard-coded `true`, and four would be false for a correct new programme: first reward within one ticket, never more than 1.5 visits without something, a double-points perk in every stretch, and no repeat in consecutive milestones (Preset A repeats `low_cost_treatment` in Silver). They are replaced by:

- thresholds strictly ascending, exactly four tier-ups, milestone counts within each tier's minimum and maximum;
- every `premio` has an item or is marked pending (**blocking**: publish refuses, as it does for any blocking note today);
- no medical item as a reward, and no medical category that earns points;
- the first milestone is at the distance the onboarding set;
- no identical item twice in a row;
- cost within the investment warning (**non-blocking**, my call: a warning, as the team asked).

## Editing a new programme

Today's edit tools (`swap.ts`, `ladder-edit.ts`, `threshold.ts`, `tier-rules.ts`) apply the old engine's rules, so they cannot be pointed at a new programme as they are. My call, by generator tag:

- **Allowed:** swap the concrete item of a slot within its category, choose an item for a pending slot, edit texts and benefit lines.
- **Refused with a clear message:** adding or removing milestones, moving thresholds, changing the Diamond `every`, changing multipliers. Any of them would make the programme stop being the algorithm's.

The comparison and replay code (`comparison.ts`) replays the engine that made the programme, chosen by the tag.

## Lifecycle and rollout

- `createDraft` takes a generator, `v1` or `v2`. The default comes from a setting (`ONBOARDING_GENERATOR`, default `v1`), so shipping the code changes no clinic. It is turned on for one environment, then one test clinic, then new clinics.
- `redraftFromLive` keeps the live programme's generator. It never migrates silently.
- A live programme moves to the new algorithm only through an explicit action: it creates a draft, shows old against new, and takes effect on publish, which re-places members (`placeMembersOnProgram`). The rule for that, stated now and designed separately: **no member ends in a lower tier than they hold, and none loses a reward already earned.** Not part of the first release.

## Delivery in phases, each safe to ship with the setting off

1. **Backend generator.** The adapter, the reward picker by type, the guarantees above. Proven by the algorithm's four cases at threshold level, by invariants on the whole `Program` (ascending thresholds, four tier-ups, unique milestone numbers), and by a runtime test: a member's tier and milestones read from a new programme match the algorithm.
2. **Edit routing and publish.** The allowed edits, the refused ones, the pending-slot choice, publish with the new blocking notes.
3. **Admin screens.** The first-milestone choice in the wizard, the pending-slot control, unsupported controls hidden on new programmes. The frontend's four tier bands already fit.
4. **Rollout** as above.
5. **Migrating live programmes** (a separate design, written when a clinic is to move).

## Non-goals

Changing any live programme, Sapphira included. Other presets. Editable multipliers. Any change to how the wallet card or club page look. The referral, birthday and tier-gift logic.

## Anti-goals

Any of these makes it a failure even if it technically works: a live programme's thresholds change; a member loses a tier or a reward; a programme is published with a pending slot; a medical treatment earns points or is given as a reward; the old engine's edit rules are silently applied to a new programme.

## Only the team or Hritik can settle

- The `tbd` slots (waiting for the team's Excel) and the 5.1 figure.
- Whether "low cost" should mean something other than the budget rule above.
- Whether the medical rule needs a re-check at the moment a reward is issued or redeemed. Today it is enforced when a reward is chosen and when points are earned, and not at issue or redemption.

## Left to the builder

File layout and names, the wording of the Spanish review notes, test data, and how the setting is read.
