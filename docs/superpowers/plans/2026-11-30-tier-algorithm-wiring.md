# Tier Algorithm Wiring Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let Voone generate a clinic's programme with the team's new tier algorithm, for new programmes only, behind a setting that defaults to the old engine.

**Architecture:** A second generator builds a `Program` of the stored shape from `tier-algorithm.ts` (already merged), tagged `engineVersion` `2.x`. Reward items are chosen by reusing the old engine's budgeted selection, constrained by the slot's category. Lifecycle, edit routing and publish dispatch on the tag. Nothing downstream of the stored `Program` changes.

**Tech Stack:** TypeScript, Express, Prisma, Vitest (backend `Voone-backend_service`); Next.js (frontend, last task only).

**Spec:** `docs/superpowers/specs/2026-11-30-tier-algorithm-wiring-design.md`. Read it first: the mapping table and the worked example in it are the requirements for Tasks 3 to 6.

**Delivery:** three PRs. Tasks 1–8 (generator, pure, unwired, no behaviour change). Tasks 9–11 (lifecycle behind the setting). Task 12 (frontend).

## Global Constraints

- The stored `Program` shape is unchanged; the only addition is an optional `algorithm` block (Task 6).
- A programme is new-generator exactly when `engineVersion` starts with `2.`; anything else is the old engine.
- `ONBOARDING_GENERATOR` defaults to `v1`. With it unset, every existing test and every clinic behaves exactly as before.
- `th` and `rec.every` are progress euros: algorithm points ÷ 10. Exactly four `nivel` rows (one per `tramo`), strictly ascending `th`, unique `n`.
- A `nivel` row's `th` is the algorithm's `<tier> to <next>` threshold (the next tier's floor).
- Multipliers are the constants 1 / 1 / 1.1 / 1.2 / 1.3, never an input. First milestone is 1 or 1.25 visits, default 1.25.
- Medical items are excluded only through `candidates()` / `manualCandidates()`, never a new filter.
- A live programme is never regenerated or migrated by anything in this plan.
- User-facing messages are Spanish.
- No new dependencies.

## Review Focus

Inputs the spec implies but no task's own tests would exercise, most likely first. Each has a test in the task named.

- A catalogue with no retail items, or no treatment under a slot's budget: the slot is pending and publish refuses, nothing throws (Task 4, Task 11).
- A visit frequency that is not one of the six options (the catalogue estimate gives 6.0 or 9.3 a year): snapped to the nearest option, deterministically (Task 6).
- A member whose points equal a threshold exactly: the tier and milestone are reached at `th`, not after it (Task 8).
- A booster in the last Platinum slot, which lengthens Diamond's cycle (Task 6).
- A catalogue with no diagnosis row, where `diagnosis_cross_sell` falls back to a retail reward with a note (Task 5).

## Task 1: Generator marker and setting

**Files:** Create `src/modules/onboarding/generator.ts`; modify `src/config/env.ts`; test `tests/onboarding/generator.test.ts`.

**Interfaces:** Produces `type Generator = "v1" | "v2"`, `ALGORITHM_ENGINE_VERSION = "2.0.0"`, `generatorOf(program: { engineVersion?: string }): Generator`, `defaultGenerator(): Generator` (reads `config.ONBOARDING_GENERATOR`).

- [ ] Test first: `generatorOf` returns `v2` for `"2.0.0"` and `"2.1.0"`, `v1` for `"1.2.0"`, `"1.1.0"`, `undefined` and `""`; `defaultGenerator()` is `v1` with the setting unset and `v2` when it is `"v2"`.
- [ ] Add `ONBOARDING_GENERATOR` to `env.ts` as an optional `"v1" | "v2"` defaulting to `"v1"`; implement the module.
- [ ] Run the new test and the full suite. Commit.

## Task 2: Slot kinds from the preset

**Files:** Create `src/modules/onboarding/tier-algorithm-slots.ts`; test `tests/onboarding/tier-algorithm-slots.test.ts`.

**Interfaces:** Consumes `PRESET_A_REWARDS` and reward names from `tier-algorithm.ts`. Produces `type SlotKind = "premio-retail" | "premio-treatment" | "perk-doble" | "perk-diag" | "perk-sorpresa" | "tier-benefits" | "pending"` and `slotKindOf(reward: string): SlotKind`.

- [ ] Test first: every distinct reward name in `PRESET_A_REWARDS` maps as the spec table says (`retail_product` to `premio-retail`, `low_cost_treatment` to `premio-treatment`, `booster_x2` to `perk-doble`, `diagnosis_cross_sell` to `perk-diag`, `surprise_reward` to `perk-sorpresa`, `*_tier_benefits` to `tier-benefits`, `tbd` and `""` to `pending`); an unknown name is `pending`, not a throw.
- [ ] Implement; run; commit.

## Task 3: Ladder from the algorithm

**Files:** Create `src/modules/onboarding/algorithm-ladder.ts`; test `tests/onboarding/algorithm-ladder.test.ts`.

**Interfaces:** Consumes `BuiltProgram` (from the merged `tier-algorithm.ts`), `Estimates`, `Answers`, `P`, `OCCUPANCY`. Produces `buildAlgorithmLadder(built: BuiltProgram, est: Estimates, ans: Answers): Ladder`.

- [ ] Test first, using the spec's worked example (case A, ticket 80, 7.4 visits): `ms` begins `premio th 100`, `ventaja th 180`, `ventaja th 260`, `nivel (plata) th 420`, `premio th 560`; the last `nivel` is `diamante` at `th 3212`; four `nivel` rows with `tramo` 1 to 4, `th` strictly ascending, `n` 1-based and unique, `last` is the final row. Also: every `premio` has `cb = inv × (th − previous th)`, `cap = cb × (1 + P.tol)`, `V = ((cb / inv) × P.vb) / occupancy.svc`; `realThresholds(ms)` returns a value for every `n`.
- [ ] Implement. Fill the legacy `Ladder` fields from the ladder where they mean something (`Y` = years to Diamante from the last `th`, `counts`, `tramos[i].gap/start/end/budget`) and a documented neutral value where they do not (`R`, `P`, `S`, `floorApplied: false`, `visitsSilver` = visits to the first `nivel`). Before choosing, read every consumer of each field (`presentation.ts`, `calculator.ts`, `comparison.ts`, `swap.ts`) and make none of them divide by a neutral value.
- [ ] Run; commit.

## Task 4: Typed reward choice

**Files:** Modify `src/modules/onboarding/engine.ts` (`chooseRewards`); test `tests/onboarding/typed-rewards.test.ts`.

**Interfaces:** Consumes `Milestone[]`, `Candidate[]`, `Relaxation`, `SlotKind`. Produces `chooseRewards(ms, cands, rx, filter?: (m: Milestone, c: Candidate) => boolean)`: with no `filter` it behaves exactly as today. A new `chooseTypedRewards(ms, cands, rx, kindOf): { chosen: ChosenReward[]; pending: Milestone[] }` returns no entry, and lists the milestone in `pending`, for a slot where nothing fits.

- [ ] Test first: retail slots only get retail items (`COS`) and treatment slots only non-retail; every pick respects `cap` and the value target; the same item never appears in two consecutive premios; a catalogue with no retail items returns those slots in `pending` and does not throw; **a catalogue containing medical items never yields one** (assert over every pick).
- [ ] Add the optional `filter` to `chooseRewards` and build `chooseTypedRewards` on it. Do not copy the selection logic.
- [ ] Run `tests/onboarding/engine.differential.test.ts` and `engine.sweep.test.ts` unchanged: they must stay green, proving the old engine is byte-identical. Commit.

## Task 5: Perks from slots

**Files:** Modify `src/modules/onboarding/engine.ts` (`choosePerks`); create `src/modules/onboarding/algorithm-perks.ts`; test `tests/onboarding/algorithm-perks.test.ts`.

**Interfaces:** Consumes `SlotKind`, `Estimates`, `Candidate[]`. Produces `perkForSlot(kind: SlotKind, est, cls, cands, inv): { perk?: Perk; fallbackToRetail?: boolean; pending?: boolean }`, built on helpers extracted from `choosePerks` (`doble`, `diag`, `sorpresa` constructors) so there is one definition of each perk.

- [ ] Test first: `perk-doble` gives a `doble` perk; `perk-diag` gives `diag` when `est.hasDia`, else `fallbackToRetail: true`; `perk-sorpresa` gives `sorpresa` with a non-empty `pool`, else `pending: true`.
- [ ] Extract the constructors without changing `choosePerks` output; implement; run the differential tests again. Commit.

## Task 6: The generator

**Files:** Create `src/modules/onboarding/tier-generator.ts`; modify `src/modules/onboarding/engine.types.ts` (optional `algorithm` on `Program`); test `tests/onboarding/tier-generator.test.ts`.

**Interfaces:** Produces `runTierAlgorithm(items: CatalogItem[], ans: Answers, options?: { firstMilestoneVisits?: 1 | 1.25 }): EngineResult`. `Program.algorithm?: { version: string; frequency: FrequencyKey; firstMilestoneVisits: 1 | 1.25 }`.

- [ ] Test first: for each of the spec's four cases (frequency and ticket given as `visitsValue`/`ticketValue`), the programme's `nivel` and milestone `th` equal the fixture `algoritmo_2.expected.json` ÷ 10 and `rec.every` equals `xpPerCycle ÷ 10`; `engineVersion` starts with `2.`; `est`, `lad.inv`, `realTh`, `costPct`, `diamondReal`, `rec.o`, `refLad`, `gifts`, `welcome` are all populated; `firstMilestoneVisits: 1` moves only the first threshold and what follows it; a visit frequency of 6.0 a year snaps to `every_6_8_weeks`, and 9.3 to `every_2_3_months`; a booster at `platinum to diamond` lengthens Diamond's cycle by one visit; an empty catalogue returns today's "nothing earns points" error.
- [ ] Implement by composing: `classify`, `estimate`, `candidates`, Task 3, Task 4 and Task 5, `chooseRecurring` for the item (with the algorithm's `every`), `chooseTierGifts`, `chooseReferral`, `realThresholds`. Pending slots add a blocking `review` note naming each (Spanish).
- [ ] Run; commit.

## Task 7: Guarantees for the new programmes

**Files:** Modify `src/modules/onboarding/engine.ts` or create `src/modules/onboarding/tier-guarantees.ts`; test `tests/onboarding/tier-guarantees.test.ts`.

**Interfaces:** Produces `buildGuaranteesV2(lad, est, chosen, pending, algorithm, costPct)` returning the same shape as `buildGuarantees`.

- [ ] Test first, each true and false: ascending thresholds; exactly four tier-ups and milestone counts within each tier's range; every premio has an item or is listed pending; no medical reward and no medical category earning points; the first milestone is at `firstMilestoneVisits`; no identical item twice in a row; cost within the investment warning (never blocking). The old engine's 1.5-visit, first-reward-within-a-ticket, growth and doble-in-every-stretch guarantees must be absent.
- [ ] Implement; use it in Task 6's generator. Commit.

## Task 8: Runtime acceptance

**Files:** Test `tests/onboarding/tier-runtime.test.ts` (and the runtime integration helpers it needs).

**Interfaces:** Consumes `programView`, `resolveTier`, `milestonesCrossed`, `recurringCrossed`, `nextRewardFor`.

- [ ] Test: from the case A programme, a member at 4,199 points is Bronce and at 4,200 is Plata (and likewise at 11,400, 21,080, 32,120); crossing each milestone issues the reward kind the mapping promises (`PREMIO` for retail/treatment, `VENTAJA` with `perk doble` for a booster); Diamante's reward recurs every `rec.every`; `nextRewardFor` and the presented programme (`presentProgram`, `clubView`) do not throw and show every premio.
- [ ] If anything fails, fix the adapter, not the runtime. Commit.

## Task 9: Draft creation, preview and redraft

**Files:** Modify `onboarding.service.ts` (`createDraft`, `preview`, `redraftFromLive`, `cloneDraft`), `onboarding.schema.ts`, `onboarding.route.ts`; test `tests/onboarding/generator-lifecycle.test.ts`.

**Interfaces:** `createDraft` and `preview` accept optional `generator` and `firstMilestoneVisits`; the default is `defaultGenerator()`.

- [ ] Test first: with the setting unset, `createDraft` produces a `1.x` programme exactly as before (existing suites unchanged); `generator: "v2"` produces a `2.x` draft with `algorithm.firstMilestoneVisits` stored; `cloneDraft` copies `algorithm`; `redraftFromLive` of a `1.x` programme stays `1.x`, and of a `2.x` programme stays `2.x` with the same `firstMilestoneVisits`; `comparison.ts` replays the generator named by the tag.
- [ ] Implement; run the full suite. Commit.

## Task 10: Edit routing

**Files:** Modify `onboarding.service.ts` (`editDraftProgram` and its callers), `swap.ts`; test `tests/onboarding/generator-edits.test.ts`.

**Interfaces:** For a `2.x` draft: allowed are swapping an item within its category, `chooseReward(milestone, option)` for a pending slot (new), texts and benefit lines. Refused with a Spanish error: add/remove milestone, threshold and `every` setters, tier multipliers.

- [ ] Test first: each allowed edit works; each refused edit returns the new error and leaves the programme unchanged; a `1.x` draft's edits are byte-identical to before.
- [ ] Implement dispatch on `generatorOf`. Commit.

## Task 11: Publish

**Files:** Test `tests/onboarding/generator-publish.test.ts`; modify `onboarding.service.ts` only if a gap shows.

- [ ] Test: publishing a `2.x` draft with a pending slot is refused with the blocking note; after `chooseReward` fills every slot it publishes, marks the old version `SUSTITUIDO`, places members, and refreshes cards as today. Publishing an untouched `1.x` draft is unchanged.
- [ ] Open the PR for Tasks 1–11 with the setting off, and say so in it. Commit.

## Task 12: Admin screens (frontend repo)

**Files:** `src/lib/onboarding-api.ts`, `src/components/admin/program/program-view.tsx`, the onboarding wizard step that builds a draft.

**Interfaces:** `presentProgram` (backend, add in Task 9) returns `generator`, `algorithm` and `pending` slot numbers; the frontend types gain them.

- [ ] Wizard: when the generator is `v2`, a choice "Primer premio a las 1 / 1,25 visitas" (default 1,25), sent as `firstMilestoneVisits`.
- [ ] Program view: pending slots are marked and open the reward chooser; for a `2.x` programme hide add/remove milestone, threshold, `every` and multiplier controls.
- [ ] `npm test`, typecheck, lint. Commit; PR.
