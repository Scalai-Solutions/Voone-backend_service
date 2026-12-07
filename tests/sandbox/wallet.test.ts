import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

import { PrismaClient, WalletProviderType, type Member } from "@prisma/client";
import type { Express } from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { cleanScopeClinics, seedScopeClinics, type ScopeClinics } from "./scope-fixtures";

/**
 * Task 7: wallet passes for a sandbox twin's members.
 *
 * Everything goes through the REAL app (buildApp) with fake providers underneath, so the cases
 * prove the wiring in routes/v1/members.route.ts and not only that a helper works. The fakes sit on
 * the real PrismaWalletSyncRepository, so WalletClass and WalletObject rows are written exactly as
 * production writes them, and every call a provider receives is recorded.
 *
 * Google is the point of the file: in `demo` publishing status only allow-listed Google accounts can
 * add a pass, so a sandbox member gets no Google object and the response says `googlePreview`; in
 * `live` the object is issued, into a class made from the TWIN's own template id.
 */
const KEY = vi.hoisted(() => "sandbox-wallet-test-staff-key-0123456789");
const SECRET = vi.hoisted(
  () => process.env.CARD_REDEMPTION_SECRET ?? "test-only-redemption-secret-0123456789"
);

/** One entry per provider call that reaches a (fake) wallet. */
interface Call {
  provider: "APPLE" | "GOOGLE";
  op: "provision" | "issue";
  templateId?: string;
  clinicName?: string;
  programName?: string;
  classId?: string;
  memberId?: string;
  serial?: string;
}

const calls = vi.hoisted(() => [] as Call[]);
/** Flipped by a test that needs a deployment with no Apple signing material. */
const registryMode = vi.hoisted(() => ({ googleOnly: false }));

vi.mock("../../src/config/env", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/config/env")>();

  return {
    ...original,
    config: {
      ...original.config,
      STAFF_API_KEY: KEY,
      EDGE_SHARED_SECRET: undefined,
      CARD_REDEMPTION_SECRET: SECRET,
      WALLET_SYNC_MODE: "inline",
      GOOGLE_WALLET_PUBLISHING_STATUS: "demo",
      // Configured on purpose: the pass-link email must be skipped by the sandbox rule alone.
      SENDGRID_API_KEY: "SG.wallet-test-never-sent",
      SENDGRID_FROM_EMAIL: "noreply@wallet.test"
    }
  };
});

// A template save also fires a card refresh in the background; its sync service is built outside
// the fake registry, so it is replaced here and never reaches a real provider.
vi.mock("../../src/modules/wallet-refresh/clinic-card-refresh", () => ({
  refreshClinicCards: vi.fn(async () => 0)
}));

