import { PrismaClient, type Member } from "@prisma/client";
import express, { type Express } from "express";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { cleanScopeClinics, seedScopeClinics, type ScopeClinics } from "./scope-fixtures";

import { closeServer, listenLoopback } from "../helpers/loopback";

/**
 * The fail-closed scope check (design guards 1 and 2), through the REAL app: buildApp() mounts
 * v1Router, so these cases prove the middleware is wired in routes/v1/index.ts and that every
 * staff router resolves a twin through the staff resolver, not only that the middleware works
 * when a test mounts it.
 */
const KEY = vi.hoisted(() => "sandbox-scope-test-staff-key-0123456789");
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
      WALLET_SYNC_MODE: "inline",
      // A storage that is never reached (the empty body is refused first), so the upload route
      // resolves the clinic instead of answering 503 before it.
      BUNNY_STORAGE_ZONE: "scope-test",
      BUNNY_STORAGE_ACCESS_KEY: "scope-test",
      BUNNY_PUBLIC_BASE_URL: "https://cdn.scope.test"
    }
  };
});

const { buildApp } = await import("../../src/app");
const { createSandboxScope } = await import("../../src/common/middleware/sandbox-scope");
const { errorHandler } = await import("../../src/common/middleware/error-handler");
const { createPointsRouter } = await import("../../src/routes/v1/points.route");
const { prismaScopeLookup } = await import("../../src/common/middleware/sandbox-scope");
const { deriveRedemptionCode } = await import("../../src/wallet/engine/redemption-code");

const db = new PrismaClient();
const PREFIX = "sbx-scope";
let c: ScopeClinics;
let realMember: Member;
let twinMember: Member;
let app: Express;

type Headers = Record<string, string>;

