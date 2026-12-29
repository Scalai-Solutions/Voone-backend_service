import { PrismaClient } from "@prisma/client";
import type { Express } from "express";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { closeServer, listenLoopback } from "../helpers/loopback";

/**
 * The member directory shows test members to the clinic, tagged, and keeps them apart from the
 * real ones: a kind filter on the list, split counts in headers that ignore every filter, and a
 * tier filter built from real members unless asked otherwise. Through the real app and database.
 */
const KEY = vi.hoisted(() => "test-members-directory-staff-key-0123456789");

vi.mock("../../src/config/env", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/config/env")>();

  return {
    ...original,
    config: { ...original.config, STAFF_API_KEY: KEY, EDGE_SHARED_SECRET: undefined }
  };
});

const { buildApp } = await import("../../src/app");
const { MemberDirectoryService } =
  await import("../../src/modules/members/member-directory.service");

const db = new PrismaClient();
const SLUG = "test-members-directory";

let app: Express;
let clinicId: string;
let seq = 0;

const wipe = async (): Promise<void> => {
  const clinic = await db.clinic.findUnique({ where: { slug: SLUG } });

  if (!clinic) return;

  await db.member.deleteMany({ where: { clinicId: clinic.id } });
};

const makeMember = (name: string, isTest: boolean, tier: string | null, erased = false) => {
  seq += 1;

  return db.member.create({
    data: {
      clinicId,
      name,
      phone: `+3469700${String(seq).padStart(4, "0")}`,
      consentMarketing: false,
      consentSource: "staff_entry",
      isTest,
      tier,
      // Created in order, so the list (newest first) reads the last one made first.
      createdAt: new Date(Date.UTC(2026, 9, seq)),
      ...(erased ? { erasedAt: new Date("2026-10-20T00:00:00Z") } : {})
    }
  });
};

const get = async (path: string) => {
  const { server, origin } = await listenLoopback(app);

  try {
    const response = await fetch(`${origin}/api/v1${path}`, {
      headers: { "x-voone-staff-key": KEY }
    });
    const body = (await response.json()) as unknown;

    return {
      status: response.status,
      body,
      total: response.headers.get("X-Total-Count"),
      real: response.headers.get("X-Real-Count"),
      test: response.headers.get("X-Test-Count")
    };
  } finally {
    await closeServer(server);
  }
};

type Row = { name: string; isTest: boolean };
const names = (body: unknown) => (body as Row[]).map((row) => row.name).sort();

beforeAll(async () => {
  await wipe();
  clinicId = (
    await db.clinic.upsert({
      where: { slug: SLUG },
      update: {},
      create: { slug: SLUG, name: SLUG, addressLine: "Calle Uno 1", pincode: "28001" }
    })
  ).id;

  await makeMember("Real Uno", false, "Oro");
  await makeMember("Real Dos", false, "Oro");
  await makeMember("Real Tres", false, null);
  await makeMember("Test Uno", true, "Oro");
  await makeMember("Test Dos", true, "Plata");
  await makeMember("Real Borrada", false, "Oro", true);
  await makeMember("Test Borrada", true, "Plata", true);

  app = buildApp();
});

afterAll(async () => {
  await wipe();
  await db.clinic.deleteMany({ where: { slug: SLUG } });
  await db.$disconnect();
});

