import { buildAlgorithmLadder } from "./algorithm-ladder";
import { perkForSlot } from "./algorithm-perks";
import {
  COST_REVIEW_NOTE,
  candidates,
  chooseRecurring,
  chooseReferralFor,
  chooseTierGifts,
  chooseTypedRewards,
  classify,
  estimate,
  eurText,
  perkSourcesFor,
  realThresholds,
  relaxationSteps,
  slotAccepts
} from "./engine";
import { CONFIG_VERSION, INVESTMENT, P, TIERS, TIER_NAMES as TIER_LABELS } from "./engine.config";
import type {
  Answers,
  CatalogItem,
  ChosenReward,
  EngineResult,
  Estimates,
  Milestone,
  Program
} from "./engine.types";
import { ALGORITHM_ENGINE_VERSION } from "./generator";
import {
  ALGORITHM_PARAMS,
  DEFAULT_MULTIPLIERS,
  PRESET_A_REWARDS,
  TIER_NAMES as ALGORITHM_TIERS,
  buildProgram,
  type FrequencyKey,
  type MilestoneRow,
  type RewardsByPosition
} from "./tier-algorithm";
import { slotKindOf, type SlotKind } from "./tier-algorithm-slots";
import { buildGuaranteesV2 } from "./tier-guarantees";

/**
 * The tier algorithm as a way to generate a programme: a catalogue and answers in, a `Program` of the
 * stored shape out, so everything that reads a stored programme reads this one unchanged.
 *
 * What it takes from the old engine, untouched: classifying the catalogue, estimating ticket and
 * visits, the candidate gifts (which exclude medical items), the referral ladder, birthday and tier
 * gifts, and the perk definitions. What it replaces: the ladder (the algorithm's), the choice of
 * gifts (the old budgeted search, restricted by each slot's kind) and the guarantees.
 *
 * It never throws for a catalogue reason. A slot nothing fits, or nobody has decided, is left
 * without a gift and named in a blocking note, so the clinic chooses it by hand and publishing waits.
 * The only error is the old one: a catalogue with nothing that earns points.
 */

export interface TierAlgorithmOptions {
  /** How many visits in Bronce's first milestone sits. Voone staff choose it while onboarding. */
  firstMilestoneVisits?: 1 | 1.25;
  /** The reward name at each position: Preset A unless a test or a future preset says otherwise. */
  rewards?: RewardsByPosition;
}

/**
 * The algorithm's frequency option nearest to a clinic's visits a year. A tie goes to the more
 * frequent option (the options are listed that way), so the same answer always gives the same one.
 */
export const snapFrequency = (visits: number): FrequencyKey => {
  let best: FrequencyKey = "weekly";
  let distance = Number.POSITIVE_INFINITY;

  for (const [key, value] of Object.entries(ALGORITHM_PARAMS.frequencies) as Array<
    [FrequencyKey, number]
  >) {
    const d = Math.abs(visits - value);

    // Only a clearly closer option replaces the one found first, so float noise cannot flip a tie.
    if (d < distance - 1e-9) {
      best = key;
      distance = d;
    }
  }

  return best;
};

/** "platinum milestone 2" as the clinic reads it: "Platino, hito 2". */
const slotName = (milestone: string): string => {
  const match = /^(\w+) milestone (\d+)$/.exec(milestone);

  if (!match) return milestone;

  const tier = ALGORITHM_TIERS.indexOf(match[1] as (typeof ALGORITHM_TIERS)[number]);

  return `${TIER_LABELS[TIERS[tier]]}, hito ${match[2]}`;
};

const pendingNote = (name: string): string =>
  `Elige el regalo de ${name}: todavía no tiene ninguno y no se puede publicar sin él.`;

