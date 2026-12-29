import { Prisma, type Clinic, type PrismaClient } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";

import { signUpMember } from "../../src/modules/members/membership.service";

const AUREA = {
  id: "c1",
  slug: "aurea",
  name: "AURÉA",
  addressLine: "Calle de Serrano 21",
  pincode: "28001",
  privacyPolicyVersion: "v3",
  isActive: true,
  voonePlan: "starter",
  notificationsMonthlyQuota: 8,
  notificationsUsedThisMonth: 0,
  billingName: null,
  billingTaxId: null,
  billingEmail: null,
  billingAddressLine: null,
  billingPostalCode: null,
  contactPhone: null,
  contactEmail: null,
  perkValues: null,
  isSandbox: false,
  sandboxOfId: null,
  sandboxCopiedFrom: null,
  createdAt: new Date("2026-01-01T00:00:00Z"),
  updatedAt: new Date("2026-01-01T00:00:00Z")
} satisfies Clinic;

const INPUT = {
  name: "Verónica Navarro",
  email: undefined,
  phone: "+34612345678",
  phoneRaw: "612 34 56 78",
  phoneRegionAssumed: true,
  // Both optional on the form. A member who skipped them is the ordinary case, so that
  // is what the shared fixture represents.
  birthDate: undefined,
  birthYear: undefined,
  sex: undefined,
  consentMarketing: true,
  // Omitted by the public form, which is what the undefined represents. The service takes
  // the provenance as its own argument regardless, so this field never reaches the row.
  consentSource: undefined
};

const NOW = new Date("2026-09-11T10:00:00Z");

const uniqueViolation = () =>
  new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
    code: "P2002",
    clientVersion: Prisma.prismaVersion.client,
    meta: { target: ["clinicId", "phone"] }
  });

const db = (member: Record<string, unknown>, livePrograms = 0) =>
  ({
    // No test member holds the contact unless a test says so.
    member: { findFirst: vi.fn().mockResolvedValue(null), ...member },
    // A clinic without a live programme unless asked: new members take the template's lowest tier.
    onboardingProgram: { count: vi.fn().mockResolvedValue(livePrograms) },
    clinicTemplate: {
      findUnique: vi.fn().mockResolvedValue({
        tierRewards: [
          { name: "Bronze", minLifetimePoints: 0 },
          { name: "Gold", minLifetimePoints: 3000 }
        ]
      })
    }
  }) as unknown as PrismaClient;

