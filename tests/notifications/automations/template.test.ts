import { AutomationEvent } from "@prisma/client";
import { describe, expect, it } from "vitest";

import {
  AUTOMATION_CATALOG,
  allowedVariables,
  automationDefinition,
  reviewRatingPage
} from "../../../src/modules/notifications/automations/catalog";
import {
  firstName,
  linkifyForGoogle,
  personalise,
  renderTemplate,
  unknownVariables
} from "../../../src/modules/notifications/template";

describe("renderTemplate", () => {
  it("fills every placeholder", () => {
    expect(
      renderTemplate("Hola {first_name}, bienvenida a {clinic_name}", {
        first_name: "Lucía",
        clinic_name: "Clínica Sol"
      })
    ).toBe("Hola Lucía, bienvenida a Clínica Sol");
  });

  it("never leaves a raw placeholder on a member's phone", () => {
    expect(renderTemplate("Hola {first_name}!", {})).toBe("Hola !");
  });

  it("leaves braces that are not variables alone", () => {
    expect(renderTemplate("{ 10% } {first_name}", { first_name: "Ana" })).toBe("{ 10% } Ana");
  });
});

describe("personalise", () => {
  it("uses the member's first name", () => {
    expect(personalise("¡Hola {first_name}!", "María José López")).toBe("¡Hola María!");
  });

  it("closes up punctuation when there is no name to put in", () => {
    expect(personalise("¡Hola {first_name}!", null)).toBe("¡Hola!");
    expect(personalise("Hola {first_name}, tienes un 20%", "")).toBe("Hola, tienes un 20%");
  });

  it("leaves text without the variable alone", () => {
    expect(personalise("Tienes un 20% de descuento", "Ana")).toBe("Tienes un 20% de descuento");
  });
});

describe("firstName", () => {
  it("takes the first word of the stored name", () => {
    expect(firstName("María José López")).toBe("María");
    expect(firstName("  Ana ")).toBe("Ana");
    expect(firstName("")).toBe("");
    expect(firstName(null)).toBe("");
  });
});

describe("unknownVariables", () => {
  it("reports names the event does not provide", () => {
    expect(unknownVariables("{first_name} {nope}", ["first_name"])).toEqual(["nope"]);
  });
});

describe("the automation catalog", () => {
  it.each(AUTOMATION_CATALOG.map((definition) => [definition.event, definition] as const))(
    "%s defaults only use its own variables and fit the limits",
    (_event, definition) => {
      expect(unknownVariables(definition.defaults.header, definition.variables)).toEqual([]);
      expect(unknownVariables(definition.defaults.body, definition.variables)).toEqual([]);
      expect(definition.defaults.header.length).toBeLessThanOrEqual(60);
      expect(definition.defaults.body.length).toBeLessThanOrEqual(500);
    }
  );

  it("switches off by default the events that need a clinic value", () => {
    for (const definition of AUTOMATION_CATALOG.filter((entry) => entry.requires)) {
      expect(definition.defaults.enabled).toBe(false);
    }
  });
});

describe("the review request's rating page in the catalog", () => {
  const review = automationDefinition(AutomationEvent.REVIEW_REQUEST);
  const page = reviewRatingPage();

  it("keeps the original request's copy, variables and threshold for clinics without it", () => {
    // Served verbatim to frontends from before the page, and read live by clinics with no row.
    expect(review.variables).toEqual(["first_name", "clinic_name", "google_maps_link"]);
    expect(review.defaults.body).toContain("{google_maps_link}");
    expect(review.timing?.map((field) => field.key)).toEqual(["minVisits"]);
  });

  it("has copy that sends the link, uses only the page's variables and fits the limits", () => {
    expect(page.body).toContain("{feedback_link}");
    expect(unknownVariables(page.body, allowedVariables(review, true))).toEqual([]);
    expect(page.body.length).toBeLessThanOrEqual(500);
  });

  it("defaults to a visit count inside its own range", () => {
    expect(page.everyVisits.default).toBeGreaterThanOrEqual(page.everyVisits.min);
    expect(page.everyVisits.default).toBeLessThanOrEqual(page.everyVisits.max);
  });

  it("offers {feedback_link} only to the review request, and only with the page on", () => {
    expect(allowedVariables(review, false)).not.toContain("feedback_link");
    expect(allowedVariables(review, true)).toContain("feedback_link");

    for (const definition of AUTOMATION_CATALOG.filter((entry) => entry !== review)) {
      expect(definition.ratingPage).toBeUndefined();
      expect(allowedVariables(definition, true)).not.toContain("feedback_link");
    }
  });
});

describe("linkifyForGoogle", () => {
  it("wraps a bare URL in an anchor, keeping the sentence's punctuation outside the link", () => {
    expect(linkifyForGoogle("Déjanos tu reseña: https://g.page/r/abc/review.")).toBe(
      'Déjanos tu reseña: <a href="https://g.page/r/abc/review">https://g.page/r/abc/review</a>.'
    );
  });

  it("leaves text that already has an anchor, or no URL, untouched", () => {
    const linked = 'Hola <a href="https://g.page/r/abc">aquí</a>';

    expect(linkifyForGoogle(linked)).toBe(linked);
    expect(linkifyForGoogle("Sin enlaces")).toBe("Sin enlaces");
  });
});
