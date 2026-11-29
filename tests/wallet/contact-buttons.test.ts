import { describe, expect, it } from "vitest";

import {
  catalogueUrlFor,
  contactOf,
  extraButtonsOf
} from "../../src/wallet/engine/program-template";

describe("contact buttons on the card", () => {
  it("turns the centre's phone and email into tel: and mailto: links", () => {
    expect(
      contactOf({ contactPhone: "+34 910 00-00 00", contactEmail: "hola@clinic.com" })
    ).toEqual({
      call: { label: "Llamar al centro", url: "tel:+34910000000" },
      message: { label: "Escribir al centro", url: "mailto:hola@clinic.com" }
    });
  });

  it("adds nothing for a centre without contact details", () => {
    expect(contactOf({ contactPhone: null, contactEmail: null })).toEqual({});
    expect(contactOf({ contactPhone: "  ", contactEmail: "" })).toEqual({});
  });

  it("gives whichever of the two the centre has, on its own", () => {
    expect(contactOf({ contactPhone: "910000000" })).toEqual({
      call: { label: "Llamar al centro", url: "tel:910000000" }
    });
    expect(contactOf({ contactEmail: "hola@clinic.com" })).toEqual({
      message: { label: "Escribir al centro", url: "mailto:hola@clinic.com" }
    });
  });

  it("keeps them apart from the clinic's own buttons, which the pass places elsewhere", () => {
    expect(
      extraButtonsOf([{ label: "Instagram", url: "https://instagram.com/x" }]).map(
        (button) => button.label
      )
    ).toEqual(["Instagram"]);
  });
});

describe("the rewards catalogue link on the card", () => {
  it("is the clinic's public club page", () => {
    expect(catalogueUrlFor("https://voone.es", "42xtv", true)).toBe("https://voone.es/club/42xtv");
    expect(catalogueUrlFor(" https://voone.es/ ", "a b", true)).toBe("https://voone.es/club/a%20b");
  });

  it("is absent unless the clinic has a live programme, a slug and a base URL", () => {
    // The club page answers 404 for any other clinic, and a broken link is worse than none.
    expect(catalogueUrlFor("https://voone.es", "42xtv", false)).toBeUndefined();
    expect(catalogueUrlFor("https://voone.es", null, true)).toBeUndefined();
    expect(catalogueUrlFor(undefined, "42xtv", true)).toBeUndefined();
    expect(catalogueUrlFor("  ", "42xtv", true)).toBeUndefined();
  });
});