describe("GET /clinics/:slug/members", () => {
  it("lists real and test members by default, each with isTest, never an erased one", async () => {
    const res = await get(`/clinics/${SLUG}/members`);

    expect(res.status).toBe(200);
    expect(names(res.body)).toEqual(["Real Dos", "Real Tres", "Real Uno", "Test Dos", "Test Uno"]);
    expect(
      (res.body as Row[])
        .filter((row) => row.isTest)
        .map((row) => row.name)
        .sort()
    ).toEqual(["Test Dos", "Test Uno"]);
    expect(res.total).toBe("5");
  });

  it("kind=real lists only the real members and kind=test only the test ones", async () => {
    const real = await get(`/clinics/${SLUG}/members?kind=real`);
    const test = await get(`/clinics/${SLUG}/members?kind=test`);

    expect(names(real.body)).toEqual(["Real Dos", "Real Tres", "Real Uno"]);
    expect(real.total).toBe("3");
    expect(names(test.body)).toEqual(["Test Dos", "Test Uno"]);
    expect(test.total).toBe("2");
  });

  it("X-Total-Count is the total of the query, so the last page is reachable", async () => {
    const first = await get(`/clinics/${SLUG}/members?kind=all&limit=2&offset=0`);
    const last = await get(`/clinics/${SLUG}/members?kind=all&limit=2&offset=4`);
    const testPage = await get(`/clinics/${SLUG}/members?kind=test&limit=1&offset=1`);

    expect((first.body as Row[]).length).toBe(2);
    expect(first.total).toBe("5");
    expect((last.body as Row[]).length).toBe(1);
    expect(last.total).toBe("5");
    expect((testPage.body as Row[]).length).toBe(1);
    expect(testPage.total).toBe("2");
  });

  it("X-Real-Count and X-Test-Count ignore the search, the tier and the kind", async () => {
    const plain = await get(`/clinics/${SLUG}/members`);
    const searched = await get(`/clinics/${SLUG}/members?q=Test&kind=real`);
    const tiered = await get(`/clinics/${SLUG}/members?tier=Plata&kind=test`);
    const onlyTest = await get(`/clinics/${SLUG}/members?kind=test`);

    for (const res of [plain, searched, tiered, onlyTest]) {
      expect(res.real).toBe("3");
      expect(res.test).toBe("2");
    }

    expect(searched.body).toEqual([]);
    expect(searched.total).toBe("0");
    expect(names(tiered.body)).toEqual(["Test Dos"]);
    expect(tiered.total).toBe("1");
  });

  it("a kind it does not know is the default, never an error", async () => {
    const res = await get(`/clinics/${SLUG}/members?kind=everything`);

    expect(res.status).toBe(200);
    expect(res.total).toBe("5");
  });

  it("the ?clinicId= variant filters and counts the same way", async () => {
    const res = await get(`/members?clinicId=${clinicId}&kind=test`);

    expect(res.status).toBe(200);
    expect(names(res.body)).toEqual(["Test Dos", "Test Uno"]);
    expect(res.total).toBe("2");
    expect(res.real).toBe("3");
    expect(res.test).toBe("2");
  });
});

describe("GET /clinics/:slug/members/tiers", () => {
  it("counts real members only by default", async () => {
    const res = await get(`/clinics/${SLUG}/members/tiers`);

    expect(res.body).toEqual([
      { tier: "Oro", count: 2 },
      { tier: "Nuevo", count: 1 }
    ]);
    expect(res.real).toBe("3");
    expect(res.test).toBe("2");
  });

  it("counts test members only with kind=test", async () => {
    const res = await get(`/clinics/${SLUG}/members/tiers?kind=test`);

    expect(res.body).toEqual([
      { tier: "Oro", count: 1 },
      { tier: "Plata", count: 1 }
    ]);
    expect(res.real).toBe("3");
    expect(res.test).toBe("2");
  });
});

describe("MemberDirectoryService", () => {
  const service = () => new MemberDirectoryService(db, () => new Set());

  it("tiers() counts real members only unless a kind is given, and skips the erased", async () => {
    expect(await service().tiers(clinicId)).toEqual([
      { tier: "Oro", count: 2 },
      { tier: "Nuevo", count: 1 }
    ]);
    expect(await service().tiers(clinicId, "test")).toEqual([
      { tier: "Oro", count: 1 },
      { tier: "Plata", count: 1 }
    ]);
    expect(await service().tiers(clinicId, "all")).toEqual([
      { tier: "Oro", count: 3 },
      { tier: "Nuevo", count: 1 },
      { tier: "Plata", count: 1 }
    ]);
  });

  it("kindCounts() counts the clinic's real and test members, not the erased", async () => {
    expect(await service().kindCounts(clinicId)).toEqual({ real: 3, test: 2 });
  });

  it("count() applies the kind with the search", async () => {
    expect(await service().count({ clinicId })).toBe(5);
    expect(await service().count({ clinicId, kind: "test" })).toBe(2);
    expect(await service().count({ clinicId, kind: "real", query: "Uno" })).toBe(1);
  });
});
