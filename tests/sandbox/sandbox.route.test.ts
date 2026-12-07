import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

import { PrismaClient, WalletProviderType, WalletSyncStatus } from "@prisma/client";
import express from "express";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";

import { errorHandler } from "../../src/common/middleware/error-handler";
import { createSandboxScope } from "../../src/common/middleware/sandbox-scope";
import { findClinicForStaff } from "../../src/modules/clinics/clinic.service";
import { sandboxSettings, type SandboxSettings } from "../../src/modules/sandbox/sandbox.config";
import { SandboxService } from "../../src/modules/sandbox/sandbox.service";
import { createSandboxRouter } from "../../src/routes/v1/sandbox.route";
import type { CardRef } from "../../src/wallet/engine/wallet-pass-provider.interface";

/**
 * Task 6: the three staff routes behind the "Modo prueba" switch (status, enter, reset), mounted
 * on a real database, with the real scope middleware where the test is about it. Every real clinic
 * here has the slug prefix below; twins get random slugs, so cleanup finds them through the
 * clinic they point at.
 */
const db = new PrismaClient();
const PREFIX = "sbx-route";
const KEY = "route-test-staff-key";

const ON: SandboxSettings = sandboxSettings({ SANDBOX_ENABLED: true });
const OFF: SandboxSettings = sandboxSettings({ SANDBOX_ENABLED: false });

let server: Server | undefined;
let counter = 0;
let revoked: CardRef[] = [];

const revoke = async (ref: CardRef) => {
  revoked.push(ref);

  return true;
};

interface Real {
  id: string;
  slug: string;
}

const seedReal = async (label = "a"): Promise<Real> => {
  counter += 1;
  const preset = await db.templatePreset.upsert({
    where: { name: `${PREFIX}-preset` },
    update: {},
    create: { name: `${PREFIX}-preset`, hexBackgroundColor: "#112233" }
  });
  const real = await db.clinic.create({
    data: {
      slug: `${PREFIX}-${label}-${counter}`,
      name: `Centro ${label}`,
      addressLine: "Calle Real 7",
      pincode: "28001"
    }
  });

  await db.clinicTemplate.create({
    data: {
      clinicId: real.id,
      presetId: preset.id,
      programName: "Club Centro",
      hexBackgroundColor: "#abcdef",
      pointsLabel: "Puntos",
      tierLabel: "Nivel",
      benefitsText: "Beneficios",
      infoText: "Info",
      status: "ACTIVE"
    }
  });

  return { id: real.id, slug: real.slug };
};

const twinOf = (realId: string) => db.clinic.findUnique({ where: { sandboxOfId: realId } });

interface Options {
  settings?: SandboxSettings;
  staffKey?: string;
  /** Mount the real scope middleware in front, as v1Router does. */
  withScope?: boolean;
}

