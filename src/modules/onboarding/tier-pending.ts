import { TIERS, TIER_NAMES } from "./engine.config";
import type { Milestone, Program } from "./engine.types";

/**
 * The blocking notes for the steps of a tier-algorithm programme that have no gift yet.
 *
 * A step is undecided (`tbd` in the preset: Platinum's rewards and Diamante's recurring one), or
 * nothing in the catalogue fits it. The clinic chooses those by hand, and the programme cannot be
 * published while one is left. The generator writes these notes and every edit refreshes them, so
 * a note disappears exactly when its step is chosen.
 */
const PREFIX = "Elige el regalo de ";

export const pendingNote = (name: string): string =>
  `${PREFIX}${name}: todavía no tiene ninguno y no se puede publicar sin él.`;

export const isPendingNote = (note: string): boolean => note.startsWith(PREFIX);

/** Where a reward sits, as the clinic reads it: "Platino, hito 2". */
export const slotLabel = (ms: readonly Milestone[], milestone: Milestone): string => {
  const inTier = ms.filter((m) => m.tramo === milestone.tramo && m.type !== "nivel");

  return `${TIER_NAMES[TIERS[milestone.tramo - 1]]}, hito ${inTier.findIndex((m) => m.n === milestone.n) + 1}`;
};

/** The rewards on the ladder that have no gift chosen: nothing is issued at them until one is. */
export const undecidedRewards = (program: Pick<Program, "lad" | "chosen">): Milestone[] =>
  program.lad.ms.filter((m) => m.type === "premio" && !program.chosen.some((c) => c.m.n === m.n));

/** Diamante's repeating reward has no item and was not made double points, a surprise or free text. */
export const recurringUndecided = (program: Pick<Program, "rec">): boolean =>
  program.rec.o.items.length === 0 && !program.rec.special;

export const pendingNotesFor = (program: Pick<Program, "lad" | "chosen" | "rec">): string[] => [
  ...undecidedRewards(program).map((m) => pendingNote(slotLabel(program.lad.ms, m))),
  ...(recurringUndecided(program) ? [pendingNote("Diamante, premio recurrente")] : [])
];
