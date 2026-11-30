import { describe, expect, it } from "vitest";

import {
  ALGORITHM_ENGINE_VERSION,
  defaultGenerator,
  generatorOf
} from "../../src/modules/onboarding/generator";

/**
 * Which engine made a stored programme. Everything that routes on it (editing, comparison, redraft)
 * must default to the old engine, so a live programme can never be sent to the new rules.
 */
describe("generatorOf", () => {
  it.each(["2.0.0", "2.1.0", "2.10.3"])("calls %s the new generator", (engineVersion) => {
    expect(generatorOf({ engineVersion })).toBe("v2");
  });

  it.each(["1.2.0", "1.1.0", "1.0.0", "0.9.0"])("calls %s the old engine", (engineVersion) => {
    expect(generatorOf({ engineVersion })).toBe("v1");
  });

  it("calls a programme with no tag, or an empty or odd one, the old engine", () => {
    expect(generatorOf({})).toBe("v1");
    expect(generatorOf({ engineVersion: undefined })).toBe("v1");
    expect(generatorOf({ engineVersion: "" })).toBe("v1");
    expect(generatorOf({ engineVersion: "v2" })).toBe("v1");
    expect(generatorOf({ engineVersion: "12.0.0" })).toBe("v1");
    expect(generatorOf({ engineVersion: "2" })).toBe("v1");
  });

  it("recognises the tag the new generator stamps", () => {
    expect(generatorOf({ engineVersion: ALGORITHM_ENGINE_VERSION })).toBe("v2");
  });
});

describe("defaultGenerator", () => {
  it("is the old engine unless the setting says otherwise", () => {
    expect(defaultGenerator(undefined)).toBe("v1");
    expect(defaultGenerator("v1")).toBe("v1");
    expect(defaultGenerator("v2")).toBe("v2");
  });

  it("is the old engine with nothing configured, so shipping the code changes no clinic", () => {
    expect(defaultGenerator()).toBe("v1");
  });
});