vi.mock("../../src/wallet/wallet.composition", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/wallet/wallet.composition")>();
  const { BaseWalletProvider } = await import("../../src/wallet/engine/base-wallet-provider");
  const { WalletProviderRegistry } =
    await import("../../src/wallet/engine/wallet-provider.registry");
  const { PrismaWalletSyncRepository } =
    await import("../../src/wallet/prisma-wallet-sync.repository");
  const { WalletProviderType: Type } = await import("@prisma/client");

  type Template = import("../../src/wallet/engine/wallet-pass-provider.interface").ProgramTemplate;
  type Card = import("../../src/wallet/engine/loyalty-card").LoyaltyCard;
  type Ref = import("../../src/wallet/engine/wallet-pass-provider.interface").ProgramRef;
  type Install = import("../../src/wallet/engine/wallet-pass-provider.interface").InstallArtifact;

  class FakeApple extends BaseWalletProvider {
    readonly provider = Type.APPLE;

    isConfigured = () => true;

    protected async doProvision(template: Template): Promise<Ref> {
      calls.push({
        provider: "APPLE",
        op: "provision",
        templateId: template.templateId,
        clinicName: template.clinicName,
        programName: template.template.programName
      });

      // The shared Pass Type Identifier: one value for every clinic, twin or not.
      return { provider: this.provider, externalId: "pass.test.shared-pass-type" };
    }

    protected async doIssue(card: Card) {
      calls.push({
        provider: "APPLE",
        op: "issue",
        memberId: card.memberId,
        serial: card.serialNumber,
        programName: card.template.programName
      });

      return {
        ref: { provider: this.provider, externalId: card.serialNumber, memberId: card.memberId },
        install: this.file()
      };
    }

    protected async doSync(): Promise<void> {}
    protected async doRevoke(): Promise<void> {}
    protected async doInstallArtifact(): Promise<Install> {
      return this.file();
    }

    private file(): Install {
      return {
        kind: "file",
        buffer: Buffer.from("signed"),
        fileName: "card.pkpass",
        contentType: "application/vnd.apple.pkpass"
      };
    }
  }

  class FakeGoogle extends BaseWalletProvider {
    readonly provider = Type.GOOGLE;

    isConfigured = () => true;

    // The real adapter's class id carries the template id: that is what makes a twin's class its own.
    protected async doProvision(template: Template): Promise<Ref> {
      const classId = `issuer.${template.clinicName}-club-${template.templateId}`;

      calls.push({
        provider: "GOOGLE",
        op: "provision",
        templateId: template.templateId,
        clinicName: template.clinicName,
        programName: template.template.programName,
        classId
      });

      return { provider: this.provider, externalId: classId };
    }

    protected async doIssue(card: Card, program: Ref) {
      const objectId = `issuer.member_${card.memberId}`;

      calls.push({
        provider: "GOOGLE",
        op: "issue",
        memberId: card.memberId,
        classId: program.externalId,
        serial: objectId,
        programName: card.template.programName
      });

      return {
        ref: { provider: this.provider, externalId: objectId, memberId: card.memberId },
        install: { kind: "link" as const, url: `https://pay.google.test/save/${objectId}` }
      };
    }

    protected async doSync(): Promise<void> {}
    protected async doRevoke(): Promise<void> {}
    protected async doInstallArtifact(): Promise<Install> {
      return { kind: "link", url: "https://pay.google.test/save/again" };
    }
  }

  return {
    ...actual,
    buildWalletRegistry: (prisma: import("@prisma/client").PrismaClient) => {
      const registry = new WalletProviderRegistry();
      const repo = new PrismaWalletSyncRepository(prisma);

      if (!registryMode.googleOnly) registry.register(new FakeApple(repo));
      registry.register(new FakeGoogle(repo));

      return registry;
    }
  };
});

const { buildApp } = await import("../../src/app");
const { config } = await import("../../src/config/env");
const { PrismaLoyaltyCardAssembler } =
  await import("../../src/wallet/prisma-loyalty-card.assembler");
const { deriveRedemptionCode } = await import("../../src/wallet/engine/redemption-code");

const db = new PrismaClient();
const PREFIX = "sbx-wallet";
let c: ScopeClinics;
let app: Express;
let counter = 0;

type Headers = Record<string, string>;
type Json = Record<string, unknown>;

const urlOf = (server: Server): string =>
  `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

/** One request to the real app, on a server that lives for that request. */
const call = async (method: string, path: string, headers: Headers = {}, body?: unknown) => {
  const server = app.listen(0);

  try {
    const response = await fetch(`${urlOf(server)}/api/v1${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const type = response.headers.get("content-type") ?? "";

    return {
      status: response.status,
      type,
      body: type.includes("json") ? ((await response.json()) as Json) : null
    };
  } finally {
    server.close();
  }
};

const STAFF: Headers = {
  "x-voone-staff-key": KEY,
  "x-actor-role": "owner",
  "x-actor": "owner@wallet.test",
  "x-voone-role": "OWNER"
};
const session = (clinicId: string, sandbox = false): Headers => ({
  ...STAFF,
  "x-voone-clinic-id": clinicId,
  ...(sandbox ? { "x-voone-sandbox": "1" } : {})
});

const codeOf = (member: { id: string }) => deriveRedemptionCode(member.id, SECRET);