const start = async (options: Options = {}): Promise<string> => {
  const { settings = ON, staffKey = KEY, withScope = false } = options;
  const app = express();

  app.use(express.json());

  if (withScope) {
    app.use("/api/v1/clinics/:slug", createSandboxScope({ db, staffKey, failClosed: false }));
  }

  app.use(
    "/api/v1",
    createSandboxRouter({
      service: new SandboxService(db, { revokeWalletObject: revoke }),
      findClinic: (slug) => findClinicForStaff(db, slug),
      settings: () => settings,
      staffKey,
      failClosed: false
    })
  );
  app.use(errorHandler);

  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });

  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}/api/v1`;
};

const OWNER = { "x-voone-role": "owner" };
const MANAGER = { "x-voone-role": "MANAGER" };
const STAFF_KEY = { "x-voone-staff-key": KEY };

const as = (role: Record<string, string>, extra: Record<string, string> = {}) => ({
  ...STAFF_KEY,
  ...role,
  ...extra
});

const call = async (
  base: string,
  method: "GET" | "POST",
  path: string,
  headers: Record<string, string> = {}
) => {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: method === "POST" ? "{}" : undefined
  });

  return {
    status: response.status,
    body: (await response.json().catch(() => null)) as Record<string, unknown>
  };
};

const cleanup = async () => {
  const reals = await db.clinic.findMany({
    where: { slug: { startsWith: PREFIX } },
    select: { id: true }
  });
  const realIds = reals.map((clinic) => clinic.id);
  const twins = await db.clinic.findMany({
    where: { sandboxOfId: { in: realIds } },
    select: { id: true }
  });

  for (const group of [twins.map((t) => t.id), realIds]) {
    const templates = await db.clinicTemplate.findMany({
      where: { clinicId: { in: group } },
      select: { id: true }
    });

    await db.walletObject.deleteMany({ where: { member: { clinicId: { in: group } } } });
    await db.member.deleteMany({ where: { clinicId: { in: group } } });
    await db.walletClass.deleteMany({
      where: { clinicTemplateId: { in: templates.map((t) => t.id) } }
    });
    await db.clinicTemplate.deleteMany({ where: { clinicId: { in: group } } });
    await db.clinicTreatment.deleteMany({ where: { clinicId: { in: group } } });
    await db.user.deleteMany({ where: { clinicId: { in: group } } });
    await db.clinic.deleteMany({ where: { id: { in: group } } });
  }
};

beforeEach(async () => {
  revoked = [];
  await cleanup();
});

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
  await cleanup();
});

afterAll(async () => {
  await cleanup();
  await db.templatePreset.deleteMany({ where: { name: `${PREFIX}-preset` } });
  await db.$disconnect();
});

describe("roles", () => {
  it.each([
    ["OWNER", OWNER],
    ["MANAGER, in any case", MANAGER]
  ])("lets %s read, enter and reset", async (_label, role) => {
    const real = await seedReal();
    const base = await start();
    const headers = as(role, { "x-voone-clinic-id": real.id });

    expect((await call(base, "GET", `/clinics/${real.slug}/sandbox`, headers)).status).toBe(200);
    expect((await call(base, "POST", `/clinics/${real.slug}/sandbox/enter`, headers)).status).toBe(
      200
    );
    expect((await call(base, "POST", `/clinics/${real.slug}/sandbox/reset`, headers)).status).toBe(
      200
    );
  });

  it.each([
    ["RECEPTIONIST", { "x-voone-role": "RECEPTIONIST" }],
    ["STAFF", { "x-voone-role": "staff" }],
    ["VOONE_ADMIN as actor only", { "x-actor-role": "VOONE_ADMIN" }],
    ["no role at all", {}],
    ["an empty role", { "x-voone-role": "  " }]
  ])("refuses %s on every route with a Spanish 403, and creates nothing", async (_label, role) => {
    const real = await seedReal();
    const base = await start();

    for (const [method, path] of [
      ["GET", "sandbox"],
      ["POST", "sandbox/enter"],
      ["POST", "sandbox/reset"]
    ] as const) {
      const { status, body } = await call(base, method, `/clinics/${real.slug}/${path}`, {
        ...STAFF_KEY,
        ...role
      });

      expect(status).toBe(403);
      expect(body.code).toBe("SANDBOX_FORBIDDEN");
      expect(body.message).toMatch(/propietaria|gerente|permiso/i);
    }

    expect(await twinOf(real.id)).toBeNull();
  });

  it("refuses a request without the staff key when one is configured", async () => {
    const real = await seedReal();
    const base = await start();

    for (const [method, path] of [
      ["GET", "sandbox"],
      ["POST", "sandbox/enter"],
      ["POST", "sandbox/reset"]
    ] as const) {
      const { status } = await call(base, method, `/clinics/${real.slug}/${path}`, OWNER);

      expect(status).toBe(403);
    }

    const wrongKey = await call(base, "POST", `/clinics/${real.slug}/sandbox/enter`, {
      ...OWNER,
      "x-voone-staff-key": "not-the-key"
    });

    expect(wrongKey.status).toBe(403);
    expect(await twinOf(real.id)).toBeNull();
  });

  it("answers an unknown clinic with 404", async () => {
    const base = await start();

    const { status, body } = await call(base, "GET", `/clinics/${PREFIX}-nope/sandbox`, as(OWNER));

    expect(status).toBe(404);
    expect(body.code).toBe("CLINIC_NOT_FOUND");
  });
});

describe("the flag and the allowlist", () => {
  it("flag off: status says unavailable, enter and reset answer 503 SANDBOX_DISABLED", async () => {
    const real = await seedReal();
    const base = await start({ settings: OFF });

    const status = await call(base, "GET", `/clinics/${real.slug}/sandbox`, as(OWNER));

    expect(status.status).toBe(200);
    expect(status.body).toEqual({ available: false, exists: false, stale: false });

    for (const path of ["sandbox/enter", "sandbox/reset"]) {
      const { status: code, body } = await call(
        base,
        "POST",
        `/clinics/${real.slug}/${path}`,
        as(OWNER)
      );

      expect(code).toBe(503);
      expect(body.code).toBe("SANDBOX_DISABLED");
      expect(typeof body.message).toBe("string");
    }

    expect(await twinOf(real.id)).toBeNull();
  });

  it("an allowlist that names the clinic makes it available", async () => {
    const real = await seedReal();
    const other = await seedReal("b");
    const base = await start({
      settings: sandboxSettings({ SANDBOX_ENABLED: true, SANDBOX_CLINIC_IDS: ` ${real.id} , x ` })
    });

    const { body } = await call(base, "GET", `/clinics/${real.slug}/sandbox`, as(OWNER));

    expect(body).toEqual({ available: true, exists: false, stale: false });
    expect(
      (await call(base, "POST", `/clinics/${real.slug}/sandbox/enter`, as(OWNER))).status
    ).toBe(200);

    // The allowlist excludes every other clinic: unavailable, 503, and no twin made.
    const otherStatus = await call(base, "GET", `/clinics/${other.slug}/sandbox`, as(OWNER));

    expect(otherStatus.body).toEqual({ available: false, exists: false, stale: false });

    for (const path of ["sandbox/enter", "sandbox/reset"]) {
      const { status, body: refused } = await call(
        base,
        "POST",
        `/clinics/${other.slug}/${path}`,
        as(OWNER)
      );

      expect(status).toBe(503);
      expect(refused.code).toBe("SANDBOX_DISABLED");
    }

    expect(await twinOf(other.id)).toBeNull();
  });

  it("never reveals an existing twin once the clinic is no longer available", async () => {
    const real = await seedReal();
    const on = await start();

    await call(on, "POST", `/clinics/${real.slug}/sandbox/enter`, as(OWNER));
    expect(await twinOf(real.id)).not.toBeNull();

    await new Promise<void>((resolve) => server!.close(() => resolve()));

    for (const settings of [
      OFF,
      sandboxSettings({ SANDBOX_ENABLED: true, SANDBOX_CLINIC_IDS: "some-other-clinic" })
    ]) {
      const off = await start({ settings });
      const { body } = await call(off, "GET", `/clinics/${real.slug}/sandbox`, as(OWNER));

      expect(body).toEqual({ available: false, exists: false, stale: false });
      expect(body).not.toHaveProperty("twin");

      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }

    server = undefined;
  });
});

describe("GET /clinics/:slug/sandbox", () => {
  it("is read-only: asking, even repeatedly, never creates a twin", async () => {
    const real = await seedReal();
    const base = await start();

    for (let i = 0; i < 3; i += 1) {
      const { status, body } = await call(base, "GET", `/clinics/${real.slug}/sandbox`, as(OWNER));

      expect(status).toBe(200);
      expect(body).toEqual({ available: true, exists: false, stale: false });
    }

    expect(await twinOf(real.id)).toBeNull();
    expect(await db.clinic.count({ where: { isSandbox: true, sandboxOfId: real.id } })).toBe(0);
  });

  it("names the twin once it exists and says when the real clinic has moved on", async () => {
    const real = await seedReal();
    const base = await start();

    const entered = await call(base, "POST", `/clinics/${real.slug}/sandbox/enter`, as(OWNER));
    const twin = entered.body.twin as { id: string; slug: string };

    const fresh = await call(base, "GET", `/clinics/${real.slug}/sandbox`, as(OWNER));

    expect(fresh.body).toEqual({
      available: true,
      exists: true,
      stale: false,
      twin: { id: twin.id, slug: twin.slug }
    });

    await db.clinicTemplate.update({
      where: { clinicId: real.id },
      data: { programName: "Club Centro, renovado" }
    });

    const stale = await call(base, "GET", `/clinics/${real.slug}/sandbox`, as(OWNER));

    expect(stale.body).toEqual({
      available: true,
      exists: true,
      stale: true,
      twin: { id: twin.id, slug: twin.slug }
    });
  });
});

describe("POST /clinics/:slug/sandbox/enter", () => {
  it("creates the twin once and answers the same one, created:false, the second time", async () => {
    const real = await seedReal();
    const base = await start();

    const first = await call(base, "POST", `/clinics/${real.slug}/sandbox/enter`, as(OWNER));
    const second = await call(base, "POST", `/clinics/${real.slug}/sandbox/enter`, as(MANAGER));
    const row = await twinOf(real.id);

    expect(first.status).toBe(200);
    expect(first.body).toEqual({ twin: { id: row!.id, slug: row!.slug }, created: true });
    expect(second.status).toBe(200);
    expect(second.body).toEqual({ twin: { id: row!.id, slug: row!.slug }, created: false });
    expect(await db.clinic.count({ where: { sandboxOfId: real.id } })).toBe(1);
  });

  it("two entries at the same moment still give one twin", async () => {
    const real = await seedReal();
    const base = await start();

    const results = await Promise.all([
      call(base, "POST", `/clinics/${real.slug}/sandbox/enter`, as(OWNER)),
      call(base, "POST", `/clinics/${real.slug}/sandbox/enter`, as(OWNER))
    ]);

    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(new Set(results.map((r) => (r.body.twin as { id: string }).id)).size).toBe(1);
    expect(await db.clinic.count({ where: { sandboxOfId: real.id } })).toBe(1);
  });
});

describe("POST /clinics/:slug/sandbox/reset", () => {
  it("answers 404 SANDBOX_NOT_FOUND, and makes no twin, when there is none yet", async () => {
    const real = await seedReal();
    const base = await start();

    const { status, body } = await call(
      base,
      "POST",
      `/clinics/${real.slug}/sandbox/reset`,
      as(OWNER)
    );

    expect(status).toBe(404);
    expect(body.code).toBe("SANDBOX_NOT_FOUND");
    expect(typeof body.message).toBe("string");
    expect(await twinOf(real.id)).toBeNull();
  });

  it("brings the twin back to a current copy, and revokes only the twin's wallet objects", async () => {
    const real = await seedReal();
    const base = await start();
    const entered = await call(base, "POST", `/clinics/${real.slug}/sandbox/enter`, as(OWNER));
    const twin = entered.body.twin as { id: string; slug: string };

    const realMember = await db.member.create({
      data: {
        clinicId: real.id,
        name: "Real Rita",
        phone: "+34600000001",
        code: "RR0001",
        consentMarketing: false,
        consentSource: "staff_entry"
      }
    });
    const twinMember = await db.member.create({
      data: {
        clinicId: twin.id,
        name: "Prueba",
        phone: "+34600000002",
        code: "PA0001",
        consentMarketing: false,
        consentSource: "staff_entry"
      }
    });

    await db.walletObject.create({
      data: {
        memberId: realMember.id,
        provider: WalletProviderType.GOOGLE,
        externalObjectId: `${real.slug}-object`,
        status: WalletSyncStatus.SYNCED
      }
    });
    await db.walletObject.create({
      data: {
        memberId: twinMember.id,
        provider: WalletProviderType.GOOGLE,
        externalObjectId: `${twin.slug}-object`,
        status: WalletSyncStatus.SYNCED
      }
    });

    // The real clinic moves on: the twin is stale until it is reset.
    await db.clinicTemplate.update({
      where: { clinicId: real.id },
      data: { programName: "Club Centro, renovado" }
    });
    expect((await call(base, "GET", `/clinics/${real.slug}/sandbox`, as(OWNER))).body.stale).toBe(
      true
    );

    const reset = await call(base, "POST", `/clinics/${real.slug}/sandbox/reset`, as(MANAGER));

    expect(reset.status).toBe(200);
    expect(reset.body).toEqual({ twin: { id: twin.id, slug: twin.slug } });

    // Current copy: same twin, the real clinic's new template, no stale flag, no test members.
    const twinTemplate = await db.clinicTemplate.findUniqueOrThrow({
      where: { clinicId: twin.id }
    });

    expect(twinTemplate.programName).toContain("Club Centro, renovado");
    expect(await db.member.count({ where: { clinicId: twin.id } })).toBe(0);
    expect(
      (await call(base, "GET", `/clinics/${real.slug}/sandbox`, as(OWNER))).body
    ).toMatchObject({ available: true, exists: true, stale: false, twin });

    // Only the twin's pass was voided; the real member's is untouched.
    expect(revoked.map((ref) => ref.externalId)).toEqual([`${twin.slug}-object`]);
    expect(await db.member.count({ where: { id: realMember.id } })).toBe(1);
    expect(await db.walletObject.count({ where: { memberId: realMember.id } })).toBe(1);
  });

  it("two resets at the same moment both succeed and leave one consistent twin", async () => {
    const real = await seedReal();
    const base = await start();
    const entered = await call(base, "POST", `/clinics/${real.slug}/sandbox/enter`, as(OWNER));
    const twin = entered.body.twin as { id: string; slug: string };

    for (const n of [1, 2, 3]) {
      await db.member.create({
        data: {
          clinicId: twin.id,
          name: `Prueba ${n}`,
          phone: `+3460000010${n}`,
          code: `PA000${n}`,
          consentMarketing: false,
          consentSource: "staff_entry"
        }
      });
    }

    const results = await Promise.all(
      [1, 2, 3].map(() => call(base, "POST", `/clinics/${real.slug}/sandbox/reset`, as(OWNER)))
    );

    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(await db.clinic.count({ where: { sandboxOfId: real.id } })).toBe(1);
    expect(await db.clinicTemplate.count({ where: { clinicId: twin.id } })).toBe(1);
    expect(await db.member.count({ where: { clinicId: twin.id } })).toBe(0);
  });
});

describe("SandboxService.reset serializes concurrent resets of one twin", () => {
  it("waits for the twin's advisory lock before it wipes anything", async () => {
    const real = await seedReal();
    const service = new SandboxService(db, { revokeWalletObject: revoke });
    const { twin } = await service.ensureTwin(real.id);

    await db.member.create({
      data: {
        clinicId: twin.id,
        name: "Prueba",
        phone: "+34600000009",
        code: "PA0009",
        consentMarketing: false,
        consentSource: "staff_entry"
      }
    });

    let release!: () => void;
    let held!: () => void;
    const holding = new Promise<void>((resolve) => {
      held = resolve;
    });
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });

    // Another reset's transaction, standing in for it: holds the twin's lock until released.
    const holder = db.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${twin.id}))`;
        held();
        await hold;
      },
      { timeout: 20_000 }
    );

    await holding;

    let finished = false;
    const reset = service.reset(real.id).then((result) => {
      finished = true;

      return result;
    });

    await new Promise((resolve) => setTimeout(resolve, 600));

    // Still waiting, and nothing of the twin was wiped: the lock comes before the first delete.
    expect(finished).toBe(false);
    expect(await db.member.count({ where: { clinicId: twin.id } })).toBe(1);

    release();
    await holder;

    expect((await reset).twin.id).toBe(twin.id);
    expect(await db.member.count({ where: { clinicId: twin.id } })).toBe(0);
  });
});

