import { describe, expect, it } from "vitest";

import { AutomationSettingsService } from "../../../src/modules/notifications/automations/automation-settings.service";
import { reviewRatingPage } from "../../../src/modules/notifications/automations/catalog";
import { notificationSettingsPatchSchema } from "../../../src/modules/notifications/notifications.schema";

const GOOGLE = "https://g.page/r/abc/review";
const FORM = "https://forms.gle/abc";
const PAGE_BODY = reviewRatingPage().body;
const REVIEW_ROW = {
  event: "REVIEW_REQUEST",
  enabled: true,
  header: "¿Qué tal tu experiencia en {clinic_name}? ⭐",
  notify: true
};

interface Write {
  create: Record<string, unknown>;
  update: Record<string, unknown>;
}

/** A clinic's stored settings and automation rows, recording what a save writes and reads. */
const build = (
  stored: { settings?: Record<string, unknown>; rows?: Array<Record<string, unknown>> } = {}
) => {
  const settingsWrites: Write[] = [];
  const automationWrites: Write[] = [];
  const clinicReads: unknown[] = [];
  const prisma = {
    clinicNotificationSettings: {
      upsert: async (args: Write) => {
        settingsWrites.push(args);
        return {
          notifyOnCredit: "MILESTONE_AND_TIER",
          marketingEnabled: true,
          googleReviewUrl: GOOGLE,
          ratingPageEnabled: false,
          ratingEveryVisits: 3,
          googleFormUrl: null,
          ...stored.settings
        };
      }
    },
    clinicAutomation: {
      findMany: async () => stored.rows ?? [],
      upsert: async (args: Write) => (automationWrites.push(args), args)
    },
    clinic: {
      findUnique: async (args: unknown) => (clinicReads.push(args), { name: "Clínica Sapphira" })
    },
    $transaction: async (ops: unknown[]) => Promise.all(ops)
  };

  return {
    service: new AutomationSettingsService(prisma as never),
    /** What the save wrote to the clinic's settings row (reads upsert with an empty update). */
    saved: () => settingsWrites.filter((write) => Object.keys(write.update).length > 0),
    automationWrites,
    clinicReads
  };
};

/** A clinic that switched the page on, with its copy holding the link. */
const pageOn = (settings: Record<string, unknown> = {}) =>
  build({
    settings: { ratingPageEnabled: true, googleFormUrl: FORM, ...settings },
    rows: [{ ...REVIEW_ROW, body: PAGE_BODY }]
  });