const clean = async () => {
  const clinics = await db.clinic.findMany({
    where: { slug: { startsWith: `${PREFIX}-` } },
    select: { id: true }
  });
  const ids = clinics.map((clinic) => clinic.id);

  if (ids.length > 0) {
    const where = { clinicId: { in: ids } };
    const members = await db.member.findMany({ where, select: { id: true } });
    const memberIds = members.map((member) => member.id);
    const serials = (
      await db.walletObject.findMany({
        where: { memberId: { in: memberIds } },
        select: { externalObjectId: true }
      })
    ).map((object) => object.externalObjectId);

    await db.passDeviceRegistration.deleteMany({ where: { serialNumber: { in: serials } } });
    await db.applePassCredential.deleteMany({ where: { serialNumber: { in: serials } } });
    await db.walletObject.deleteMany({ where: { memberId: { in: memberIds } } });
    await db.walletClass.deleteMany({ where: { clinicTemplate: { clinicId: { in: ids } } } });
    await db.notificationDelivery.deleteMany({ where: { memberId: { in: memberIds } } });
    await db.notificationAuditLog.deleteMany({ where });
    await db.notification.deleteMany({ where });
  }

  await cleanScopeClinics(db, PREFIX);
};

let realTemplateId: string;
let twinTemplateId: string;

beforeAll(async () => {
  await clean();
  c = await seedScopeClinics(db, PREFIX);
  // The twin's template as Task 3 creates it: its own row, the programme name prefixed.
  const twinTemplate = await db.clinicTemplate.update({
    where: { clinicId: c.twin.id },
    data: { programName: "PRUEBA · Club twin" }
  });
  const realTemplate = await db.clinicTemplate.findUniqueOrThrow({
    where: { clinicId: c.real.id }
  });

  twinTemplateId = twinTemplate.id;
  realTemplateId = realTemplate.id;
  app = buildApp();
});

afterAll(async () => {
  await clean();
  await db.$disconnect();
});

beforeEach(() => {
  calls.length = 0;
  (config as { GOOGLE_WALLET_PUBLISHING_STATUS: string }).GOOGLE_WALLET_PUBLISHING_STATUS = "demo";
});

const setStatus = (status: "demo" | "live") => {
  (config as { GOOGLE_WALLET_PUBLISHING_STATUS: string }).GOOGLE_WALLET_PUBLISHING_STATUS = status;
};

/** A member made through the staff route, as reception (or the tester) makes one. */
const createMember = async (clinic: "twin" | "real", label: string) => {
  const target = clinic === "twin" ? c.twin : c.real;
  const response = await call(
    "POST",
    `/clinics/${target.slug}/members/pass`,
    session(target.id, clinic === "twin"),
    {
      name: `Wallet ${label} ${++counter}`,
      email: `wallet.${label}.${counter}@wallet.test`,
      consentMarketing: false
    }
  );

  expect(response.status).toBe(201);

  const member = (response.body?.member ?? {}) as { id: string };

  return { response, memberId: member.id, wallet: response.body?.wallet as Json };
};

const staffPath = (clinic: "twin" | "real", tail: string) =>
  `/clinics/${(clinic === "twin" ? c.twin : c.real).slug}${tail}`;
const staffSession = (clinic: "twin" | "real") =>
  clinic === "twin" ? session(c.twin.id, true) : session(c.real.id);