export const runTierAlgorithm = (
  items: CatalogItem[],
  ans: Answers,
  options: TierAlgorithmOptions = {}
): EngineResult => {
  const cls = classify(items);
  const catalogueEstimate = estimate(cls, ans);

  if ("error" in catalogueEstimate) return { error: catalogueEstimate.error, catalog: cls };

  // The programme is built for one of the algorithm's frequencies, so what it records as the clinic's
  // visits and annual spend is that frequency's, not the raw answer.
  const frequency = snapFrequency(catalogueEstimate.visits);
  const visits = ALGORITHM_PARAMS.frequencies[frequency];
  const est: Estimates = { ...catalogueEstimate, visits, A: catalogueEstimate.ticket * visits };
  const firstMilestoneVisits = options.firstMilestoneVisits ?? 1.25;

  const built = buildProgram(
    {
      frequency,
      averageTicket: est.ticket,
      multipliers: DEFAULT_MULTIPLIERS,
      rewards: options.rewards ?? PRESET_A_REWARDS
    },
    { ...ALGORITHM_PARAMS, bronzeFirstMilestoneT: firstMilestoneVisits }
  );

  const cands = candidates(cls, ans);
  const inv = INVESTMENT[ans.investment];
  const sources = perkSourcesFor(cls, cands, est, inv);
  const adapt: string[] = [];
  let diagnosisFellBack = false;

  // A perk the catalogue cannot support becomes a reward (a diagnosis with no diagnosis row) or stays
  // undecided (a surprise with no pool), decided before the ladder so its totals count it right.
  const kindOfRow = (row: MilestoneRow): SlotKind => {
    const kind = slotKindOf(row.reward);
    const slot = perkForSlot(kind, sources);

    if (slot.fallbackToRetail) {
      diagnosisFellBack = true;

      return "premio-retail";
    }

    return slot.pending ? "pending" : kind;
  };

  const lad = buildAlgorithmLadder(built, est, ans, kindOfRow);
  const kinds = new Map<number, SlotKind>(lad.ms.map((m) => [m.n, kindOfRow(built.rows[m.n - 1])]));

  if (diagnosisFellBack) {
    adapt.push(
      "Tu catálogo no tiene una valoración o diagnóstico gratuito, así que ese puesto es un regalo de cosmética."
    );
  }

  let diagnosisSeen = 0;

  for (const m of lad.ms.filter((x) => x.type === "ventaja")) {
    const kind = kinds.get(m.n)!;
    const slot = perkForSlot(kind, sources, kind === "perk-diag" ? diagnosisSeen : 0);

    if (kind === "perk-diag") diagnosisSeen += 1;
    m.perk = slot.perk;
  }

  const kindOf = (m: Milestone): SlotKind => kinds.get(m.n) ?? "pending";
  let chosen: ChosenReward[] = [];
  let pending: Milestone[] = lad.ms.filter((m) => m.type === "premio");
  let relaxed = false;

  for (const [index, [, rx]] of relaxationSteps(cands.length).entries()) {
    const result = chooseTypedRewards(lad.ms, cands, rx, kindOf);

    if (result) {
      chosen = result.chosen;
      pending = result.pending;
      relaxed = index > 0;
      break;
    }
  }

  if (chosen.length === 0 && pending.length > 0) {
    adapt.push(
      "Con este catálogo no se pueden elegir los regalos de la escalera automáticamente. Elígelos a mano."
    );
  } else if (relaxed) {
    adapt.push(
      "Los regalos se han ajustado a tu catálogo, que tiene pocas opciones para algunos puestos."
    );
  }

  const perkCost = lad.ms.reduce((sum, m) => sum + (m.perk?.cost ?? 0), 0);
  const realTh = realThresholds(lad.ms);
  const totalCost = chosen.reduce((sum, c) => sum + c.o.cost, 0) + perkCost;
  const diamondReal = realTh[lad.last.n];
  const costPct = totalCost / diamondReal;

  // Diamante repeats one reward every `every` progress euros: the algorithm's cycle. The gift itself
  // is chosen like any other slot, and while its type is undecided (tbd) it is left to the clinic.
  const every = built.diamond.xpPerCycle / 10;
  const recurringKind = slotKindOf(built.diamond.reward);
  const lastValue = chosen.length > 0 ? chosen[chosen.length - 1].o.value : 0;
  const recurringPick =
    recurringKind === "premio-retail" || recurringKind === "premio-treatment"
      ? chooseRecurring(
          every / P.loopA,
          lastValue,
          lad.inv,
          cands.filter((c) => slotAccepts(recurringKind, c))
        ).o
      : undefined;
  const rec = {
    every,
    o: recurringPick ?? { items: [], value: 0, cost: 0 }
  };

  const review: string[] = [];
  const unclassified = cls.filter((i) => i.review).length;

  if (unclassified) {
    review.push(
      `Hay ${unclassified} ${unclassified === 1 ? "fila" : "filas"} del catálogo sin categoría. Clasifícalas en la tabla.`
    );
  }

  const aRatio = est.A / est.AEst;

  if (aRatio > 3 || aRatio < 1 / 3) {
    review.push(
      `Con tus respuestas, una clienta gastaría ${eurText(est.A)} al año, pero tus precios y tratamientos apuntan a unos ${eurText(est.AEst)}. Comprueba el ticket y la frecuencia.`
    );
  }

  for (const m of pending) review.push(pendingNote(slotName(built.rows[m.n - 1].milestone)));

  if (!recurringPick) review.push(pendingNote("Diamante, premio recurrente"));

  // Informational, never blocking: a cost over the investment share is a warning to read.
  if (costPct > lad.inv * 1.5) review.push(COST_REVIEW_NOTE);

  const algorithm = {
    version: ALGORITHM_ENGINE_VERSION,
    frequency,
    firstMilestoneVisits
  };

  return {
    engineVersion: ALGORITHM_ENGINE_VERSION,
    configVersion: CONFIG_VERSION,
    catalog: cls,
    est,
    lad,
    chosen,
    rec,
    gifts: chooseTierGifts(cands, est.ticket),
    perks: {
      kinds: (sources.dias.length ? ["diag"] : []).concat(
        ["doble", "mejora"],
        sources.pool.length ? ["sorpresa"] : []
      ),
      pool: sources.pool,
      dias: sources.dias
    },
    refLad: chooseReferralFor(cands, est, ans),
    welcome: P.welcomeProgress,
    adapt,
    review,
    guarantees: buildGuaranteesV2(lad, est, chosen, pending, algorithm, costPct),
    totalCost,
    perkCost,
    costPct,
    diamondReal,
    realTh,
    algorithm
  } satisfies Program;
};
