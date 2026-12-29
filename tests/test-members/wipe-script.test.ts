import {
  NotificationStatus,
  NotificationType,
  PointsTransactionKind,
  PrismaClient,
  WalletProviderType,
  WalletSyncStatus
} from "@prisma/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runWipeSandboxTwins } from "../../scripts/wipe-sandbox-twins";
import { assertLocalDatabaseUrl } from "../assert-local-database";

/**
 * Retiring the "Modo prueba" twin, step one: the wipe script. It runs here as a function against
 * the test database (the one tests/db-global-setup.ts has checked is local), scoped to the twin
 * this file seeds, because the database is shared with the sandbox suites' own twins.
 */
const db = new PrismaClient();
const PREFIX = "wipe-script";

interface Seeded {
  realId: string;
  realMemberId: string;
  realTestMemberId: string;
  twinId: string;
  twinObjectExternalId: string;
}

let seeded: Seeded;

const seed = async (): Promise<Seeded> => {
  const real = await db.clinic.create({
    data: { slug: `${PREFIX}-real`, name: "Centro wipe real", addressLine: "Calle 1", pincode: "1" }
  });
  const twin = await db.clinic.create({
    data: {
      slug: `${PREFIX}-twin`,
      name: "Centro wipe twin",
      addressLine: "Calle 1",
      pincode: "1",
      isActive: false,
      isSandbox: true,
      sandboxOfId: real.id,
      notificationsUsedThisMonth: 7
    }
  });

  const member = (clinicId: string, tag: string, isTest = false) =>
    db.member.create({
      data: {
        clinicId,
        name: `Wipe ${tag}`,
        phone: `+3460${Math.floor(Math.random() * 9_000_000 + 1_000_000)}`,
        code: `WS-${tag}`.toUpperCase(),
        isTest,
        consentMarketing: false,
        consentSource: "staff_entry"
      }
    });
  const realMember = await member(real.id, "real");
  const realTestMember = await member(real.id, "rtest", true);
  const twinMember = await member(twin.id, "twin1");
  const twinMember2 = await member(twin.id, "twin2");

  for (const [clinicId, memberId, key] of [
    [real.id, realMember.id, "real"],
    [real.id, realTestMember.id, "rtest"],
    [twin.id, twinMember.id, "twin1"],
    [twin.id, twinMember2.id, "twin2"]
  ] as const) {
    await db.pointsTransaction.create({
      data: {
        memberId,
        clinicId,
        points: 10,
        kind: PointsTransactionKind.EARN,
        idempotencyKey: `${PREFIX}-${key}`
      }
    });
  }

  const twinObjectExternalId = `${PREFIX}-twin-object`;

  await db.walletObject.create({
    data: {
      memberId: twinMember.id,
      provider: WalletProviderType.GOOGLE,
      externalObjectId: twinObjectExternalId,
      status: WalletSyncStatus.SYNCED
    }
  });
  await db.walletObject.create({
    data: {
      memberId: realMember.id,
      provider: WalletProviderType.GOOGLE,
      externalObjectId: `${PREFIX}-real-object`,
      status: WalletSyncStatus.SYNCED
    }
  });

  for (const clinicId of [real.id, twin.id]) {
    await db.notification.create({
      data: {
        clinicId,
        type: NotificationType.BROADCAST,
        header: "Hola",
        body: "Hola",
        notify: true,
        status: NotificationStatus.SENT
      }
    });
    await db.clinicAudience.create({ data: { clinicId, name: `${PREFIX}-aud`, criteria: {} } });
    await db.clinicLocation.create({
      data: { clinicId, name: `${PREFIX}-loc`, latitude: 40.4, longitude: -3.7 }
    });
  }

  return {
    realId: real.id,
    realMemberId: realMember.id,
    realTestMemberId: realTestMember.id,
    twinId: twin.id,
    twinObjectExternalId
  };
};

const clean = async (): Promise<void> => {
  const clinics = await db.clinic.findMany({
    where: { slug: { startsWith: `${PREFIX}-` } },
    select: { id: true }
  });
  const where = { clinicId: { in: clinics.map((clinic) => clinic.id) } };

  await db.walletObject.deleteMany({ where: { member: where } });
  await db.notification.deleteMany({ where });
  await db.clinicAudience.deleteMany({ where });
  await db.clinicLocation.deleteMany({ where });
  await db.pointsTransaction.deleteMany({ where });
  await db.member.deleteMany({ where });
  await db.clinic.deleteMany({ where: { slug: `${PREFIX}-twin` } });
  await db.clinic.deleteMany({ where: { slug: { startsWith: `${PREFIX}-` } } });
};

/** What each clinic holds, by the tables the wipe entry point is responsible for. */
const census = async (clinicId: string) => {
  const where = { clinicId };

  return {
    members: await db.member.count({ where }),
    ledger: await db.pointsTransaction.count({ where }),
    walletObjects: await db.walletObject.count({ where: { member: where } }),
    notifications: await db.notification.count({ where }),
    audiences: await db.clinicAudience.count({ where }),
    locations: await db.clinicLocation.count({ where }),
    quota: (await db.clinic.findUniqueOrThrow({ where: { id: clinicId } }))
      .notificationsUsedThisMonth
  };
};

