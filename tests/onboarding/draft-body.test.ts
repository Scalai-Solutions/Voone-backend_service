import { describe, expect, it } from "vitest";

import { draftBodySchema, splitDraftBody } from "../../src/modules/onboarding/onboarding.schema";

/**
 * The body of "make a draft" and "preview": the six answers, and optionally which generator builds
 * it and where the first Bronce milestone sits. The options are not answers, so they never reach
 * the stored answers: a redraft replays the answers and must not replay an option by accident.
 */

const ANSWERS = {
  ticket: null,
  freq: null,
  objective: "equilibrado",
  investment: "equilibrado",
  occupancy: "o2"
};

describe("draftBodySchema", () => {
  it("accepts the answers alone, as every caller sends them today", () => {
    const parsed = draftBodySchema.parse(ANSWERS);

    expect(parsed.generator).toBeUndefined();
    expect(parsed.firstMilestoneVisits).toBeUndefined();
  });

  it.each([1, 1.25])("accepts a first milestone at %s visits", (firstMilestoneVisits) => {
    expect(draftBodySchema.parse({ ...ANSWERS, firstMilestoneVisits }).firstMilestoneVisits).toBe(
      firstMilestoneVisits
    );
  });

  it.each([1.5, 0, 2, "1", null])("refuses a first milestone of %j", (firstMilestoneVisits) => {
    expect(draftBodySchema.safeParse({ ...ANSWERS, firstMilestoneVisits }).success).toBe(false);
  });

  it.each(["v1", "v2"])("accepts the generator %s", (generator) => {
    expect(draftBodySchema.parse({ ...ANSWERS, generator }).generator).toBe(generator);
  });

  it.each(["v3", "", 2, null])("refuses the generator %j", (generator) => {
    expect(draftBodySchema.safeParse({ ...ANSWERS, generator }).success).toBe(false);
  });

  it("still refuses a body whose answers are wrong", () => {
    expect(draftBodySchema.safeParse({ ...ANSWERS, objective: "nope" }).success).toBe(false);
  });
});

describe("splitDraftBody", () => {
  it("keeps the options out of the answers", () => {
    const { answers, options } = splitDraftBody(
      draftBodySchema.parse({ ...ANSWERS, generator: "v2", firstMilestoneVisits: 1 })
    );

    expect(options).toEqual({ generator: "v2", firstMilestoneVisits: 1 });
    expect(answers).not.toHaveProperty("generator");
    expect(answers).not.toHaveProperty("firstMilestoneVisits");
    expect(answers.objective).toBe("equilibrado");
  });

  it("gives options that are all undefined when none were sent", () => {
    expect(splitDraftBody(draftBodySchema.parse(ANSWERS)).options).toEqual({
      generator: undefined,
      firstMilestoneVisits: undefined
    });
  });
});
