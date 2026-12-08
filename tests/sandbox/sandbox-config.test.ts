import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const NAMES = ["SANDBOX_ENABLED", "SANDBOX_CLINIC_IDS"] as const;

const saved: Record<string, string | undefined> = {};

// config/env.ts parses at import time; empty strings stand for "unset" (see billing-env.test.ts).
const load = async (values: Partial<Record<(typeof NAMES)[number], string>>) => {
  for (const name of NAMES) process.env[name] = values[name] ?? "";

  vi.resetModules();

  const { config } = await import("../../src/config/env");
  const { sandboxSettings, sandboxAvailableFor } =
    await import("../../src/modules/sandbox/sandbox.config");
  const settings = sandboxSettings(config);

  return { config, settings, available: (id: string) => sandboxAvailableFor(settings, id) };
};

beforeEach(() => {
  for (const name of NAMES) saved[name] = process.env[name];
});

afterEach(() => {
  for (const name of NAMES) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

describe("sandbox configuration", () => {
  it("is off by default, so shipping the code changes no clinic", async () => {
    const { settings, available } = await load({});

    expect(settings).toEqual({ enabled: false, allowedClinicIds: [] });
    expect(available("clinic-a")).toBe(false);
  });

  it("treats blank values as unset", async () => {
    const { settings } = await load({ SANDBOX_ENABLED: "  ", SANDBOX_CLINIC_IDS: "   " });

    expect(settings).toEqual({ enabled: false, allowedClinicIds: [] });
  });

  it("stays off with an allowlist but without the flag", async () => {
    const { settings, available } = await load({ SANDBOX_CLINIC_IDS: "clinic-a" });

    expect(settings.enabled).toBe(false);
    expect(available("clinic-a")).toBe(false);
  });

  it("enabled with an empty allowlist means every clinic", async () => {
    const { settings, available } = await load({ SANDBOX_ENABLED: "true" });

    expect(settings).toEqual({ enabled: true, allowedClinicIds: [] });
    expect(available("clinic-a")).toBe(true);
    expect(available("clinic-b")).toBe(true);
  });

  it("enabled with an allowlist means only the listed clinics", async () => {
    const { settings, available } = await load({
      SANDBOX_ENABLED: "true",
      SANDBOX_CLINIC_IDS: " clinic-a , clinic-c,, "
    });

    expect(settings.allowedClinicIds).toEqual(["clinic-a", "clinic-c"]);
    expect(available("clinic-a")).toBe(true);
    expect(available("clinic-c")).toBe(true);
    expect(available("clinic-b")).toBe(false);
  });

  it("an explicit false is off", async () => {
    const { settings } = await load({ SANDBOX_ENABLED: "false" });

    expect(settings.enabled).toBe(false);
  });

  it("refuses a flag that is neither true nor false", async () => {
    await expect(load({ SANDBOX_ENABLED: "yes" })).rejects.toThrow();
  });
});
