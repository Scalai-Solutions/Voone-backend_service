import { INVESTMENT, OCCUPANCY, P, TIERS, TIER_BENEFITS } from "./engine.config";
import type { Answers, Estimates, Ladder, LadderSegment, Milestone } from "./engine.types";
import { TIER_NAMES, type BuiltProgram, type MilestoneRow } from "./tier-algorithm";
import { slotKindOf, type SlotKind } from "./tier-algorithm-slots";

/**
 * The tier algorithm's ladder as the stored programme's ladder (`Program.lad`).
 *
 * The stored shape is the contract every consumer reads, so this fills it the way the old engine's
 * `buildLadder` does, from different arithmetic. How a row of the algorithm becomes a milestone (the
 * design's mapping table):
 *
 * - `<tier> to <next>` is the `nivel` that ends that tier's segment. Its threshold is the points at
 *   which the NEXT tier begins, so the runtime's tier floors are exactly the algorithm's.
 * - a reward that is a perk (double points, diagnosis, surprise) is a `ventaja`; the perk itself is
 *   attached later, so it stays undefined here;
 * - anything else (a catalogue gift, or a slot not decided yet) is a `premio`.
 * - `th` is progress euros: the algorithm's points ÷ 10. It rounds to 10 points, so this is exact.
 *
 * A `premio` gets the old engine's three budget figures from one rule: it may cost the centre the
 * investment share (5% by default) of the progress euros the member spends since the milestone
 * before it. That keeps the engine's economics and invents no threshold of its own.
 *
 * Legacy fields the algorithm has no equivalent of (`R`, the geometric growth between segments) are
 * set to a neutral value, documented where it is set. Nothing outside `engine.ts` reads them: the
 * runtime, the calculator, the comparison and the edit tools use `ms`, `last`, `inv` and `th`.
 */
export const buildAlgorithmLadder = (
  built: BuiltProgram,
  est: Estimates,
  ans: Answers,
  /**
   * What kind of slot a row is, when that is not simply what its reward name says: a free diagnosis
   * with no diagnosis row in the catalogue is a retail reward, a surprise with no pool is pending.
   * Decided by the caller before the ladder exists, so the segment totals below are right.
   */
  kindOf: (row: MilestoneRow) => SlotKind = (row) => slotKindOf(row.reward)
): Ladder => {
  const inv = INVESTMENT[ans.investment];
  const occupancy = OCCUPANCY[ans.occupancy] ?? OCCUPANCY.o2;
  const ms: Milestone[] = [];
  let previous = 0;

  for (const row of built.rows) {
    const tramo = TIER_NAMES.indexOf(row.tier) + 1;
    const th = row.xpThreshold / 10;
    const isTierUp = / to /.test(row.milestone);
    const n = ms.length + 1;

    if (isTierUp) {
      ms.push({ n, tramo, type: "nivel", tier: TIERS[tramo], th, cb: 0, cap: 0, V: 0 });
    } else if (kindOf(row).startsWith("perk-")) {
      ms.push({ n, tramo, type: "ventaja", th, cb: 0, cap: 0, V: 0 });
    } else {
      const cb = inv * (th - previous);

      ms.push({
        n,
        tramo,
        type: "premio",
        th,
        cb,
        cap: cb * (1 + P.tol),
        // The old engine's value target: a fixed share of the budget comes back as perceived value,
        // and a fuller agenda (dearer chair time) asks for a bigger gift for the same budget.
        V: ((cb / inv) * P.vb) / occupancy.svc,
        early: tramo === 1
      });
    }

    previous = th;
  }

  const niveles = ms.filter((m) => m.type === "nivel");
  const tramos: LadderSegment[] = niveles.map((nivel, index) => {
    const start = index === 0 ? 0 : niveles[index - 1].th / est.A;
    const end = nivel.th / est.A;
    const inside = ms.filter((m) => m.tramo === index + 1 && m.type !== "nivel");

    return {
      i: index + 1,
      tier: TIERS[index + 1],
      gap: end - start,
      start,
      end,
      budget: inside.reduce((sum, m) => sum + m.cb, 0),
      // Real visits, not progress euros: a Diamante euro is worth 1.3 progress euros.
      realVisits: ((end - start) * est.visits) / TIER_BENEFITS[TIERS[index]].mult,
      hitos: inside.length,
      ventajas: inside.filter((m) => m.type === "ventaja").length
    };
  });

  const last = ms[ms.length - 1];
  const Y = last.th / est.A;
  const P1 = tramos[0].gap;

  return {
    // Neutral: the algorithm has no geometric growth between segments. 1 means "none", and nothing
    // outside the old engine's own guarantees reads it.
    R: 1,
    Y,
    tramos,
    ms,
    inv,
    P: P1,
    S: Y / P1,
    visitsSilver: tramos[0].realVisits!,
    floorApplied: false,
    counts: tramos.map((t) => t.hitos!),
    last
  };
};