const lines = () => {
  const log = vi.fn<(line: string) => void>();

  return { log, text: () => log.mock.calls.map(([line]) => line).join("\n") };
};

const URL = "postgresql://weekend:s3cret@localhost:5432/voone?schema=public";

beforeEach(async () => {
  assertLocalDatabaseUrl(process.env.DATABASE_URL);
  await clean();
  seeded = await seed();
});

afterEach(clean);
afterAll(async () => {
  await clean();
  await db.$disconnect();
});

describe("wipe-sandbox-twins", () => {
  it("is a dry run by default: lists the twin and changes nothing", async () => {
    const before = { twin: await census(seeded.twinId), real: await census(seeded.realId) };
    const revoke = vi.fn(async () => true);
    const out = lines();

    const result = await runWipeSandboxTwins({
      db,
      revoke,
      log: out.log,
      databaseUrl: URL,
      clinicIds: [seeded.twinId, seeded.realId]
    });

    expect(result).toMatchObject({ apply: false, found: 1, wiped: 0, failed: 0 });
    expect(out.text()).toContain(seeded.twinId);
    expect(out.text()).toContain("Centro wipe twin");
    expect(out.text()).toMatch(/Dry run/);
    expect(revoke).not.toHaveBeenCalled();
    expect({ twin: await census(seeded.twinId), real: await census(seeded.realId) }).toEqual(
      before
    );
    expect(before.twin.members).toBe(2);
  });

  it("--apply prints the database it is connected to, without the password, before it wipes", async () => {
    const out = lines();

    await runWipeSandboxTwins({
      db,
      revoke: async () => true,
      log: out.log,
      apply: true,
      databaseUrl: URL,
      clinicIds: [seeded.twinId]
    });

    const text = out.text();
    const connected = text.indexOf("localhost:5432/voone");

    expect(connected).toBeGreaterThanOrEqual(0);
    expect(connected).toBeLessThan(text.indexOf("Wiped"));
    expect(text).not.toContain("s3cret");
  });

  it("--apply empties the twin and leaves the real clinic and its test members untouched", async () => {
    const realBefore = await census(seeded.realId);
    const revoked: string[] = [];
    const out = lines();

    const result = await runWipeSandboxTwins({
      db,
      revoke: async (ref) => {
        revoked.push(ref.externalId);

        return true;
      },
      log: out.log,
      apply: true,
      databaseUrl: URL,
      // The real clinic's id is named too: it is not a twin, so it must be ignored.
      clinicIds: [seeded.twinId, seeded.realId]
    });

    expect(result).toMatchObject({ apply: true, found: 1, wiped: 1, failed: 0 });
    expect(await census(seeded.twinId)).toEqual({
      members: 0,
      ledger: 0,
      walletObjects: 0,
      notifications: 0,
      audiences: 0,
      locations: 0,
      quota: 0
    });
    // The wipe entry point keeps the twin's own Clinic row.
    expect(await db.clinic.count({ where: { id: seeded.twinId } })).toBe(1);
    expect(revoked).toEqual([seeded.twinObjectExternalId]);

    expect(await census(seeded.realId)).toEqual(realBefore);
    expect(realBefore.members).toBe(2);
    expect(
      await db.member.findMany({
        where: { clinicId: seeded.realId },
        select: { id: true, isTest: true },
        orderBy: { code: "asc" }
      })
    ).toEqual(
      expect.arrayContaining([
        { id: seeded.realMemberId, isTest: false },
        { id: seeded.realTestMemberId, isTest: true }
      ])
    );
  });

  it("--apply twice is clean: the second run wipes an already empty twin without error", async () => {
    const options = {
      db,
      revoke: async () => true,
      log: lines().log,
      apply: true,
      databaseUrl: URL,
      clinicIds: [seeded.twinId]
    };

    await runWipeSandboxTwins(options);
    const second = await runWipeSandboxTwins(options);

    expect(second).toMatchObject({ found: 1, wiped: 1, failed: 0 });
    expect((await census(seeded.twinId)).members).toBe(0);
  });

  it("a wipe that fails is reported and the others still run", async () => {
    const out = lines();
    const broken = await db.clinic.create({
      data: {
        slug: `${PREFIX}-broken`,
        name: "Centro wipe broken",
        addressLine: "Calle 1",
        pincode: "1",
        isSandbox: true
        // No sandboxOfId: the wipe entry point refuses it as not a twin.
      }
    });

    const result = await runWipeSandboxTwins({
      db,
      revoke: async () => true,
      log: out.log,
      apply: true,
      databaseUrl: URL,
      clinicIds: [broken.id, seeded.twinId]
    });

    expect(result).toMatchObject({ found: 2, wiped: 1, failed: 1 });
    expect((await census(seeded.twinId)).members).toBe(0);
    expect(out.text()).toContain("Centro wipe broken");
  });
});
