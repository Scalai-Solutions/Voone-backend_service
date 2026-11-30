import { OnboardingProgramStatus } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { compareFiveYears } from "../../src/modules/onboarding/comparison";
import { toEngineCatalog } from "../../src/modules/onboarding/catalog.repository";
import { ENGINE_VERSION } from "../../src/modules/onboarding/engine.config";
import type { Answers, Program } from "../../src/modules/onboarding/engine.types";
import { isEngineError } from "../../src/modules/onboarding/engine.types";
import { ALGORITHM_ENGINE_VERSION, generatorOf } from "../../src/modules/onboarding/generator";
import { OnboardingService } from "../../src/modules/onboarding/onboarding.service";
import { swapRewardToItem } from "../../src/modules/onboarding/swap";
import { runTierAlgorithm } from "../../src/modules/onboarding/tier-generator";
import { refreshClinicCards } from "../../src/modules/wallet-refresh/clinic-card-refresh";
import {
  ANSWERS,
  catalogue,
  database,
  newProgram,
  oldProgram,
  rowOf,
  rows,
  treatmentId
} from "./lifecycle-harness";

vi.mock("../../src/modules/onboarding/runtime/placement", () => ({
  placeMembersOnProgram: vi.fn(async () => undefined)
}));
vi.mock("../../src/modules/wallet-refresh/clinic-card-refresh", () => ({
  refreshClinicCards: vi.fn(async () => 0)
}));

/**
 * The whole-branch review's findings, each pinned by a test that failed first.
 */

beforeEach(() => vi.mocked(refreshClinicCards).mockClear());

const ENGINE_REFUSAL = /otro motor/;

/** Every undecided step of a new-generator draft chosen, so only the engine question remains. */
const completed = async (service: OnboardingService, program: Program, id: string) => {
  const item = treatmentId(program);

  for (const m of program.lad.ms.filter((x) => x.slot === "pending")) {
    await service.swapMilestone("c1", id, m.n, { itemId: item });
  }
  await service.swapRecurringReward("c1", id, { itemId: item });
};

describe("a live programme is never moved to the other engine", () => {
  it("a new draft inherits the live programme's engine, whatever the setting says", async () => {
    for (const [liveIs, setting] of [
      ["v1", "v2"],
      ["v2", "v1"]
    ] as const) {
      const live = liveIs === "v1" ? oldProgram() : newProgram();
      const db = database([rowOf("live", OnboardingProgramStatus.ACTIVO, live)]);

      await new OnboardingService(db.prisma, catalogue, () => setting).createDraft("c1", ANSWERS);

      expect(generatorOf(db.created[0].data.output as Program)).toBe(liveIs);
    }
  });

  it("refuses a draft for the other engine than the live programme's, even when asked", async () => {
    const onV1 = database([rowOf("live", OnboardingProgramStatus.ACTIVO, oldProgram())]);
    const onV2 = database([rowOf("live", OnboardingProgramStatus.ACTIVO, newProgram())]);

    await expect(
      new OnboardingService(onV1.prisma, catalogue).createDraft("c1", ANSWERS, { generator: "v2" })
    ).rejects.toThrow(ENGINE_REFUSAL);
    await expect(
      new OnboardingService(onV2.prisma, catalogue).createDraft("c1", ANSWERS, { generator: "v1" })
    ).rejects.toThrow(ENGINE_REFUSAL);
    expect(onV1.created).toHaveLength(0);
    expect(onV2.created).toHaveLength(0);
  });

  it("lets a clinic with no live programme choose either engine", async () => {
    const db = database([]);

    await new OnboardingService(db.prisma, catalogue).createDraft("c1", ANSWERS, {
      generator: "v2"
    });

    expect(generatorOf(db.created[0].data.output as Program)).toBe("v2");
  });

  it("refuses to publish a draft made by the other engine than the live programme's", async () => {
    const fresh = newProgram();
    const db = database([
      rowOf("live", OnboardingProgramStatus.ACTIVO, oldProgram()),
      rowOf("d1", OnboardingProgramStatus.BORRADOR, structuredClone(fresh))
    ]);
    const service = new OnboardingService(db.prisma, catalogue);

    await completed(service, fresh, "d1");

    await expect(service.publish("c1", "d1")).rejects.toThrow(ENGINE_REFUSAL);
    expect(db.table.find((r) => r.id === "live")!.status).toBe(OnboardingProgramStatus.ACTIVO);

    const backwards = database([
      rowOf("live", OnboardingProgramStatus.ACTIVO, structuredClone(fresh)),
      rowOf("d1", OnboardingProgramStatus.BORRADOR, oldProgram())
    ]);

    await expect(
      new OnboardingService(backwards.prisma, catalogue).publish("c1", "d1")
    ).rejects.toThrow(ENGINE_REFUSAL);
  });
});

