import { describe, expect, it } from "vitest";

import { run } from "../../src/modules/onboarding/engine";
import type { Answers, CatalogItem, Program } from "../../src/modules/onboarding/engine.types";
import { isEngineError } from "../../src/modules/onboarding/engine.types";
import { presentProgram } from "../../src/modules/onboarding/presentation";
import { runTierAlgorithm } from "../../src/modules/onboarding/tier-generator";
import sapphira from "./reference/sapphira.catalogo.json";

/**
 * What the admin screen is told about how a programme was made, so it can show the steps a clinic
 * still has to choose and hide the edits a new-generator programme does not allow.
 */

const ANSWERS: Answers = {
  ticket: null,
  freq: null,
  ticketValue: 80,
  visitsValue: 7.4,
  objective: "equilibrado",
  investment: "equilibrado",
  occupancy: "o2",
  members: "m3"
};

const ok = (result: ReturnType<typeof run>): Program => {
  if (isEngineError(result)) throw new Error(result.error);

  return result;
};

describe("presentProgram: how it was made", () => {
  it("says an old-engine programme is one, with nothing pending", () => {
    const presented = presentProgram(ok(run(sapphira as CatalogItem[], ANSWERS)), {
      forAdmin: true
    });

    expect(presented.generator).toBe("v1");
    expect(presented.algorithm).toBeUndefined();
    expect(presented.pendingMilestones).toEqual([]);
    expect(presented.recurringPending).toBe(false);
  });

  it("says a new-generator programme is one, and how it was built", () => {
    const program = ok(
      runTierAlgorithm(sapphira as CatalogItem[], ANSWERS, { firstMilestoneVisits: 1 })
    );
    const presented = presentProgram(program, { forAdmin: true });

    expect(presented.generator).toBe("v2");
    expect(presented.algorithm).toEqual(program.algorithm);
    expect(presented.algorithm?.firstMilestoneVisits).toBe(1);
  });

  it("lists the steps still to be chosen: Platinum's undecided rewards and Diamante's recurring one", () => {
    const program = ok(runTierAlgorithm(sapphira as CatalogItem[], ANSWERS));
    const presented = presentProgram(program, { forAdmin: true });
    const platinum = program.lad.ms
      .filter((m) => m.tramo === 4 && m.type === "premio")
      .map((m) => m.n);

    expect(presented.pendingMilestones).toEqual(platinum);
    expect(presented.recurringPending).toBe(true);
  });

  it("tells a client nothing about it, the same as every other admin-only field", () => {
    const program = ok(runTierAlgorithm(sapphira as CatalogItem[], ANSWERS));
    const forClient = presentProgram(program);

    expect(JSON.stringify(forClient)).not.toContain("firstMilestoneVisits");
    expect(forClient).not.toHaveProperty("pendingMilestones");
    expect(forClient).not.toHaveProperty("algorithm");
  });
});
