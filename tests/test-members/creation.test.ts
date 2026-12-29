import { PointsTransactionKind, PrismaClient, type Clinic } from "@prisma/client";
import type { Express } from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { closeServer, listenLoopback } from "../helpers/loopback";

/**
 * Creating test members, and the identity rules that keep them apart from real people, over HTTP
 * against the REAL app and database. Only the wallet providers are fakes (no signing, no Google).
 */
const KEY = vi.hoisted(() => "test-members-creation-staff-key-0123456789");
const SECRET = vi.hoisted(
  () => process.env.CARD_REDEMPTION_SECRET ?? "test-only-redemption-secret-0123456789"
);

vi.mock("../../src/config/env", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/config/env")>();

  return {
    ...original,
    config: {
      ...original.config,
      STAFF_API_KEY: KEY,
      EDGE_SHARED_SECRET: undefined,
      CARD_REDEMPTION_SECRET: SECRET,
      WALLET_SYNC_MODE: "inline"
    }
  };
});

vi.mock("../../src/wallet/wallet.composition", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/wallet/wallet.composition")>();
  const { BaseWalletProvider } = await import("../../src/wallet/engine/base-wallet-provider");
  const { WalletProviderRegistry } =
    await import("../../src/wallet/engine/wallet-provider.registry");
  const { PrismaWalletSyncRepository } =
    await import("../../src/wallet/prisma-wallet-sync.repository");
  const { WalletProviderType: Type } = await import("@prisma/client");

  type Card = import("../../src/wallet/engine/loyalty-card").LoyaltyCard;

  const file = () => ({
    kind: "file" as const,
    buffer: Buffer.from("signed"),
    fileName: "card.pkpass",
    contentType: "application/vnd.apple.pkpass"
  });

  class FakeApple extends BaseWalletProvider {
    readonly provider = Type.APPLE;

    isConfigured = () => true;

    protected async doProvision() {
      return { provider: this.provider, externalId: "pass.test.creation" };
    }

    protected async doIssue(card: Card) {
      return {
        ref: { provider: this.provider, externalId: card.serialNumber, memberId: card.memberId },
        install: file()
      };
    }

    protected async doSync(): Promise<void> {}
    protected async doRevoke(): Promise<void> {}
    protected async doInstallArtifact() {
      return file();
    }
  }

  return {
    ...actual,
    // Not null: with no queue the routes have no points service, so no referrals either.
    buildWalletSyncQueue: () => ({ enqueueMemberSync: async () => {}, close: async () => {} }),
    buildWalletRegistry: (prisma: PrismaClient) => {
      const registry = new WalletProviderRegistry();

      registry.register(new FakeApple(new PrismaWalletSyncRepository(prisma)));

      return registry;
    }
  };
});

import type { Answers, CatalogItem, Program } from "../../src/modules/onboarding/engine.types";
import catalogFixture from "../onboarding/reference/sapphira.catalogo.json";

const { buildApp } = await import("../../src/app");
const { PrismaCatalogRepository } = await import("../../src/modules/onboarding/catalog.repository");
const { OnboardingService } = await import("../../src/modules/onboarding/onboarding.service");
const { programView } = await import("../../src/modules/onboarding/runtime/program-view");
const { deriveRedemptionCode } = await import("../../src/wallet/engine/redemption-code");

const db = new PrismaClient();
const SLUG = "test-members-creation";
const ANSWERS: Answers = {
  ticket: null,
  freq: null,
  objective: "equilibrado",
  investment: "equilibrado",
  occupancy: "o2",
  members: "m3"
};

type Json = Record<string, unknown>;

let app: Express;
let clinic: Clinic;
let welcome: number;
let seq = 0;

