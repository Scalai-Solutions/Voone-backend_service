import { PrismaClient, WalletProviderType, WalletSyncStatus, type Clinic } from "@prisma/client";
import express from "express";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";

import { errorHandler } from "../../src/common/middleware/error-handler";
import { config } from "../../src/config/env";
import { PrismaChangeRequestRepository } from "../../src/modules/change-requests/prisma.repository";
import { DashboardService } from "../../src/modules/dashboard/dashboard.service";
import { AutomationReportService } from "../../src/modules/notifications/automation-report.service";
import { adminClinicsRouter } from "../../src/routes/v1/admin-clinics.route";

/**
 * A sandbox twin must never show up in anything that lists or sums across clinics. Each test
 * builds one real clinic and one sandbox holding the same things, then checks that only the
 * real one is seen. The sandbox is ACTIVE on purpose: the flag alone has to keep it out, not
 * the isActive filter some of these queries already had.
 */
const db = new PrismaClient();
const PREFIX = "sbx-agg";

const app = express();

app.use(express.json());
app.use("/api/v1", adminClinicsRouter);
app.use(errorHandler);

const get = async (path: string): Promise<{ status: number; body: Array<{ id: string }> }> => {
  const server = app.listen(0);

  try {
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const response = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, {
      headers: config.STAFF_API_KEY ? { "x-voone-staff-key": config.STAFF_API_KEY } : {}
    });

    return { status: response.status, body: await response.json() };
  } finally {
    server.close();
  }
};

let sequence = 0;
let real: Clinic;
let sandbox: Clinic;

const clinic = (slug: string, extra: { isSandbox?: boolean; sandboxOfId?: string } = {}) =>
  db.clinic.create({
    data: {
      slug: `${PREFIX}-${slug}`,
      name: `Centro ${PREFIX} ${slug}`,
      addressLine: "Calle Prueba 1",
      pincode: "08001",
      isActive: true,
      ...extra
    }
  });

/** `client` is the transaction when the test reads inside a snapshot, so its rows stay visible there. */
const memberOf = (clinicId: string, client: PrismaClient = db) => {
  sequence += 1;

  return client.member.create({
    data: {
      clinicId,
      name: `Miembro ${PREFIX} ${sequence}`,
      phone: `+3468800${String(sequence).padStart(4, "0")}`,
      consentMarketing: false,
      consentSource: "test"
    }
  });
};

const failedObjectFor = (memberId: string, client: PrismaClient = db) =>
  client.walletObject.create({
    data: {
      memberId,
      provider: WalletProviderType.GOOGLE,
      externalObjectId: `${PREFIX}-${memberId}`,
      status: WalletSyncStatus.FAILED
    }
  });

const wipe = async () => {
  const clinics = { slug: { startsWith: PREFIX } };

  await db.changeRequest.deleteMany({ where: { clinic: clinics } });
  await db.walletObject.deleteMany({ where: { member: { clinic: clinics } } });
  await db.member.deleteMany({ where: { clinic: clinics } });
  await db.clinic.deleteMany({ where: { ...clinics, isSandbox: true } });
  await db.clinic.deleteMany({ where: clinics });
};

beforeEach(async () => {
  await wipe();
  real = await clinic("real");
  sandbox = await clinic("sandbox", { isSandbox: true, sandboxOfId: real.id });
});

afterEach(wipe);

afterAll(async () => {
  await db.$disconnect();
});

class Rollback extends Error {}

/**
 * Runs `body` on a repeatable-read transaction and rolls it back. Counts over the whole
 * database are exact inside one snapshot, however many other test files write meanwhile.
 */
const inSnapshot = async (body: (tx: PrismaClient) => Promise<void>): Promise<void> => {
  try {
    await db.$transaction(
      async (tx) => {
        await body(tx as unknown as PrismaClient);
        throw new Rollback();
      },
      { isolationLevel: "RepeatableRead", timeout: 30_000, maxWait: 15_000 }
    );
  } catch (error) {
    // The rollback is the expected end; anything else is the test's own failure.
    if (!(error instanceof Rollback)) throw error;
  }
};

const dashboard = (prisma: PrismaClient) =>
  new DashboardService(
    prisma,
    () => ({ expiresAt: null, enabled: false }),
    () => "demo"
  );