describe("publishing checks the programme, not only its notes", () => {
  it("refuses a new-generator draft with undecided steps even when its review notes are blank", async () => {
    const blank: Program = { ...newProgram(), review: [] };
    const db = database([rowOf("d1", OnboardingProgramStatus.BORRADOR, blank)]);

    await expect(new OnboardingService(db.prisma, catalogue).publish("c1", "d1")).rejects.toThrow(
      /Elige el regalo de/
    );
    expect(db.table[0].status).toBe(OnboardingProgramStatus.BORRADOR);
  });
});

describe("the five-year comparison of a new-generator draft", () => {
  it("says it cannot compare, rather than showing a spurious loss, while the baseline had undecided steps", async () => {
    const fresh = newProgram();
    const db = database([
      rowOf("d1", OnboardingProgramStatus.BORRADOR, {
        ...fresh,
        recommended: structuredClone(fresh)
      } as Program)
    ]);
    const service = new OnboardingService(db.prisma, catalogue);

    await completed(service, fresh, "d1");

    const comparison = compareFiveYears({
      output: db.table[0].output,
      answers: ANSWERS,
      catalogSnapshot: toEngineCatalog(rows as never),
      engineVersion: fresh.engineVersion,
      configVersion: fresh.configVersion
    });

    expect(comparison.delta).toBeNull();
    expect(comparison.recommendedNet5y).toBeNull();
    expect(comparison.reason).toMatch(/no gift chosen|undecided/i);
  });
});

describe("a visit frequency the algorithm moved", () => {
  const generate = (visits: number): Program => {
    const answers: Answers = { ...ANSWERS, visitsValue: visits };
    const result = runTierAlgorithm(toEngineCatalog(rows as never), answers);

    if (isEngineError(result)) throw new Error(result.error);

    return result;
  };

  it("says so, with both figures, so the admin sees why it is not what she typed", () => {
    const note = generate(9.3).adapt.find((n) => /visitas al año/.test(n));

    expect(note).toMatch(/7,4/);
    expect(note).toMatch(/9,3/);
  });

  it("says nothing when the answer is one of the options", () => {
    expect(generate(7.4).adapt.some((n) => /visitas al año/.test(n))).toBe(false);
  });
});

describe("the old engine's edit path is untouched", () => {
  it("still refuses a reward with no chosen entry, as it did before the new generator existed", () => {
    const program = oldProgram();
    const removed = program.chosen.pop()!;
    const result = swapRewardToItem(program, ANSWERS, removed.m.n, treatmentId(program));

    expect(result).toEqual({
      ok: false,
      reason: "Ese hito no tiene un premio que se pueda cambiar."
    });
  });
});

describe("the two generators' version tags never overlap", () => {
  it("keeps the old engine's tag out of the new generator's namespace", () => {
    expect(ENGINE_VERSION.startsWith("2.")).toBe(false);
    expect(generatorOf({ engineVersion: ENGINE_VERSION })).toBe("v1");
    expect(generatorOf({ engineVersion: ALGORITHM_ENGINE_VERSION })).toBe("v2");
  });
});

describe("the questions screen is told which engine a new draft would use", () => {
  const estimatesFor = async (live: Program | null, setting: "v1" | "v2") => {
    const db = database(live ? [rowOf("live", OnboardingProgramStatus.ACTIVO, live)] : []);

    return new OnboardingService(db.prisma, catalogue, () => setting).estimatesFor("c1");
  };

  it("is the configured engine for a clinic with no live programme", async () => {
    expect((await estimatesFor(null, "v1")).generator).toBe("v1");
    expect((await estimatesFor(null, "v2")).generator).toBe("v2");
  });

  it("is the live programme's engine for a clinic that has one, whatever the setting", async () => {
    expect((await estimatesFor(oldProgram(), "v2")).generator).toBe("v1");
    expect((await estimatesFor(newProgram(), "v1")).generator).toBe("v2");
  });
});