describe("a sandbox slug is refused", () => {
  const twinSlugOf = async (real: Real): Promise<{ id: string; slug: string }> => {
    const service = new SandboxService(db, { revokeWalletObject: revoke });

    return (await service.ensureTwin(real.id)).twin;
  };

  it("by the handler itself, on every route, even with no middleware in front", async () => {
    const real = await seedReal();
    const twin = await twinSlugOf(real);
    const base = await start();

    for (const [method, path] of [
      ["GET", "sandbox"],
      ["POST", "sandbox/enter"],
      ["POST", "sandbox/reset"]
    ] as const) {
      const { status, body } = await call(
        base,
        method,
        `/clinics/${twin.slug}/${path}`,
        as(OWNER, { "x-voone-clinic-id": twin.id, "x-voone-sandbox": "1" })
      );

      expect(status).toBe(403);
      expect(body.code).toBe("SANDBOX_ACTION_BLOCKED");
    }

    expect(await db.clinic.count({ where: { sandboxOfId: twin.id } })).toBe(0);
  });

  it("by the scope middleware, which never lets a twin's slug through without its own session", async () => {
    const real = await seedReal();
    const twin = await twinSlugOf(real);
    const base = await start({ withScope: true });

    // The real session (no sandbox header) addressing the twin: scope mismatch.
    const asReal = await call(
      base,
      "POST",
      `/clinics/${twin.slug}/sandbox/enter`,
      as(OWNER, { "x-voone-clinic-id": real.id })
    );

    expect(asReal.status).toBe(403);
    expect(asReal.body.code).toBe("CLINIC_SCOPE_MISMATCH");

    // A caller without the staff key does not even learn the twin exists.
    const anonymous = await call(base, "GET", `/clinics/${twin.slug}/sandbox`, OWNER);

    expect(anonymous.status).toBe(404);
  });

  it("works through the middleware for the real clinic's own session, and not for another's", async () => {
    const real = await seedReal();
    const other = await seedReal("b");
    const base = await start({ withScope: true });

    const own = await call(
      base,
      "POST",
      `/clinics/${real.slug}/sandbox/enter`,
      as(OWNER, { "x-voone-clinic-id": real.id })
    );

    expect(own.status).toBe(200);
    expect(own.body.created).toBe(true);

    const crossed = await call(
      base,
      "POST",
      `/clinics/${real.slug}/sandbox/enter`,
      as(OWNER, { "x-voone-clinic-id": other.id })
    );

    expect(crossed.status).toBe(403);
    expect(crossed.body.code).toBe("CLINIC_SCOPE_MISMATCH");

    // A sandbox session reaching the real clinic's sandbox routes is refused too.
    const twin = own.body.twin as { id: string };
    const fromTwin = await call(
      base,
      "POST",
      `/clinics/${real.slug}/sandbox/reset`,
      as(OWNER, { "x-voone-clinic-id": twin.id, "x-voone-sandbox": "1" })
    );

    expect(fromTwin.status).toBe(403);
    expect(fromTwin.body.code).toBe("CLINIC_SCOPE_MISMATCH");
  });
});