describe("Apple for a sandbox member", () => {
  it("is issued as for any member: the twin's own serial, the PRUEBA programme name", async () => {
    const { memberId, wallet } = await createMember("twin", "apple");
    const apple = calls.filter((entry) => entry.provider === "APPLE");

    expect((wallet.passes as Json).apple).toMatchObject({ available: true });
    expect(apple.find((entry) => entry.op === "issue")).toMatchObject({
      serial: `voone-member-${memberId}`,
      programName: "PRUEBA · Club twin"
    });
    // The class is provisioned from the TWIN's template, and the programme says PRUEBA there too.
    expect(apple.find((entry) => entry.op === "provision")).toMatchObject({
      templateId: twinTemplateId,
      programName: "PRUEBA · Club twin"
    });
    expect(
      await db.walletObject.findUnique({
        where: { memberId_provider: { memberId, provider: WalletProviderType.APPLE } }
      })
    ).toMatchObject({ externalObjectId: `voone-member-${memberId}` });
  });

  it("is assembled from the twin's own template, never the real clinic's", async () => {
    const { memberId } = await createMember("twin", "assembled");
    const assembler = new PrismaLoyaltyCardAssembler(db, SECRET, undefined, config.FRONTEND_URL);
    const card = await assembler.assemble(memberId);

    expect(card.template.programName).toBe("PRUEBA · Club twin");
    expect(card.template.programName).not.toBe("Club real");
    expect(card.serialNumber).toBe(`voone-member-${memberId}`);
  });
});

describe("Google for a sandbox member in demo publishing status", () => {
  it("issues no Google object and flags a preview on every issue-pass response", async () => {
    const created = await createMember("twin", "demo");

    // Staff creation with a pass: the flag sits beside `passes`, inside `wallet`.
    expect(created.wallet.googlePreview).toBe(true);
    expect(created.wallet.passes).toMatchObject({
      google: { available: false, url: null },
      apple: { available: true }
    });

    const again = await call(
      "POST",
      staffPath("twin", `/members/${created.memberId}/pass`),
      staffSession("twin")
    );

    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ googlePreview: true });
    expect(again.body?.passes).toMatchObject({ google: { available: false } });

    const email = await call(
      "POST",
      staffPath("twin", `/members/${created.memberId}/pass/email`),
      staffSession("twin")
    );

    expect(email.status).toBe(200);
    expect(email.body).toMatchObject({ emailSent: false, googlePreview: true });

    // The wallet add page's data, reached by the pass code alone.
    const page = await call("GET", `/wallet/passes/${codeOf({ id: created.memberId })}`);

    expect(page.status).toBe(200);
    expect((page.body?.wallet as Json).googlePreview).toBe(true);
    expect(page.body?.wallet).toMatchObject({ passes: { google: { available: false } } });

    expect(calls.filter((entry) => entry.provider === "GOOGLE")).toEqual([]);
    expect(
      await db.walletObject.count({
        where: { memberId: created.memberId, provider: WalletProviderType.GOOGLE }
      })
    ).toBe(0);
    expect(
      await db.walletClass.count({
        where: { clinicTemplateId: twinTemplateId, provider: WalletProviderType.GOOGLE }
      })
    ).toBe(0);
  });
});

describe("Google for a sandbox member in live publishing status", () => {
  it("issues the object into a class created from the twin's own template id", async () => {
    setStatus("live");

    const created = await createMember("twin", "live");
    const google = calls.filter((entry) => entry.provider === "GOOGLE");

    expect(created.wallet).not.toHaveProperty("googlePreview");
    expect(created.wallet.passes).toMatchObject({ google: { available: true } });
    expect(google.find((entry) => entry.op === "provision")).toMatchObject({
      templateId: twinTemplateId,
      programName: "PRUEBA · Club twin"
    });

    const klass = await db.walletClass.findFirstOrThrow({
      where: { clinicTemplateId: twinTemplateId, provider: WalletProviderType.GOOGLE }
    });

    expect(klass.externalClassId).toContain(twinTemplateId);
    expect(klass.externalClassId).not.toContain(realTemplateId);
    expect(google.find((entry) => entry.op === "issue")).toMatchObject({
      classId: klass.externalClassId,
      memberId: created.memberId
    });

    for (const path of ["/pass", "/pass/email"]) {
      const response = await call(
        "POST",
        staffPath("twin", `/members/${created.memberId}${path}`),
        staffSession("twin")
      );

      expect(response.status).toBe(200);
      expect(response.body).not.toHaveProperty("googlePreview");
    }
  });
});