describe("platformOverview", () => {
  it("counts the real clinic's members and clinics, not the sandbox's", async () => {
    await inSnapshot(async (tx) => {
      const before = await dashboard(tx).platformOverview();

      await memberOf(sandbox.id, tx);
      await memberOf(sandbox.id, tx);
      expect(await dashboard(tx).platformOverview()).toMatchObject({
        totalMembers: before.totalMembers,
        totalClinics: before.totalClinics
      });

      await memberOf(real.id, tx);
      expect((await dashboard(tx).platformOverview()).totalMembers).toBe(before.totalMembers + 1);
    });
  });

  it("does not count a new active sandbox as a clinic", async () => {
    await inSnapshot(async (tx) => {
      const before = (await dashboard(tx).platformOverview()).totalClinics;

      await tx.clinic.create({
        data: {
          slug: `${PREFIX}-second-sandbox`,
          name: "Segundo",
          addressLine: "Calle Prueba 1",
          pincode: "08001",
          isSandbox: true
        }
      });

      expect((await dashboard(tx).platformOverview()).totalClinics).toBe(before);
    });
  });
});

describe("walletInfrastructure", () => {
  const failedGoogle = async (tx: PrismaClient) => {
    const { recentErrors } = await dashboard(tx).walletInfrastructure();

    return recentErrors.find((row) => row.provider === "google")?.count ?? 0;
  };

  it("ignores failed wallet objects that belong to a sandbox member", async () => {
    await inSnapshot(async (tx) => {
      const before = await failedGoogle(tx);

      await failedObjectFor((await memberOf(sandbox.id, tx)).id, tx);
      expect(await failedGoogle(tx)).toBe(before);

      await failedObjectFor((await memberOf(real.id, tx)).id, tx);
      expect(await failedGoogle(tx)).toBe(before + 1);
    });
  });
});

describe("GET /admin/clinics and /admin/members", () => {
  it("lists the real clinic and not its twin", async () => {
    const reply = await get(`/admin/clinics?q=${PREFIX}&limit=100`);
    const ids = reply.body.map((row) => row.id);

    expect(reply.status).toBe(200);
    expect(ids).toContain(real.id);
    expect(ids).not.toContain(sandbox.id);
  });

  it("still leaves the twin out when filtering by status", async () => {
    for (const status of ["active", "setup"]) {
      const reply = await get(`/admin/clinics?q=${PREFIX}&status=${status}&limit=100`);

      expect(reply.body.map((row) => row.id)).not.toContain(sandbox.id);
    }
  });

  it("lists the real clinic's members and not the twin's", async () => {
    const realMember = await memberOf(real.id);
    const sandboxMember = await memberOf(sandbox.id);
    const reply = await get("/admin/members");
    const ids = reply.body.map((row) => row.id);

    expect(reply.status).toBe(200);
    expect(ids).toContain(realMember.id);
    expect(ids).not.toContain(sandboxMember.id);
  });
});

describe("admin change-request inbox", () => {
  const ticket = (clinicId: string) =>
    db.changeRequest.create({
      data: {
        clinicId,
        type: "OTHER",
        title: `${PREFIX} ticket`,
        reason: "Necesito ayuda con esto.",
        createdByEmail: "owner@sbx.test",
        createdByRole: "owner"
      }
    });

  it("lists the real clinic's tickets across clinics and not the twin's", async () => {
    const repo = new PrismaChangeRequestRepository(db);
    const mine = await ticket(real.id);
    const theirs = await ticket(sandbox.id);
    const rows = await repo.list({ q: PREFIX, limit: 50 });
    const ids = rows.map((row) => row.id);

    expect(ids).toContain(mine.id);
    expect(ids).not.toContain(theirs.id);
  });

  it("a single clinic's own list is unchanged, whichever kind of clinic it is", async () => {
    const repo = new PrismaChangeRequestRepository(db);
    const theirs = await ticket(sandbox.id);
    const rows = await repo.list({ clinicId: sandbox.id, limit: 50 });

    expect(rows.map((row) => row.id)).toEqual([theirs.id]);
  });
});

describe("automation report", () => {
  it("reports the real clinic and not an active sandbox", async () => {
    const overview = await new AutomationReportService(db).automationOverview();
    const ids = overview.clinics.map((row) => row.clinicId);

    expect(ids).toContain(real.id);
    expect(ids).not.toContain(sandbox.id);
  });
});
