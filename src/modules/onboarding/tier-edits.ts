import { slotAccepts } from "./engine";
import type { Program } from "./engine.types";
import { generatorOf } from "./generator";
import type { SpecialChoice, SwapResult } from "./swap";

/**
 * What an edit may do to a programme the tier algorithm built.
 *
 * The old engine's edit tools let an admin add and remove milestones, move thresholds and change
 * the multipliers. On a new-generator programme any of those would make it stop being the
 * algorithm's, so they are refused with a reason. What is left to the clinic is the gift at each
 * reward (within the kind of step it is), choosing the steps still undecided, and the texts.
 */
export const STRUCTURE_REFUSAL =
  "Este programa sigue el algoritmo de Voone: no se pueden añadir ni quitar premios, ni mover los umbrales, ni cambiar la repetición después de Diamante ni los multiplicadores. Sí puedes cambiar el regalo de cada premio.";

export const isNewGenerator = (program: Program): boolean => generatorOf(program) === "v2";

/** A refusal for an edit that changes the programme's shape, or null for a programme the old engine made. */
export const refuseStructure = (program: Program): SwapResult | null =>
  isNewGenerator(program) ? { ok: false, reason: STRUCTURE_REFUSAL } : null;

/** Why this choice cannot go in that step of a new-generator programme, or null when it can. */
export const refuseSlotEdit = (
  program: Program,
  milestone: number,
  choice: { alternative: number } | { itemId: string } | SpecialChoice
): string | null => {
  const m = program.lad.ms.find((x) => x.n === milestone);

  if (m && m.type !== "premio") {
    return "Este puesto lo fija el algoritmo de Voone (un beneficio o una subida de nivel) y no se puede cambiar por un premio.";
  }

  if ("kind" in choice) {
    return "En este programa los premios son artículos del catálogo: elige un artículo.";
  }

  return null;
};

/** After a choice: a product step holds only products and a treatment step only treatments. */
export const checkSlotKind = (program: Program, milestone: number): string | null => {
  const chosen = program.chosen.find((c) => c.m.n === milestone);
  const kind = chosen?.m.slot;

  if (!chosen || (kind !== "premio-retail" && kind !== "premio-treatment")) return null;

  return chosen.o.items.some((item) => !slotAccepts(kind, item))
    ? kind === "premio-retail"
      ? "Este puesto es un producto: elige un producto de tu catálogo."
      : "Este puesto es un tratamiento: elige un tratamiento de tu catálogo."
    : null;
};