const call = async (method: string, path: string, body?: unknown, staff = true) => {
  const { server, origin } = await listenLoopback(app);

  try {
    const response = await fetch(`${origin}/api/v1${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(staff
          ? {
              "x-voone-staff-key": KEY,
              "x-voone-clinic-id": clinic.id,
              "x-actor-role": "owner",
              "x-actor": "owner@creation.test",
              "x-voone-role": "OWNER"
            }
          : {})
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    });

    return { status: response.status, body: (await response.json()) as Json };
  } finally {
    await closeServer(server);
  }
};

const staffAdd = (body: Json) => call("POST", `/clinics/${SLUG}/members/pass`, body);

/** A complete QR sign-up, so a refusal is never about a missing field. */
const signUp = (body: Json) =>
  call(
    "POST",
    `/clinics/${SLUG}/members`,
    {
      name: "Clienta Nueva Real",
      phone: "655000999",
      birthDate: "1990-04-12",
      sex: "mujer",
      consentMarketing: false,
      acceptedPrivacy: true,
      ...body
    },
    false
  );

const row = (id: string) => db.member.findUniqueOrThrow({ where: { id } });
const memberCount = () => db.member.count({ where: { clinicId: clinic.id } });

/** A member written straight into the database, with counters a stray update would move. */
const seed = (isTest: boolean, extra: { email?: string; phone?: string; code?: string } = {}) => {
  seq += 1;
  const n = String(seq).padStart(3, "0");

  return db.member.create({
    data: {
      clinicId: clinic.id,
      name: `${isTest ? "Prueba" : "Clienta"} Original ${n}`,
      email: extra.email ?? `seed.${n}@creation.test`,
      phone: extra.phone ?? `+34644000${n}`,
      phoneRaw: "original raw",
      code: extra.code ?? `SX${221 + seq}`,
      pointsBalance: 40,
      lifetimePoints: 90,
      signupCount: 3,
      lastSignupAt: new Date("2026-01-02T03:04:05.000Z"),
      consentMarketing: false,
      consentSource: "qr_signup",
      isTest
    }
  });
};

const wipe = async () => {
  const where = { clinicId: clinic.id };
  const ofClinic = { member: where };
  const serials = (
    await db.walletObject.findMany({ where: ofClinic, select: { externalObjectId: true } })
  ).map((object) => object.externalObjectId);

  await db.applePassCredential.deleteMany({ where: { serialNumber: { in: serials } } });
  await db.walletObject.deleteMany({ where: ofClinic });
  await db.notificationDelivery.deleteMany({ where: ofClinic });
  await db.notification.deleteMany({ where });
  await db.memberReward.deleteMany({ where });
  await db.referral.deleteMany({ where });
  await db.pointsTransaction.deleteMany({ where });
  await db.member.deleteMany({ where });
};

const removeClinicRows = async () => {
  const where = { clinicId: clinic.id };

  await wipe();
  await db.onboardingProgram.deleteMany({ where });
  await db.catalogItem.deleteMany({ where });
  await db.walletClass.deleteMany({ where: { clinicTemplate: where } });
  await db.clinicTemplate.deleteMany({ where });
  await db.clinic.delete({ where: { id: clinic.id } });
};

beforeAll(async () => {
  const stale = await db.clinic.findUnique({ where: { slug: SLUG } });

  if (stale) {
    clinic = stale;
    await removeClinicRows();
  }

  clinic = await db.clinic.create({
    data: {
      slug: SLUG,
      name: "Centro altas",
      addressLine: "Calle Ocho 8",
      pincode: "28008",
      isActive: true
    }
  });

  const preset = await db.templatePreset.findFirstOrThrow();

  await db.clinicTemplate.create({
    data: {
      clinicId: clinic.id,
      presetId: preset.id,
      programName: "Club altas",
      hexBackgroundColor: "#30221f",
      pointsLabel: "Puntos",
      tierLabel: "Nivel",
      benefitsText: "Ventajas.",
      infoText: "Presenta tu pase."
    }
  });

  // Without a live programme every referral is refused as "no_program", whatever the code.
  const catalog = new PrismaCatalogRepository(db);

  await catalog.replaceForClinic(
    clinic.id,
    (catalogFixture as CatalogItem[]).map((i) => ({
      externalId: i.id,
      name: i.name,
      priceEuro: i.price,
      isProduct: i.product ?? false,
      costPctOverride: i.costPct ?? null,
      estimated: i.estimated ?? false
    }))
  );

  const onboarding = new OnboardingService(db, catalog);
  const draft = await onboarding.createDraft(clinic.id, ANSWERS);
  const live = await onboarding.publish(clinic.id, draft.id);

  welcome = programView(live.output as unknown as Program).welcome;
  app = buildApp();
});

beforeEach(async () => {
  await wipe();
  seq = 0;
});

afterAll(async () => {
  await removeClinicRows();
  await db.$disconnect();
});

const TESTER = {
  name: "Tester Uno Prueba",
  email: "tester.uno@creation.test",
  phone: "655000001",
  isTest: true
};

const createTester = async (extra: Json = {}) => {
  const res = await staffAdd({ ...TESTER, ...extra });

  expect(res.status).toBe(201);

  return { res, id: (res.body.member as { id: string }).id };
};

describe("staff add of a test member", () => {
  it("stores the flag, the tester's own consent, date of birth and sex", async () => {
    const { res, id } = await createTester({ birthDate: "1991-03-04", sex: "mujer" });

    expect(res.body.member).toMatchObject({ isTest: true });
    expect(res.body).not.toHaveProperty("referral");

    const stored = await row(id);

    expect(stored).toMatchObject({
      isTest: true,
      name: TESTER.name,
      email: TESTER.email,
      phone: "+34655000001",
      consentMarketing: true,
      consentSource: "staff_entry",
      birthDate: new Date("1991-03-04T00:00:00.000Z"),
      birthYear: 1991,
      sex: "mujer"
    });
    expect(stored.consentMarketingAt).not.toBeNull();
  });

  it("needs neither date of birth nor sex", async () => {
    const { id } = await createTester();

    expect(await row(id)).toMatchObject({ isTest: true, birthDate: null, sex: null });
  });

  it.each([
    ["a flag that is not a boolean", { isTest: "true" }],
    ["an impossible date of birth", { birthDate: "1991-02-31" }],
    ["an unknown sex", { sex: "x" }]
  ])("refuses %s and creates nobody", async (_label, extra) => {
    expect((await staffAdd({ ...TESTER, ...extra })).status).toBe(422);
    expect(await memberCount()).toBe(0);
  });

  it("updates the same test member when added again, and keeps the flag", async () => {
    const { id } = await createTester();
    const res = await staffAdd({ ...TESTER, name: "Tester Uno Cambiado" });

    expect(res.status).toBe(200);
    expect(res.body.member).toMatchObject({ id, isTest: true });
    expect(await row(id)).toMatchObject({
      name: "Tester Uno Cambiado",
      isTest: true,
      signupCount: 2
    });
    expect(await memberCount()).toBe(1);
  });
});

describe("staff add of a real member", () => {
  const REAL = { name: "Clienta Real Dos", email: "real.dos@creation.test", phone: "655000002" };

  it("is unchanged: no flag, no consent, and test-only fields are ignored", async () => {
    const referrer = await seed(false, { code: "REAKA" });
    const res = await staffAdd({
      ...REAL,
      birthDate: "1991-03-04",
      sex: "mujer",
      referralCode: referrer.code
    });

    expect(res.status).toBe(201);
    expect(Object.keys(res.body).sort()).toEqual(["member", "wallet"]);
    expect(res.body.member).toMatchObject({ isTest: false });
    expect(await row((res.body.member as { id: string }).id)).toMatchObject({
      isTest: false,
      consentMarketing: false,
      consentMarketingAt: null,
      consentSource: "staff_entry",
      birthDate: null,
      sex: null
    });
    expect(await db.referral.count({ where: { clinicId: clinic.id } })).toBe(0);
  });

  it("updates the same real member when added again", async () => {
    const existing = await seed(false, { email: REAL.email });
    const res = await staffAdd({ ...REAL, isTest: false });

    expect(res.status).toBe(200);
    expect(await row(existing.id)).toMatchObject({
      name: REAL.name,
      phone: "+34655000002",
      signupCount: 4,
      isTest: false
    });
  });
});

describe("a test member and a real person never overwrite each other", () => {
  const NEW = { name: "Otra Persona Nueva", email: "nueva@creation.test", phone: "655000003" };

  it.each([
    { matched: "real", isTest: false, by: "email" },
    { matched: "real", isTest: false, by: "phone" },
    { matched: "test", isTest: true, by: "email" },
    { matched: "test", isTest: true, by: "phone" }
  ])("answers 409 when the other kind matches a $matched member by $by", async (c) => {
    const existing = await seed(c.isTest, { email: "same@creation.test", phone: "+34655000004" });
    const before = await row(existing.id);
    const res = await staffAdd({
      ...NEW,
      ...(c.by === "email" ? { email: "same@creation.test" } : { phone: "655000004" }),
      // The real add says nothing about the flag, as reception's form does today.
      ...(c.isTest ? {} : { isTest: true })
    });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe("MEMBER_KIND_MISMATCH");
    expect(await row(existing.id)).toEqual(before);
    expect(await memberCount()).toBe(1);
  });

  it.each([true, false])(
    "answers 409 when only one of two matches is of the other kind (isTest %s)",
    async (isTest) => {
      const byPhone = await seed(isTest, { phone: "+34655000005" });
      const byEmail = await seed(!isTest, { email: "shared@creation.test" });
      const res = await staffAdd({
        name: NEW.name,
        email: "shared@creation.test",
        phone: "655000005",
        isTest
      });

      expect(res.status).toBe(409);
      expect(res.body.code).toBe("MEMBER_KIND_MISMATCH");
      expect(await row(byPhone.id)).toEqual(byPhone);
      expect(await row(byEmail.id)).toEqual(byEmail);
    }
  );
});

describe("a second tester with a tester's email", () => {
  const SECOND = { ...TESTER, name: "Tester Dos Prueba", phone: "655000012" };

  it("answers 409 MEMBER_EMAIL_IN_USE and changes nothing", async () => {
    const { id } = await createTester();
    const before = await row(id);
    const res = await staffAdd(SECOND);

    expect(res.status).toBe(409);
    expect(res.body.code).toBe("MEMBER_EMAIL_IN_USE");
    expect(res.body.message).toBe("Ese email ya lo usa otro miembro de prueba. Usa otro email.");
    expect(await row(id)).toEqual(before);
    expect(await memberCount()).toBe(1);
  });

  it("never records a referral for the refused tester", async () => {
    const { id } = await createTester();
    const referrer = await seed(true, { code: "REFKA" });
    const res = await staffAdd({ ...SECOND, referralCode: referrer.code });

    expect(res.status).toBe(409);
    expect(await db.referral.count({ where: { clinicId: clinic.id } })).toBe(0);
    expect(await row(id)).toMatchObject({ name: TESTER.name, phone: "+34655000001" });
  });

  it("is fine with another email, and with the same tester added again by phone", async () => {
    const { id } = await createTester();
    const other = await staffAdd({ ...SECOND, email: "tester.dos@creation.test" });
    const again = await staffAdd({ ...TESTER, name: "Tester Uno Cambiado" });

    expect(other.status).toBe(201);
    expect(again.status).toBe(200);
    expect((again.body.member as { id: string }).id).toBe(id);
    expect(await row(id)).toMatchObject({ name: "Tester Uno Cambiado", signupCount: 2 });
    expect(await memberCount()).toBe(2);
  });

  it("is fine for a tester added again with the same email and no phone", async () => {
    const { id } = await createTester();
    const res = await staffAdd({ ...TESTER, phone: undefined, name: "Tester Uno Cambiado" });

    expect(res.status).toBe(200);
    expect((res.body.member as { id: string }).id).toBe(id);
    expect(await row(id)).toMatchObject({ phone: "+34655000001", signupCount: 2 });
  });

  it("does not apply to a real member, whose email match is still an update", async () => {
    const real = await seed(false, { email: "real.shared@creation.test", phone: "+34655000013" });
    const res = await staffAdd({
      name: "Clienta Real Tres",
      email: "real.shared@creation.test",
      phone: "655000014"
    });

    expect(res.status).toBe(200);
    expect(await row(real.id)).toMatchObject({ name: "Clienta Real Tres", phone: "+34655000014" });
  });
});

describe("a staff add that matches several members of its own kind", () => {
  it.each([true, false])(
    "updates the holder of the phone, never the other (%s)",
    async (isTest) => {
      // The holder of the email is the older row: the one an unordered read tends to return.
      const byEmail = await seed(isTest, { email: "shared@creation.test" });
      const byPhone = await seed(isTest, { phone: "+34655000006" });
      const res = await staffAdd({
        name: "Nombre Nuevo Largo",
        email: "shared@creation.test",
        phone: "655000006",
        isTest
      });

      expect(res.status).toBe(200);
      expect((res.body.member as { id: string }).id).toBe(byPhone.id);
      expect(await row(byPhone.id)).toMatchObject({ name: "Nombre Nuevo Largo", signupCount: 4 });
      expect(await row(byEmail.id)).toEqual(byEmail);
    }
  );

  it.each([true, false])(
    "refuses, writing nothing, when an email is shared and no phone tells them apart (%s)",
    async (isTest) => {
      const one = await seed(isTest, { email: "shared@creation.test" });
      const two = await seed(isTest, { email: "shared@creation.test" });
      const res = await staffAdd({
        name: "Nombre Nuevo Largo",
        email: "shared@creation.test",
        isTest
      });

      expect(res.status).toBe(409);
      expect(res.body.code).toBe("MEMBER_MATCH_AMBIGUOUS");
      expect(await row(one.id)).toEqual(one);
      expect(await row(two.id)).toEqual(two);
      expect(await memberCount()).toBe(2);
    }
  );
});

describe("public sign-up", () => {
  it.each([true, false, null])("rejects a body carrying isTest: %s", async (isTest) => {
    const res = await signUp({ isTest });

    expect(res.status).toBe(400);
    expect(await memberCount()).toBe(0);
  });

  it.each([
    ["phone", { phone: "655000007" }],
    ["email", { email: "tester@creation.test" }]
  ])("answers 409 when the %s is a test member's, and leaves them alone", async (_by, contact) => {
    const tester = await seed(true, { phone: "+34655000007", email: "tester@creation.test" });
    const res = await signUp(contact);

    expect(res.status).toBe(409);
    expect(res.body.code).toBe("TEST_MEMBER_CONTACT");
    expect(await row(tester.id)).toEqual(tester);
    expect(await memberCount()).toBe(1);
  });

  it("only counts the re-scan of a real member, as before", async () => {
    const real = await seed(false, { phone: "+34655000008" });
    const res = await signUp({ phone: "655000008" });

    expect(res).toEqual({ status: 200, body: { status: "ok" } });

    const after = await row(real.id);

    expect(after.signupCount).toBe(4);
    expect(after).toEqual({
      ...real,
      signupCount: after.signupCount,
      lastSignupAt: after.lastSignupAt
    });
  });

  it("answers 409 for a real phone with a test member's email, and creates nobody", async () => {
    const tester = await seed(true, { email: "tester@creation.test", phone: "+34655000007" });
    const res = await signUp({ phone: "655000010", email: "tester@creation.test" });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe("TEST_MEMBER_CONTACT");
    expect(await row(tester.id)).toEqual(tester);
    expect(await memberCount()).toBe(1);
  });

  it("signs up a real person, who is not a test member", async () => {
    expect((await signUp({})).status).toBe(200);
    expect(await db.member.findFirst({ where: { clinicId: clinic.id } })).toMatchObject({
      isTest: false,
      consentSource: "qr_signup"
    });
  });
});

describe("PATCH of a member", () => {
  it.each([true, false])(
    "rejects isTest and changes nothing (member isTest %s)",
    async (isTest) => {
      const member = await seed(isTest);
      const res = await call("PATCH", `/clinics/${SLUG}/members/${member.id}`, {
        name: "Nombre Editado Largo",
        isTest: !isTest
      });

      expect(res.status).toBe(400);
      expect(await row(member.id)).toEqual(member);
    }
  );

  it.each([
    { kind: "real", isTest: false },
    { kind: "test", isTest: true }
  ])(
    "answers 409 when a $kind member's email is changed to one the other kind holds",
    async (c) => {
      const edited = await seed(c.isTest);
      const holder = await seed(!c.isTest, { email: "held@creation.test" });
      const res = await call("PATCH", `/clinics/${SLUG}/members/${edited.id}`, {
        email: "held@creation.test",
        name: "Nombre Editado Largo"
      });

      expect(res.status).toBe(409);
      expect(res.body.code).toBe("MEMBER_KIND_MISMATCH");
      expect(await row(edited.id)).toEqual(edited);
      expect(await row(holder.id)).toEqual(holder);
    }
  );

  it.each([true, false])(
    "still changes an email to one an erased member of the other kind held (isTest %s)",
    async (isTest) => {
      const edited = await seed(isTest);
      const gone = await seed(!isTest, { email: "gone@creation.test" });

      await db.member.update({ where: { id: gone.id }, data: { erasedAt: new Date() } });

      const res = await call("PATCH", `/clinics/${SLUG}/members/${edited.id}`, {
        email: "gone@creation.test"
      });

      expect(res.status).toBe(200);
      expect(await row(edited.id)).toMatchObject({ email: "gone@creation.test" });
    }
  );

  it.each([true, false])(
    "still changes an email to one of the same kind, or back to the member's own (isTest %s)",
    async (isTest) => {
      const edited = await seed(isTest, { email: "own@creation.test" });

      await seed(isTest, { email: "same.kind@creation.test" });

      const toSame = await call("PATCH", `/clinics/${SLUG}/members/${edited.id}`, {
        email: "same.kind@creation.test"
      });

      expect(toSame.status).toBe(200);
      expect(await row(edited.id)).toMatchObject({ email: "same.kind@creation.test" });

      const toOwn = await call("PATCH", `/clinics/${SLUG}/members/${edited.id}`, {
        email: "same.kind@creation.test",
        name: "Nombre Editado Largo"
      });

      expect(toOwn.status).toBe(200);
    }
  );

  it("still edits a test member's details", async () => {
    const member = await seed(true);
    const res = await call("PATCH", `/clinics/${SLUG}/members/${member.id}`, {
      name: "Nombre Editado Largo"
    });

    expect(res.status).toBe(200);
    expect(await row(member.id)).toMatchObject({ name: "Nombre Editado Largo", isTest: true });
  });
});

describe("the public pass payload", () => {
  it("does not say that the member is a test member", async () => {
    const { id } = await createTester();
    const res = await call(
      "GET",
      `/wallet/passes/${deriveRedemptionCode(id, SECRET)}`,
      undefined,
      false
    );

    expect(res.status).toBe(200);
    expect(res.body.member).toMatchObject({ id });
    expect(JSON.stringify(res.body)).not.toContain("isTest");
  });
});

describe("a test member added with a referral code", () => {
  const referralsOf = (id: string) => db.referral.findUnique({ where: { referredId: id } });
  const credits = (memberId: string) =>
    db.pointsTransaction.findMany({ where: { memberId, kind: PointsTransactionKind.REFERRAL } });

  it("records and pays the welcome credit when the code is a test member's", async () => {
    const referrer = await seed(true, { code: "TESTA" });
    const { res, id } = await createTester({ referralCode: "testa" });

    expect(res.body.referral).toEqual({ recorded: true });
    expect(await referralsOf(id)).toMatchObject({ referrerId: referrer.id });
    expect(welcome).toBeGreaterThan(0);
    expect((await credits(id)).map((credit) => credit.points)).toEqual([welcome]);
    expect((await row(id)).pointsBalance).toBe(welcome);
    // Registered before the response is built, so staff see the credit straight away.
    expect((res.body.member as { points: number }).points).toBeGreaterThan(0);
  });

  it.each([
    ["a real member's", "REAKA", "KIND_MISMATCH"],
    ["nobody's", "ZZZZZ", "no_referrer"]
  ])("creates the member without a referral when the code is %s", async (_who, code, reason) => {
    const real = await seed(false, { code: "REAKA" });
    const { res, id } = await createTester({ referralCode: code });

    expect(res.body.referral).toEqual({ recorded: false, reason });
    expect(await row(id)).toMatchObject({ isTest: true, pointsBalance: 0 });
    expect(await referralsOf(id)).toBeNull();
    expect(await credits(id)).toEqual([]);
    expect(await row(real.id)).toEqual(real);
  });

  it("records nothing for a test member who already existed", async () => {
    await seed(true, { code: "TESTA" });
    const { id } = await createTester();
    const res = await staffAdd({ ...TESTER, referralCode: "TESTA" });

    expect(res.status).toBe(200);
    expect(res.body.referral).toEqual({ recorded: false, reason: "existing_member" });
    expect(await referralsOf(id)).toBeNull();
  });
});