describe("rating page settings", () => {
  it("is off for a clinic that never switched it on", async () => {
    const { service } = build();

    expect(await service.get("c1")).toMatchObject({
      ratingPageEnabled: false,
      ratingEveryVisits: 3,
      googleFormUrl: null
    });
  });

  it("switches on in one save that brings the form link and the page's copy", async () => {
    const { service, saved, automationWrites } = build();

    await service.patch("c1", {
      ratingPageEnabled: true,
      ratingEveryVisits: 4,
      googleFormUrl: FORM,
      automations: { REVIEW_REQUEST: { enabled: true, body: PAGE_BODY } }
    });

    expect(saved()).toHaveLength(1);
    expect(saved()[0].update).toMatchObject({
      ratingPageEnabled: true,
      ratingEveryVisits: 4,
      googleFormUrl: FORM,
      ratingPageEnabledAt: expect.any(Date)
    });
    expect(automationWrites[0].update).toMatchObject({ enabled: true, body: PAGE_BODY });
  });

  it("records when it was switched on only as it goes from off to on", async () => {
    const { service, saved } = pageOn();

    await service.patch("c1", { ratingEveryVisits: 5 });

    expect(saved()[0].update).toEqual({ ratingEveryVisits: 5 });
  });

  it("refuses the page without the clinic's form link", async () => {
    const { service } = build();

    await expect(
      service.patch("c1", {
        ratingPageEnabled: true,
        automations: { REVIEW_REQUEST: { body: PAGE_BODY } }
      })
    ).rejects.toThrow(/enlace del formulario/);
  });

  it("refuses clearing the form link while the page is on", async () => {
    const { service } = pageOn();

    await expect(service.patch("c1", { googleFormUrl: null })).rejects.toThrow(
      /enlace del formulario/
    );
  });

  it("refuses the page while the message has no {feedback_link} to send", async () => {
    const { service } = build();

    await expect(
      service.patch("c1", { ratingPageEnabled: true, googleFormUrl: FORM })
    ).rejects.toThrow(/debe incluir \{feedback_link\}/);
  });

  it("refuses {feedback_link} in the copy while the page is off", async () => {
    const { service } = build();

    await expect(
      service.patch("c1", { automations: { REVIEW_REQUEST: { body: "Hola {feedback_link}" } } })
    ).rejects.toThrow(/variable no disponible: \{feedback_link\}/);
    await expect(
      service.patch("c1", { automations: { REVIEW_REQUEST: { header: "Valora {feedback_link}" } } })
    ).rejects.toThrow(/variable no disponible: \{feedback_link\}/);
  });

  it("refuses switching the page off while the copy still sends its link", async () => {
    const { service } = pageOn();

    await expect(service.patch("c1", { ratingPageEnabled: false })).rejects.toThrow(
      /solo funciona con la página de valoración activada/
    );
  });

  it("switches off together with the original copy back", async () => {
    const { service, saved } = pageOn();
    const original = "¡Hola {first_name}! Valóranos en Google {google_maps_link}";

    await service.patch("c1", {
      ratingPageEnabled: false,
      automations: { REVIEW_REQUEST: { body: original } }
    });

    expect(saved()[0].update).toEqual({ ratingPageEnabled: false });
  });

  it("offers {feedback_link} to the review request only", async () => {
    const { service } = pageOn();

    await expect(
      service.patch("c1", { automations: { BIRTHDAY: { body: "Hola {feedback_link}" } } })
    ).rejects.toThrow(/variable no disponible: \{feedback_link\}/);
  });

  it("refuses a message whose link an Apple card would cut off", async () => {
    const { service } = pageOn();

    await expect(
      service.patch("c1", {
        automations: { REVIEW_REQUEST: { body: `${"x".repeat(260)} {feedback_link}` } }
      })
    ).rejects.toThrow(/acorta el mensaje unos \d+ caracteres/);
  });

  it("refuses a longer Google link that would push the rating link off an Apple card", async () => {
    const { service } = build({
      settings: { ratingPageEnabled: true, googleFormUrl: FORM },
      rows: [{ ...REVIEW_ROW, body: `Reseña {google_maps_link} o valora {feedback_link}` }]
    });

    await expect(
      service.patch("c1", { googleReviewUrl: `https://g.page/r/${"a".repeat(240)}/review` })
    ).rejects.toThrow(/acorta el mensaje unos \d+ caracteres/);
  });

  it("checks nothing new when a clinic without the page changes its Google link", async () => {
    const { service, clinicReads } = build();

    await expect(
      service.patch("c1", { googleReviewUrl: `https://g.page/r/${"a".repeat(240)}/review` })
    ).resolves.toBeDefined();
    expect(clinicReads).toEqual([]);
  });

  it("holds no unrelated save to the page's rules", async () => {
    // Stored state the page's rules would refuse: on, with no form link and no link in the copy.
    const { service, clinicReads } = build({
      settings: { ratingPageEnabled: true, googleFormUrl: null },
      rows: [{ ...REVIEW_ROW, body: "Sin enlace" }]
    });

    await expect(service.patch("c1", { marketingEnabled: false })).resolves.toBeDefined();
    await expect(
      service.patch("c1", { automations: { BIRTHDAY: { enabled: false } } })
    ).resolves.toBeDefined();
    expect(clinicReads).toEqual([]);
  });

  it("leaves a clinic without the page exactly as before when its review copy is saved", async () => {
    const { service, clinicReads, saved } = build();

    await service.patch("c1", {
      googleReviewUrl: GOOGLE,
      automations: { REVIEW_REQUEST: { enabled: true } }
    });

    expect(saved()[0].update).toEqual({ googleReviewUrl: GOOGLE });
    expect(clinicReads).toEqual([]);
  });
});

describe("rating page settings request body", () => {
  const parse = (body: unknown) => notificationSettingsPatchSchema.safeParse(body).success;

  it("accepts the page's fields", () => {
    expect(parse({ ratingPageEnabled: true, ratingEveryVisits: 3, googleFormUrl: FORM })).toBe(
      true
    );
    expect(parse({ googleFormUrl: null })).toBe(true);
  });

  it("refuses a visit count outside 1-20, or not whole", () => {
    expect(parse({ ratingEveryVisits: 0 })).toBe(false);
    expect(parse({ ratingEveryVisits: 21 })).toBe(false);
    expect(parse({ ratingEveryVisits: 2.5 })).toBe(false);
  });

  it("refuses a form link that is not https", () => {
    expect(parse({ googleFormUrl: "http://forms.gle/abc" })).toBe(false);
    expect(parse({ googleFormUrl: "forms.gle/abc" })).toBe(false);
  });
});