describe("a real clinic is untouched", () => {
  it.each(["demo", "live"] as const)(
    "has no googlePreview key and gets Google in %s, with the same response keys",
    async (status) => {
      setStatus(status);

      const created = await createMember("real", `real-${status}`);

      expect(Object.keys(created.wallet).sort()).toEqual(["addToWalletUrl", "code", "passes"]);
      expect(created.wallet.passes).toMatchObject({ google: { available: true } });
      expect(calls.some((entry) => entry.provider === "GOOGLE" && entry.op === "issue")).toBe(true);

      const pass = await call(
        "POST",
        staffPath("real", `/members/${created.memberId}/pass`),
        staffSession("real")
      );

      expect(Object.keys(pass.body ?? {}).sort()).toEqual(["addToWalletUrl", "passes"]);

      const page = await call("GET", `/wallet/passes/${codeOf({ id: created.memberId })}`);

      expect(page.status).toBe(200);
      expect(Object.keys((page.body?.wallet ?? {}) as Json).sort()).toEqual([
        "addToWalletUrl",
        "code",
        "passes"
      ]);
    }
  );
});

describe("the wallet add pages for a sandbox member", () => {
  let twinMember: Member;
  let realMember: Member;

  beforeAll(async () => {
    twinMember = await db.member.create({
      data: {
        clinicId: c.twin.id,
        name: "Pagina Prueba",
        consentMarketing: false,
        consentSource: "test"
      }
    });
    realMember = await db.member.create({
      data: {
        clinicId: c.real.id,
        name: "Pagina Real",
        consentMarketing: false,
        consentSource: "test"
      }
    });
  });

  it("resolve by the pass code although the twin is inactive, each to its own pass", async () => {
    expect(c.twin.isActive).toBe(false);

    const twinPage = await call("GET", `/wallet/passes/${codeOf(twinMember)}`);
    const realPage = await call("GET", `/wallet/passes/${codeOf(realMember)}`);

    expect(twinPage.status).toBe(200);
    expect((twinPage.body?.member as Json).id).toBe(twinMember.id);
    expect((twinPage.body?.clinic as Json).name).toBe(c.twin.name);
    expect(realPage.status).toBe(200);
    expect((realPage.body?.member as Json).id).toBe(realMember.id);
    expect((realPage.body?.clinic as Json).name).toBe(c.real.name);
    expect((twinPage.body?.wallet as Json).code).toBe(codeOf(twinMember));

    const file = await call("GET", `/wallet/passes/${codeOf(twinMember)}/apple.pkpass`);

    expect(file.status).toBe(200);
    expect(file.type).toContain("pkpass");
    expect(
      await db.walletObject.findUnique({
        where: {
          memberId_provider: { memberId: twinMember.id, provider: WalletProviderType.APPLE }
        }
      })
    ).toMatchObject({ externalObjectId: `voone-member-${twinMember.id}` });
  });

  it("do not cross: a code resolves under its own clinic's staff route only", async () => {
    const twinLookup = (code: string) =>
      call("GET", staffPath("twin", `/members/lookup?code=${code}`), staffSession("twin"));
    const realLookup = (code: string) =>
      call("GET", staffPath("real", `/members/lookup?code=${code}`), staffSession("real"));

    expect((await twinLookup(codeOf(twinMember))).status).toBe(200);
    expect((await realLookup(codeOf(realMember))).status).toBe(200);
    expect((await realLookup(codeOf(twinMember))).status).toBe(404);
    expect((await twinLookup(codeOf(realMember))).status).toBe(404);

    // A code one character off resolves to nothing, on either page.
    const code = codeOf(twinMember);
    const wrong = `${code.slice(0, -1)}${code.endsWith("A") ? "B" : "A"}`;

    expect((await call("GET", `/wallet/passes/${wrong}`)).status).toBe(404);
  });
});

