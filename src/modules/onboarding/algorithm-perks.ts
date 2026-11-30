import { buildPerk, type PerkSources } from "./engine";
import type { Perk } from "./engine.types";
import type { SlotKind } from "./tier-algorithm-slots";

/**
 * What a tier-algorithm slot becomes when it is a perk rather than a catalogue gift.
 *
 * Every perk is built by the engine's own `buildPerk`, from the same sources, so a perk reads
 * identically whichever generator made the programme. Three outcomes besides a perk:
 *
 * - `fallbackToRetail`: a free diagnosis needs a diagnosis row in the catalogue. With none, the
 *   slot is not lost: the caller gives it a retail reward instead and says so in a note.
 * - `pending`: a surprise needs a pool of cheap items to choose from. With none the slot stays
 *   undecided, exactly like a `tbd` slot, and blocks publishing until the clinic chooses.
 * - `{}`: the slot is not a perk at all (a gift, a tier-up, a pending slot).
 */
export interface SlotPerk {
  perk?: Perk;
  fallbackToRetail?: boolean;
  pending?: boolean;
}

/** `occurrence` rotates which diagnosis row a free diagnosis uses, when a programme has several. */
export const perkForSlot = (kind: SlotKind, sources: PerkSources, occurrence = 0): SlotPerk => {
  if (kind === "perk-doble") return { perk: buildPerk("doble", sources) };

  if (kind === "perk-diag") {
    return sources.dias.length > 0
      ? { perk: buildPerk("diag", sources, occurrence) }
      : { fallbackToRetail: true };
  }

  if (kind === "perk-sorpresa") {
    return sources.pool.length > 0 ? { perk: buildPerk("sorpresa", sources) } : { pending: true };
  }

  return {};
};
