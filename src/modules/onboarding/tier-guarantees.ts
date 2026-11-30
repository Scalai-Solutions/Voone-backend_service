import { CATEGORIES } from "./engine.config";
import type { AlgorithmMeta, ChosenReward, Estimates, Ladder, Milestone } from "./engine.types";
import { ALGORITHM_PARAMS } from "./tier-algorithm";

const esNum = (v: number): string => String(v).replace(".", ",");

const ids = (c: ChosenReward): string[] => c.o.items.map((i) => i.id);

/**
 * What a tier-algorithm programme is held to, as `[label, holds]` pairs the admin screen shows.
 *
 * The old engine's checks assume the old engine's rules (a reward on the first visit, an event every
 * 1.5 visits, double points in every tier, growth between tiers) and would fail a correct new
 * programme, or, for three of them, were simply always true. These are the ones that mean something
 * here:
 *
 * - thresholds climb, and there are four tier-ups with each tier holding the milestones it should;
 * - every reward has an item or is on the pending list (which blocks publishing separately);
 * - no medical treatment is a reward or earns points;
 * - the first reward is where the onboarding put it;
 * - no item twice in a row;
 * - the cost is within the investment warning. This one is a warning only: publishing never reads
 *   guarantees, only the blocking review notes.
 */
export const buildGuaranteesV2 = (
  lad: Ladder,
  est: Estimates,
  chosen: ChosenReward[],
  pending: Milestone[],
  algorithm: AlgorithmMeta,
  costPct: number
): Array<[string, boolean]> => {
  const niveles = lad.ms.filter((m) => m.type === "nivel");
  const shapeHolds =
    niveles.length === 4 &&
    niveles.every((m, i) => m.tramo === i + 1) &&
    (["bronze", "silver", "gold", "platinum"] as const).every((tier, i) => {
      const count = lad.ms.filter((m) => m.tramo === i + 1 && m.type !== "nivel").length;
      const [min, max] = ALGORITHM_PARAMS.milestonesMinMax[tier];

      return count >= min && count <= max;
    });

  const placed = new Set([...chosen.map((c) => c.m.n), ...pending.map((m) => m.n)]);
  const medical = Object.values(CATEGORIES).filter((c) => !c.manualReward);
  const first = algorithm.firstMilestoneVisits;

  return [
    [
      "Los umbrales suben de un hito al siguiente",
      lad.ms.every((m, i) => i === 0 || m.th > lad.ms[i - 1].th)
    ],
    ["Hay cuatro subidas de nivel y cada nivel tiene el número de hitos previsto", shapeHolds],
    [
      "Todo premio tiene un regalo elegido o está pendiente de elegir",
      lad.ms.filter((m) => m.type === "premio").every((m) => placed.has(m.n))
    ],
    [
      "Ningún tratamiento médico es premio ni suma puntos",
      medical.every((c) => !c.points) &&
        chosen.every((c) => c.o.items.every((i) => CATEGORIES[i.cat]?.manualReward === true))
    ],
    [
      first === 1
        ? "El primer premio llega en la primera visita"
        : `El primer premio llega a las ${esNum(first)} visitas`,
      // The threshold is rounded to a whole euro, so half a euro either side is the same place.
      Math.abs(lad.ms[0].th - first * est.ticket) <= 0.5 + 1e-9
    ],
    [
      "Ningún regalo se repite en dos hitos seguidos",
      chosen.every((c, i) => !i || !ids(c).some((x) => ids(chosen[i - 1]).includes(x)))
    ],
    [
      `Premios y ventajas cuestan el ${(costPct * 100).toFixed(1).replace(".", ",")}% del gasto de la clienta`,
      costPct <= lad.inv * 1.5
    ]
  ];
};