const request = async (
  target: Express,
  method: string,
  path: string,
  headers: Headers = {},
  body?: unknown
) => {
  const { server, origin } = await listenLoopback(target);

  try {
    const response = await fetch(`${origin}/api/v1${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await response.text();
    let parsed: Record<string, unknown> | null = null;

    try {
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : null;
    } catch {
      parsed = null;
    }

    return { status: response.status, body: parsed };
  } finally {
    await closeServer(server);
  }
};

const call = (method: string, path: string, headers: Headers = {}, body?: unknown) =>
  request(app, method, path, headers, body);

/** The role and person headers every clinic-side call carries (change requests read them). */
const STAFF: Headers = {
  "x-voone-staff-key": KEY,
  "x-actor-role": "owner",
  "x-voone-role": "OWNER"
};
const session = (clinicId: string, sandbox = false): Headers => ({
  ...STAFF,
  "x-voone-clinic-id": clinicId,
  ...(sandbox ? { "x-voone-sandbox": "1" } : {})
});

const SCOPE_REFUSAL = "CLINIC_SCOPE_MISMATCH";

beforeAll(async () => {
  await cleanScopeClinics(db, PREFIX);
  c = await seedScopeClinics(db, PREFIX);
  const member = (clinicId: string, name: string) =>
    db.member.create({
      data: { clinicId, name, consentMarketing: false, consentSource: "staff_entry" }
    });

  realMember = await member(c.real.id, "Real Persona");
  twinMember = await member(c.twin.id, "Prueba Persona");
  app = buildApp();
});

afterAll(async () => {
  await cleanScopeClinics(db, PREFIX);
  await db.$disconnect();
});

const memberOf = (clinicId: string): Member => (clinicId === c.twin.id ? twinMember : realMember);

/**
 * One read per staff router family. `ok` is the status the route gives once the scope lets the
 * request through, so "passes" is checked exactly, not only as "was not refused".
 */
const ROUTES: Array<{
  name: string;
  method: string;
  path: (key: string, clinicId: string) => string;
  ok: number;
}> = [
  {
    name: "members (code lookup)",
    method: "GET",
    path: (key, clinicId) =>
      `/clinics/${key}/members/lookup?code=${deriveRedemptionCode(memberOf(clinicId).id, SECRET)}`,
    ok: 200
  },
  { name: "directory", method: "GET", path: (key) => `/clinics/${key}/members`, ok: 200 },
  { name: "treatments", method: "GET", path: (key) => `/clinics/${key}/treatments`, ok: 200 },
  { name: "bonos", method: "GET", path: (key) => `/clinics/${key}/bonos`, ok: 200 },
  { name: "onboarding", method: "GET", path: (key) => `/clinics/${key}/catalog`, ok: 200 },
  {
    name: "change-requests",
    method: "GET",
    path: (key) => `/clinics/${key}/change-requests`,
    ok: 200
  },
  // An empty upload: refused as unreadable media AFTER the clinic is resolved.
  { name: "images", method: "POST", path: (key) => `/clinics/${key}/images?kind=logo`, ok: 415 },
  { name: "billing", method: "GET", path: (key) => `/clinics/${key}/billing`, ok: 200 }
];

describe.each(ROUTES)("scope on $name", ({ method, path, ok }) => {
  const passes = async (key: () => string, clinicId: () => string, headers: () => Headers) => {
    const res = await call(method, path(key(), clinicId()), headers());

    expect(res.status, JSON.stringify(res.body)).toBe(ok);
  };

  const refused = async (key: () => string, clinicId: () => string, headers: () => Headers) => {
    const res = await call(method, path(key(), clinicId()), headers());

    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body?.code).toBe(SCOPE_REFUSAL);
  };

  const hidden = async (key: () => string, clinicId: () => string, headers: () => Headers) => {
    const res = await call(method, path(key(), clinicId()), headers());

    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expect(res.body?.code).toBe("CLINIC_NOT_FOUND");
  };

  it("lets a staff request with no scope headers reach a REAL clinic (until the frontend ships)", () =>
    passes(
      () => c.real.slug,
      () => c.real.id,
      () => STAFF
    ));

  it("lets the real session reach its real clinic by slug and by id", async () => {
    await passes(
      () => c.real.slug,
      () => c.real.id,
      () => session(c.real.id)
    );
    await passes(
      () => c.real.id,
      () => c.real.id,
      () => session(c.real.id)
    );
  });

  it("lets the sandbox session reach its twin by slug and by id", async () => {
    await passes(
      () => c.twin.slug,
      () => c.twin.id,
      () => session(c.twin.id, true)
    );
    await passes(
      () => c.twin.id,
      () => c.twin.id,
      () => session(c.twin.id, true)
    );
  });

  it("refuses the twin's slug with the REAL clinic's id header", () =>
    refused(
      () => c.twin.slug,
      () => c.twin.id,
      () => session(c.real.id, true)
    ));

  it("refuses the twin without the sandbox header (with or without a clinic header)", async () => {
    await refused(
      () => c.twin.slug,
      () => c.twin.id,
      () => session(c.twin.id)
    );
    await refused(
      () => c.twin.slug,
      () => c.twin.id,
      () => STAFF
    );
  });

  it("refuses the twin with the sandbox header but no clinic header", () =>
    refused(
      () => c.twin.id,
      () => c.twin.id,
      () => ({ ...STAFF, "x-voone-sandbox": "1" })
    ));

  it("refuses the real slug with the sandbox header", async () => {
    await refused(
      () => c.real.slug,
      () => c.real.id,
      () => session(c.real.id, true)
    );
    await refused(
      () => c.real.slug,
      () => c.real.id,
      () => session(c.twin.id, true)
    );
  });

  it("refuses the real slug with another clinic's id header", () =>
    refused(
      () => c.real.slug,
      () => c.real.id,
      () => session(c.real2.id)
    ));

  it("hides the twin from a request without the staff key, even with a sandbox session", async () => {
    const noKey = { ...session(c.twin.id, true) };

    delete noKey["x-voone-staff-key"];

    await hidden(
      () => c.twin.slug,
      () => c.twin.id,
      () => noKey
    );
    await hidden(
      () => c.twin.id,
      () => c.twin.id,
      () => ({})
    );
  });
});

describe("a refused write leaves the real clinic untouched", () => {
  it("does not create a bono plan at the real clinic from a sandbox session", async () => {
    const before = await db.bonoPlan.count({ where: { clinicId: c.real.id } });
    const res = await call("POST", `/clinics/${c.real.slug}/bonos`, session(c.twin.id, true), {
      name: "Bono prueba",
      sessions: 5,
      priceEuro: 100
    });

    expect(res.status).toBe(403);
    expect(await db.bonoPlan.count({ where: { clinicId: c.real.id } })).toBe(before);
  });
});

describe("the redemption code only resolves in its own clinic", () => {
  const lookup = (key: string, member: Member, headers: Headers) =>
    call(
      "GET",
      `/clinics/${key}/members/lookup?code=${deriveRedemptionCode(member.id, SECRET)}`,
      headers
    );

  it("does not find a twin member from the real clinic's route", async () => {
    const res = await lookup(c.real.slug, twinMember, session(c.real.id));

    expect(res.status).toBe(404);
    expect(res.body?.code).toBe("MEMBER_NOT_FOUND");
  });

  it("does not find a real member from the twin's route", async () => {
    const res = await lookup(c.twin.slug, realMember, session(c.twin.id, true));

    expect(res.status).toBe(404);
    expect(res.body?.code).toBe("MEMBER_NOT_FOUND");
  });

  it("finds each member in its own clinic", async () => {
    expect((await lookup(c.real.slug, realMember, session(c.real.id))).body?.id).toBe(
      realMember.id
    );
    expect((await lookup(c.twin.slug, twinMember, session(c.twin.id, true))).body?.id).toBe(
      twinMember.id
    );
  });
});

describe("clinic-by-query staff routes", () => {
  it.each([
    ["dashboard overview", (id: string) => `/dashboard/overview?clinicId=${id}`],
    ["member list by id", (id: string) => `/members?clinicId=${id}`],
    ["scan treatments", (id: string) => `/points/treatments?clinicId=${id}`]
  ])("%s follows the same rules", async (_name, path) => {
    expect((await call("GET", path(c.real.id), STAFF)).status).toBe(200);
    expect((await call("GET", path(c.real.id), session(c.real.id))).status).toBe(200);
    expect((await call("GET", path(c.twin.id), session(c.twin.id, true))).status).toBe(200);

    for (const [id, headers] of [
      [c.twin.id, STAFF],
      [c.twin.id, session(c.twin.id)],
      [c.twin.id, session(c.real.id, true)],
      [c.real.id, session(c.real.id, true)],
      [c.real.id, session(c.twin.id, true)],
      [c.real.id, session(c.real2.id)]
    ] as const) {
      const res = await call("GET", path(id), headers);

      expect(res.status, `${path(id)} ${JSON.stringify(headers)}`).toBe(403);
      expect(res.body?.code).toBe(SCOPE_REFUSAL);
    }
  });

  it("refuses a member read by id across the boundary", async () => {
    expect((await call("GET", `/members/${realMember.id}`, session(c.real.id))).status).toBe(200);
    expect((await call("GET", `/members/${twinMember.id}`, session(c.twin.id, true))).status).toBe(
      200
    );
    expect((await call("GET", `/members/${twinMember.id}`, session(c.real.id))).status).toBe(403);
    expect((await call("GET", `/members/${twinMember.id}`, STAFF)).status).toBe(403);
    expect((await call("GET", `/members/${realMember.id}`, session(c.twin.id, true))).status).toBe(
      403
    );
  });
});

describe("templates (x-clinic-id / ?clinicId=)", () => {
  it("serves the twin's current template only to its sandbox session", async () => {
    const path = `/templates/current?clinicId=${c.twin.id}`;

    expect((await call("GET", path)).status).toBe(404);
    expect((await call("GET", path, STAFF)).status).toBe(403);
    expect((await call("GET", path, session(c.twin.id, true))).status).toBe(200);
    // The real clinic's public read is unchanged.
    expect((await call("GET", `/templates/current?clinicId=${c.real.id}`)).status).toBe(200);
  });

  it("refuses a template write to the real clinic from a sandbox session", async () => {
    const template = await db.clinicTemplate.findUniqueOrThrow({ where: { clinicId: c.real.id } });
    const res = await call(
      "PATCH",
      `/templates/${template.id}`,
      { ...session(c.twin.id, true), "x-clinic-id": c.real.id },
      { programName: "Hackeado" }
    );

    expect(res.status).toBe(403);
    expect(res.body?.code).toBe(SCOPE_REFUSAL);
    expect(
      (await db.clinicTemplate.findUniqueOrThrow({ where: { clinicId: c.real.id } })).programName
    ).toBe(template.programName);
  });

  it("refuses the twin's template write without the sandbox header", async () => {
    const template = await db.clinicTemplate.findUniqueOrThrow({ where: { clinicId: c.twin.id } });
    const res = await call(
      "PATCH",
      `/templates/${template.id}?clinicId=${c.twin.id}`,
      session(c.twin.id),
      { programName: "Hackeado" }
    );

    expect(res.status).toBe(403);
  });
});

describe("admin clinic by id", () => {
  const ADMIN: Headers = { "x-voone-staff-key": KEY, "x-actor-role": "voone_admin" };

  it("lets a Voone admin read a twin by id with no sandbox header", async () => {
    expect((await call("GET", `/admin/clinics/${c.twin.id}`, ADMIN)).status).toBe(200);
  });

  it("holds a clinic-side session to the rules", async () => {
    const clinicSide: Headers = { "x-voone-staff-key": KEY };

    expect((await call("GET", `/admin/clinics/${c.twin.id}`, clinicSide)).status).toBe(403);
    expect(
      (
        await call("GET", `/admin/clinics/${c.twin.id}`, {
          ...clinicSide,
          ...session(c.twin.id, true),
          "x-actor-role": "owner"
        })
      ).status
    ).toBe(200);
    expect((await call("GET", `/admin/clinics/${c.real.id}`, clinicSide)).status).toBe(200);
  });

  it("refuses a PATCH of the real clinic from a sandbox session and changes nothing", async () => {
    const res = await call("PATCH", `/admin/clinics/${c.real.id}`, session(c.twin.id, true), {
      name: "Hackeado"
    });

    expect(res.status).toBe(403);
    expect((await db.clinic.findUniqueOrThrow({ where: { id: c.real.id } })).name).toBe(
      c.real.name
    );
  });

  it("refuses a DELETE of the real clinic from a sandbox session, and the clinic survives", async () => {
    const res = await call("DELETE", `/admin/clinics/${c.real.id}`, session(c.twin.id, true));

    expect(res.status).toBe(403);
    expect(res.body?.code).toBe(SCOPE_REFUSAL);
    expect(await db.clinic.count({ where: { id: { in: [c.real.id, c.twin.id] } } })).toBe(2);
  });

  it("refuses every other admin by-id write to the real clinic from a sandbox session", async () => {
    const sb = session(c.twin.id, true);

    for (const [method, path, body] of [
      ["POST", `/admin/clinics/${c.real.id}/activate`, undefined],
      [
        "PUT",
        `/admin/clinics/${c.real.id}/onboarding/perk-values`,
        { diag: 1, mejora: 1, sorpresa: 1 }
      ],
      ["POST", `/admin/clinics/${c.real.id}/credentials/share`, undefined],
      // A Voone admin's role does not open a real clinic to a request carrying the sandbox header.
      ["DELETE", `/admin/clinics/${c.real.id}`, undefined]
    ] as const) {
      const res = await call(method, path, { ...sb, "x-actor-role": "voone_admin" }, body);

      expect(res.status, `${method} ${path} ${JSON.stringify(res.body)}`).toBe(403);
      expect(res.body?.code).toBe(SCOPE_REFUSAL);
    }

    expect(await db.clinic.count({ where: { id: c.real.id } })).toBe(1);
  });

  it("refuses the admin routes that name no clinic to a request carrying the sandbox header", async () => {
    const res = await call(
      "POST",
      "/admin/change-requests/00000000-0000-0000-0000-000000000000/messages",
      session(c.twin.id, true),
      { body: "Desde prueba." }
    );

    expect(res.status).toBe(403);
    expect(res.body?.code).toBe(SCOPE_REFUSAL);
  });

  it("refuses a real session reaching the twin through an admin by-id route", async () => {
    const res = await call(
      "PUT",
      `/admin/clinics/${c.twin.id}/onboarding/perk-values`,
      session(c.real.id),
      { diag: 1, mejora: 1, sorpresa: 1 }
    );

    expect(res.status).toBe(403);
    expect(res.body?.code).toBe(SCOPE_REFUSAL);
  });

  describe("a clinic named anywhere in an admin path or in ?clinicId=", () => {
    const refusedScope = async (method: string, path: string, headers: Headers) => {
      const res = await call(method, path, headers);

      expect(res.status, `${method} ${path} ${JSON.stringify(res.body)}`).toBe(403);
      expect(res.body?.code).toBe(SCOPE_REFUSAL);
    };

    it("refuses the real session reaching the twin under another admin prefix", async () => {
      await refusedScope("GET", `/admin/notifications/clinics/${c.twin.id}`, session(c.real.id));
      await refusedScope("GET", `/Admin/Notifications/Clinics/${c.twin.id}`, session(c.real.id));
      await refusedScope("GET", `/admin/notifications/clinics/${c.twin.id}`, STAFF);
      await refusedScope("GET", `/admin/change-requests?clinicId=${c.twin.id}`, session(c.real.id));
      await refusedScope(
        "GET",
        `/admin/change-requests?clinicId=${c.real.id}&clinicId=${c.twin.id}`,
        session(c.real.id)
      );
    });

    it("refuses the sandbox session on those routes, its own twin included", async () => {
      const sb = session(c.twin.id, true);

      await refusedScope("GET", `/admin/notifications/clinics/${c.real.id}`, sb);
      await refusedScope("GET", `/admin/notifications/clinics/${c.twin.id}`, sb);
      await refusedScope("GET", `/admin/change-requests?clinicId=${c.real.id}`, sb);
    });

    it("keeps a real session on its own clinic and the admin portal everywhere", async () => {
      expect(
        (await call("GET", `/admin/notifications/clinics/${c.real.id}`, session(c.real.id))).status
      ).toBe(200);
      expect((await call("GET", `/admin/notifications/clinics/${c.twin.id}`, ADMIN)).status).toBe(
        200
      );
      expect(
        (await call("GET", `/admin/change-requests?clinicId=${c.twin.id}`, ADMIN)).status
      ).toBe(200);
    });
  });

  it("holds the same rules on a path spelled in another case (Express matches it anyway)", async () => {
    const body = { diag: 1, mejora: 1, sorpresa: 1 };
    const before = await db.clinic.findUniqueOrThrow({ where: { id: c.twin.id } });

    for (const path of [
      `/Admin/Clinics/${c.twin.id}/onboarding/perk-values`,
      `/ADMIN/CLINICS/${c.twin.id}/onboarding/perk-values`,
      `/admin/Clinics/${c.twin.id}/onboarding/perk-values`
    ]) {
      const res = await call("PUT", path, session(c.real.id), body);

      expect(res.status, `${path} ${JSON.stringify(res.body)}`).toBe(403);
      expect(res.body?.code).toBe(SCOPE_REFUSAL);
    }

    expect(await db.clinic.findUniqueOrThrow({ where: { id: c.twin.id } })).toEqual(before);
  });

  it("leaves a malformed clinic id to the route, which answers it as it always did", async () => {
    const path = "/admin/clinics/%E0%A4%A/onboarding/perk-values";
    // The admin portal skips the check entirely, so its answer is the route's own.
    const own = await call("GET", path, ADMIN);
    const checked = await call("GET", path, STAFF);

    expect(checked.status).toBe(own.status);
    expect(checked.body).toEqual(own.body);
    // A sandbox request has no business with a clinic it cannot even name.
    expect((await call("GET", path, session(c.twin.id, true))).status).toBe(403);
  });

  it("keeps the twin's own session on its own by-id routes, and the admin portal everywhere", async () => {
    expect(
      (
        await call(
          "GET",
          `/admin/clinics/${c.twin.id}/onboarding/perk-values`,
          session(c.twin.id, true)
        )
      ).status
    ).toBe(200);
    expect(
      (await call("GET", `/admin/clinics/${c.real.id}/onboarding/perk-values`, ADMIN)).status
    ).toBe(200);
    expect(
      (await call("GET", `/admin/clinics/${c.twin.id}/onboarding/perk-values`, ADMIN)).status
    ).toBe(200);
  });

  it("keeps the real clinic's own PATCH working with no scope headers", async () => {
    const res = await call("PATCH", `/admin/clinics/${c.real.id}`, STAFF, { name: c.real.name });

    expect(res.status).toBe(200);
  });
});

describe("points routes compare the caller's clinic with the member's", () => {
  const calls: string[] = [];
  const outcome = { applied: true, balance: { spendable: 10, lifetime: 10 }, tier: null };
  const fake = {
    credit: async () => (calls.push("credit"), outcome),
    redeem: async () => (calls.push("redeem"), outcome),
    clawBack: async () => (calls.push("clawBack"), outcome)
  };
  let pointsApp: Express;

  beforeAll(() => {
    pointsApp = express();
    pointsApp.use(express.json());
    pointsApp.use(
      "/api/v1",
      createPointsRouter({
        points: fake as never,
        clinicOfMember: prismaScopeLookup(db).clinicOfMember,
        staffKey: KEY,
        failClosed: false
      })
    );
    pointsApp.use(errorHandler);
  });

  const move = (action: string, member: Member, headers: Headers) =>
    request(pointsApp, "POST", `/members/${member.id}/points/${action}`, headers, {
      points: 10,
      idempotencyKey: `scope-${action}-${member.id}-${Math.random()}`,
      ...(action === "claw-back" ? { reason: "Error" } : { reason: "Prueba" })
    });

  it.each(["credit", "redeem", "claw-back"])(
    "%s refuses a member of another clinic",
    async (action) => {
      calls.length = 0;

      for (const [member, headers] of [
        [realMember, session(c.twin.id, true)],
        [realMember, session(c.real.id, true)],
        [realMember, session(c.real2.id)],
        [twinMember, session(c.real.id)],
        [twinMember, session(c.twin.id)],
        [twinMember, STAFF]
      ] as const) {
        const res = await move(action, member, headers);

        expect(res.status, `${member.name} ${JSON.stringify(headers)}`).toBe(403);
        expect(res.body?.code).toBe(SCOPE_REFUSAL);
      }

      expect(calls).toEqual([]);
    }
  );

  it.each(["credit", "redeem", "claw-back"])(
    "%s accepts a member of the caller's clinic",
    async (action) => {
      for (const [member, headers] of [
        [realMember, STAFF],
        [realMember, session(c.real.id)],
        [twinMember, session(c.twin.id, true)]
      ] as const) {
        const res = await move(action, member, headers);

        expect(
          res.status,
          `${member.name} ${JSON.stringify(headers)} ${JSON.stringify(res.body)}`
        ).toBe(200);
      }
    }
  );
});

describe("what counts as a staff request", () => {
  const scoped = (options: { staffKey?: string; failClosed: boolean }) => {
    const target = express();

    target.use("/api/v1/clinics/:slug", createSandboxScope({ db, ...options }));
    target.get("/api/v1/clinics/:slug/thing", (_req, res) => {
      res.json({ ok: true });
    });
    target.use(errorHandler);

    return (key: string, headers: Headers = {}) =>
      request(target, "GET", `/clinics/${key}/thing`, headers);
  };

  it("with a key configured, only the key makes a request staff", async () => {
    const hit = scoped({ staffKey: KEY, failClosed: false });

    expect(
      (await hit(c.twin.slug, { "x-voone-clinic-id": c.twin.id, "x-voone-sandbox": "1" })).status
    ).toBe(404);
    expect((await hit(c.twin.slug, session(c.twin.id, true))).status).toBe(200);
    expect((await hit(c.real.slug)).status).toBe(200);
  });

  it("with no key outside production, the scope headers mark a staff request", async () => {
    const hit = scoped({ staffKey: undefined, failClosed: false });

    expect(
      (await hit(c.twin.slug, { "x-voone-clinic-id": c.twin.id, "x-voone-sandbox": "1" })).status
    ).toBe(200);
    expect((await hit(c.twin.slug)).status).toBe(404);
    expect((await hit(c.twin.slug, { "x-voone-clinic-id": c.twin.id })).status).toBe(403);
    expect((await hit(c.twin.slug, { "x-voone-sandbox": "1" })).status).toBe(403);
    expect((await hit(c.real.slug)).status).toBe(200);
    expect((await hit(c.real.slug, { "x-voone-clinic-id": c.real.id })).status).toBe(200);
    expect(
      (await hit(c.real.slug, { "x-voone-clinic-id": c.real.id, "x-voone-sandbox": "1" })).status
    ).toBe(403);
  });

  it("with no key in production, nobody is staff: every twin is hidden, real clinics work", async () => {
    const hit = scoped({ staffKey: undefined, failClosed: true });

    expect(
      (await hit(c.twin.slug, { "x-voone-clinic-id": c.twin.id, "x-voone-sandbox": "1" })).status
    ).toBe(404);
    expect((await hit(c.real.slug)).status).toBe(200);
    expect((await hit(c.real.slug, { "x-voone-clinic-id": c.real.id })).status).toBe(200);
  });

  it("leaves unknown, malformed and inactive real clinics to the route", async () => {
    const hit = scoped({ staffKey: KEY, failClosed: false });

    expect((await hit(`${PREFIX}-unknown`, STAFF)).status).toBe(200);
    expect((await hit("NOT%20A%20SLUG", STAFF)).status).toBe(200);
    expect((await hit(c.draft.slug, STAFF)).status).toBe(200);
  });

  it("hides a twin with the exact 404 an unknown clinic gets from the public page", async () => {
    const unknown = await call("GET", `/clinics/${PREFIX}-unknown`);
    const twin = await scoped({ staffKey: KEY, failClosed: false })(c.twin.slug);

    expect(twin.status).toBe(unknown.status);
    expect(twin.body).toEqual({
      ...unknown.body,
      message: String(unknown.body?.message).replace(`${PREFIX}-unknown`, c.twin.slug)
    });
  });
});