describe("no call ever references a real clinic's class or serial", () => {
  it("issues for a sandbox member in both statuses and touches only the twin's rows", async () => {
    // The real clinic has classes and a card of its own, made first.
    setStatus("live");

    const real = await createMember("real", "isolation-real");
    const realClasses = () =>
      db.walletClass.findMany({
        where: { clinicTemplateId: realTemplateId },
        orderBy: { provider: "asc" }
      });
    const realObjects = () =>
      db.walletObject.findMany({
        where: { memberId: real.memberId },
        orderBy: { provider: "asc" }
      });
    const classesBefore = await realClasses();
    const objectsBefore = await realObjects();

    expect(classesBefore.length).toBeGreaterThan(0);

    calls.length = 0;

    const twinMembers: string[] = [];

    for (const status of ["demo", "live"] as const) {
      setStatus(status);

      const created = await createMember("twin", `isolation-${status}`);

      twinMembers.push(created.memberId);

      for (const path of ["/pass", "/pass/email"]) {
        await call(
          "POST",
          staffPath("twin", `/members/${created.memberId}${path}`),
          staffSession("twin")
        );
      }

      await call("GET", `/wallet/passes/${codeOf({ id: created.memberId })}`);
      await call("GET", `/wallet/passes/${codeOf({ id: created.memberId })}/apple.pkpass`);
    }

    expect(calls.length).toBeGreaterThan(0);

    const realClassIds = classesBefore.map((row) => row.externalClassId);

    for (const entry of calls) {
      if (entry.op === "provision") {
        expect(entry.templateId).toBe(twinTemplateId);
        expect(entry.programName).toBe("PRUEBA · Club twin");
      } else {
        expect(twinMembers).toContain(entry.memberId);
        expect(entry.serial).toContain(entry.memberId as string);
        expect(entry.serial).not.toContain(real.memberId);
        expect(entry.programName).toBe("PRUEBA · Club twin");
      }

      if (entry.classId) {
        expect(entry.classId).toContain(twinTemplateId);
        expect(realClassIds).not.toContain(entry.classId);
      }

      expect(JSON.stringify(entry)).not.toContain(realTemplateId);
      expect(JSON.stringify(entry)).not.toContain(real.memberId);
    }

    expect(await realClasses()).toEqual(classesBefore);
    expect(await realObjects()).toEqual(objectsBefore);
  });
});