describe("signUpMember", () => {
  it("starts a new member in the template's lowest tier at a clinic without a programme", async () => {
    const create = vi.fn().mockImplementation(async ({ data }) => ({ id: "m1", ...data }));

    await signUpMember(db({ create }), AUREA, INPUT, "qr_signup", NOW);

    expect(create.mock.calls[0][0].data.tier).toBe("Bronze");
  });

  it("starts a new member in Bronce at a clinic with a live programme", async () => {
    // Its first rung, so the card shows tier and benefits from sign-up and the first treatment
    // is not mistaken for a promotion.
    const create = vi.fn().mockImplementation(async ({ data }) => ({ id: "m1", ...data }));

    await signUpMember(db({ create }, 1), AUREA, INPUT, "qr_signup", NOW);

    expect(create.mock.calls[0][0].data.tier).toBe("Bronce");
  });

  it("gives the new member the code that goes on their card", async () => {
    // The number reception asks for out loud. Assigned at insert rather than later, so
    // there is never a member whose card has no identifier on it.
    const create = vi.fn().mockResolvedValue({ id: "m1" });

    await signUpMember(db({ create }), AUREA, INPUT, "qr_signup", NOW);

    expect(create.mock.calls[0][0].data.code).toMatch(/^[A-HJ-KM-NP-Z2-9]{5}$/);
  });

  it("returns no member id for a number that already existed", async () => {
    // Load-bearing, not a convenience. The route mints a pass claim only when memberId
    // is present, so this null is what stops someone typing a stranger's number at the
    // QR form and being handed that person's card.
    const create = vi.fn().mockRejectedValue(uniqueViolation());
    const update = vi.fn().mockResolvedValue({});

    const result = await signUpMember(db({ create, update }), AUREA, INPUT, "qr_signup", NOW);

    expect(result.memberId).toBeNull();
  });

  it("stores the canonical submission against the clinic", async () => {
    const create = vi.fn().mockResolvedValue({ id: "m-new" });

    await expect(signUpMember(db({ create }), AUREA, INPUT, "qr_signup", NOW)).resolves.toEqual({
      created: true,
      memberId: "m-new"
    });

    expect(create).toHaveBeenCalledWith({
      data: {
        clinicId: "c1",
        name: "Verónica Navarro",
        email: undefined,
        phone: "+34612345678",
        phoneRaw: "612 34 56 78",
        phoneRegionAssumed: true,
        birthDate: undefined,
        birthYear: undefined,
        sex: undefined,
        // Generated, so only its presence is asserted here. Its shape is owned by the
        // test above and by tests/common/short-code.test.ts.
        code: expect.any(String),
        normalizerVersion: 1,
        memberSince: 2026,
        tier: "Bronze",
        consentMarketing: true,
        consentMarketingAt: NOW,
        consentSource: "qr_signup",
        // Snapshot of the notice the member was actually shown, taken from the clinic.
        privacyPolicyVersion: "v3",
        privacyAcceptedAt: null,
        lastSignupAt: NOW
      }
    });
  });

  it("records no consent timestamp when marketing consent is declined", async () => {
    const create = vi.fn().mockResolvedValue({});

    await signUpMember(
      db({ create }),
      AUREA,
      { ...INPUT, consentMarketing: false },
      "qr_signup",
      NOW
    );

    expect(create.mock.calls[0][0].data).toMatchObject({
      consentMarketing: false,
      consentMarketingAt: null
    });
  });

  describe("when the number is already a member of this clinic", () => {
    it("counts the re-scan instead of failing", async () => {
      const create = vi.fn().mockRejectedValue(uniqueViolation());
      const update = vi.fn().mockResolvedValue({});

      await expect(
        signUpMember(db({ create, update }), AUREA, INPUT, "qr_signup", NOW)
      ).resolves.toEqual({
        created: false,
        memberId: null
      });

      expect(update).toHaveBeenCalledWith({
        where: { clinicId_phone: { clinicId: "c1", phone: "+34612345678" } },
        data: { signupCount: { increment: 1 }, lastSignupAt: NOW }
      });
    });

    it("never rewrites the stored name", async () => {
      // Otherwise anyone who knows a phone number could rename a real member, and that
      // name is what appears on the pass they show at reception.
      const create = vi.fn().mockRejectedValue(uniqueViolation());
      const update = vi.fn().mockResolvedValue({});

      await signUpMember(
        db({ create, update }),
        AUREA,
        { ...INPUT, name: "Otra" },
        "qr_signup",
        NOW
      );

      expect(update.mock.calls[0][0].data).not.toHaveProperty("name");
      expect(update.mock.calls[0][0].data).not.toHaveProperty("consentMarketing");
      expect(update.mock.calls[0][0].data).not.toHaveProperty("phoneRaw");
    });

    it("never rewrites the stored demographics either", async () => {
      // Same reasoning as the name: a re-scan must not let anyone who knows a phone
      // number change what a real member said about themselves.
      const create = vi.fn().mockRejectedValue(uniqueViolation());
      const update = vi.fn().mockResolvedValue({});

      await signUpMember(
        db({ create, update }),
        AUREA,
        { ...INPUT, birthYear: 1990, sex: "hombre" },
        "qr_signup",
        NOW
      );

      expect(update.mock.calls[0][0].data).not.toHaveProperty("birthDate");
      expect(update.mock.calls[0][0].data).not.toHaveProperty("birthYear");
      expect(update.mock.calls[0][0].data).not.toHaveProperty("sex");
    });

    it("stores the demographics a member did give", async () => {
      const create = vi.fn().mockResolvedValue({});
      const birthDate = new Date("1994-05-18T00:00:00.000Z");

      await signUpMember(
        db({ create }),
        AUREA,
        { ...INPUT, birthDate, birthYear: 1994, sex: "mujer" },
        "qr_signup",
        NOW
      );

      expect(create.mock.calls[0][0].data).toMatchObject({
        birthDate,
        birthYear: 1994,
        sex: "mujer"
      });
    });
  });

  it("rethrows when the blocking row vanished, rather than retrying forever", async () => {
    // Lost a race with a concurrent erasure. A retry loop here would be an unbounded
    // spin under adversarial load on an unauthenticated endpoint.
    const violation = uniqueViolation();
    const create = vi.fn().mockRejectedValue(violation);
    const update = vi.fn().mockRejectedValue(new Error("record not found"));

    await expect(signUpMember(db({ create, update }), AUREA, INPUT, "qr_signup", NOW)).rejects.toBe(
      violation
    );
    expect(create).toHaveBeenCalledOnce();
    expect(update).toHaveBeenCalledOnce();
  });

  it("refuses a test member created between the check and the insert, without counting it", async () => {
    const findFirst = vi.fn().mockResolvedValueOnce(null).mockResolvedValue({ id: "tester" });
    const create = vi.fn().mockRejectedValue(uniqueViolation());
    const update = vi.fn();

    await expect(
      signUpMember(db({ findFirst, create, update }), AUREA, INPUT, "qr_signup", NOW)
    ).rejects.toMatchObject({ statusCode: 409, code: "TEST_MEMBER_CONTACT" });
    expect(update).not.toHaveBeenCalled();
  });

  it("does not swallow other database failures", async () => {
    const outage = new Prisma.PrismaClientKnownRequestError("Cannot reach database", {
      code: "P1001",
      clientVersion: Prisma.prismaVersion.client
    });
    const create = vi.fn().mockRejectedValue(outage);
    const update = vi.fn();

    await expect(signUpMember(db({ create, update }), AUREA, INPUT, "qr_signup", NOW)).rejects.toBe(
      outage
    );
    expect(update).not.toHaveBeenCalled();
  });
});