describe("a template save in a sandbox session (the other place a Google class is created)", () => {
  let preset: { id: string };
  let extraReal: { id: string; slug: string };
  let extraTwin: { id: string; slug: string };

  const body = (programName: string) => ({
    presetId: preset.id,
    programName,
    hexBackgroundColor: "#30221f"
  });
  const classesOf = (templateId: string) =>
    db.walletClass.findMany({ where: { clinicTemplateId: templateId } });
  const googleProvisions = () =>
    calls.filter((entry) => entry.provider === "GOOGLE" && entry.op === "provision");
  const appleProvisions = () =>
    calls.filter((entry) => entry.provider === "APPLE" && entry.op === "provision");

  beforeAll(async () => {
    preset = await db.templatePreset.findFirstOrThrow();
    // A second real clinic and a twin of it with NO template yet, so POST /templates has work to do.
    extraReal = await db.clinic.create({
      data: {
        slug: `${PREFIX}-real3`,
        name: "Centro real3",
        addressLine: "Calle Prueba 3",
        pincode: "08001"
      }
    });
    extraTwin = await db.clinic.create({
      data: {
        slug: `${PREFIX}-twin3`,
        name: "PRUEBA · Centro real3",
        addressLine: "Calle Prueba 3",
        pincode: "08001",
        isActive: false,
        isSandbox: true,
        sandboxOfId: extraReal.id
      }
    });
  });

  beforeEach(async () => {
    // No class yet, so a save has to create one if it is going to: provisioning is idempotent.
    await db.walletClass.deleteMany({
      where: {
        OR: [
          { clinicTemplateId: { in: [twinTemplateId, realTemplateId] } },
          { clinicTemplate: { clinicId: { in: [extraTwin.id, extraReal.id] } } }
        ]
      }
    });
    await db.clinicTemplate.deleteMany({ where: { clinicId: extraTwin.id } });
    await db.clinicTemplate.deleteMany({ where: { clinicId: extraReal.id } });
  });

  const patchTwin = () =>
    call(
      "PATCH",
      `/templates/${twinTemplateId}`,
      { ...session(c.twin.id, true), "x-clinic-id": c.twin.id },
      body("PRUEBA · Club twin")
    );
  const postTwin = () =>
    call(
      "POST",
      "/templates",
      { ...session(extraTwin.id, true), "x-clinic-id": extraTwin.id },
      {
        ...body("PRUEBA · Club nuevo"),
        treatments: [{ name: "Limpieza", priceEuro: 40, pointsAllotted: 40 }]
      }
    );
  const patchReal = () =>
    call(
      "PATCH",
      `/templates/${realTemplateId}`,
      { ...session(c.real.id), "x-clinic-id": c.real.id },
      body("Club real")
    );

  it("PATCH in demo creates no Google class and still records Apple's", async () => {
    setStatus("demo");

    const response = await patchTwin();

    expect(response.status).toBe(200);
    expect(googleProvisions()).toEqual([]);
    expect(appleProvisions()).toHaveLength(1);
    expect((await classesOf(twinTemplateId)).map((row) => row.provider)).toEqual([
      WalletProviderType.APPLE
    ]);
  });

  it("POST in demo creates no Google class and still records Apple's", async () => {
    setStatus("demo");

    const response = await postTwin();

    expect(response.status).toBe(201);

    const template = await db.clinicTemplate.findUniqueOrThrow({
      where: { clinicId: extraTwin.id }
    });

    expect(googleProvisions()).toEqual([]);
    expect(appleProvisions()).toMatchObject([{ templateId: template.id }]);
    expect((await classesOf(template.id)).map((row) => row.provider)).toEqual([
      WalletProviderType.APPLE
    ]);
    expect(template.status).toBe("ACTIVE");
  });

  it("PATCH and POST in live create the Google class from the twin's own template id", async () => {
    setStatus("live");

    expect((await patchTwin()).status).toBe(200);
    expect(googleProvisions()).toMatchObject([{ templateId: twinTemplateId }]);

    const klass = await db.walletClass.findFirstOrThrow({
      where: { clinicTemplateId: twinTemplateId, provider: WalletProviderType.GOOGLE }
    });

    expect(klass.externalClassId).toContain(twinTemplateId);
    expect(klass.externalClassId).not.toContain(realTemplateId);

    calls.length = 0;

    expect((await postTwin()).status).toBe(201);

    const template = await db.clinicTemplate.findUniqueOrThrow({
      where: { clinicId: extraTwin.id }
    });

    expect(googleProvisions()).toMatchObject([{ templateId: template.id }]);
    expect((await classesOf(template.id)).map((row) => row.provider).sort()).toEqual(
      [WalletProviderType.APPLE, WalletProviderType.GOOGLE].sort()
    );
  });

  it.each(["demo", "live"] as const)(
    "a real clinic's template save in %s provisions Google as before",
    async (status) => {
      setStatus(status);

      expect((await patchReal()).status).toBe(200);
      expect(googleProvisions()).toMatchObject([{ templateId: realTemplateId }]);
      expect(appleProvisions()).toMatchObject([{ templateId: realTemplateId }]);
      expect((await classesOf(realTemplateId)).map((row) => row.provider).sort()).toEqual(
        [WalletProviderType.APPLE, WalletProviderType.GOOGLE].sort()
      );
    }
  );

  it("a Google-only deployment in demo cannot issue a sandbox pass: the existing no-provider error", async () => {
    setStatus("demo");
    registryMode.googleOnly = true;

    try {
      const member = await db.member.create({
        data: {
          clinicId: c.twin.id,
          name: "Solo Google",
          consentMarketing: false,
          consentSource: "test"
        }
      });
      const response = await call(
        "POST",
        staffPath("twin", `/members/${member.id}/pass`),
        staffSession("twin")
      );

      expect(response.status).toBe(503);
      expect(response.body?.code).toBe("WALLET_NOT_CONFIGURED");
      expect(calls).toEqual([]);
    } finally {
      registryMode.googleOnly = false;
    }
  });
});
