import {
  NotificationStatus,
  NotificationType,
  PointsTransactionKind,
  PrismaClient,
  WalletProviderType,
  WalletSyncStatus
} from "@prisma/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  describeDatabase,
  parseArguments,
  runWipeSandboxTwins
} from "../../scripts/wipe-sandbox-twins";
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
const DATABASE = "weekend@localhost:5432/voone";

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
      confirmDatabase: DATABASE,
      databaseUrl: URL,
      clinicIds: [seeded.twinId]
    });

    const text = out.text();
    const connected = text.indexOf(DATABASE);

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
      confirmDatabase: DATABASE,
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
      confirmDatabase: DATABASE,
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
      confirmDatabase: DATABASE,
      databaseUrl: URL,
      clinicIds: [broken.id, seeded.twinId]
    });

    expect(result).toMatchObject({ found: 2, wiped: 1, failed: 1 });
    expect((await census(seeded.twinId)).members).toBe(0);
    expect(out.text()).toContain("Centro wipe broken");
  });

  describe("wallet passes that could not be voided", () => {
    const options = (revoke: () => Promise<boolean>, extra: object = {}) => ({
      db,
      revoke,
      log: lines().log,
      apply: true,
      confirmDatabase: DATABASE,
      databaseUrl: URL,
      clinicIds: [seeded.twinId],
      ...extra
    });

    it("a provider that says no keeps the twin's rows, fails the run and sets a non-zero exit", async () => {
      const before = await census(seeded.twinId);
      const out = lines();

      const result = await runWipeSandboxTwins({ ...options(async () => false), log: out.log });

      expect(result).toMatchObject({ found: 1, wiped: 0, failed: 1, exitCode: 1 });
      expect(await census(seeded.twinId)).toEqual(before);
      expect(out.text()).toContain("--allow-unrevoked");
    });

    it("a provider that throws is the same: rows kept, failed, non-zero exit", async () => {
      const before = await census(seeded.twinId);

      const result = await runWipeSandboxTwins(
        options(async () => {
          throw new Error("provider down");
        })
      );

      expect(result).toMatchObject({ wiped: 0, failed: 1, exitCode: 1 });
      expect(await census(seeded.twinId)).toEqual(before);
    });

    it("a retry that can void them then wipes it", async () => {
      await runWipeSandboxTwins(options(async () => false));
      const retry = await runWipeSandboxTwins(options(async () => true));

      expect(retry).toMatchObject({ wiped: 1, failed: 0, exitCode: 0 });
      expect((await census(seeded.twinId)).members).toBe(0);
    });

    it("--allow-unrevoked wipes anyway", async () => {
      const result = await runWipeSandboxTwins(
        options(async () => false, { allowUnrevoked: true })
      );

      expect(result).toMatchObject({ wiped: 1, failed: 0, exitCode: 0 });
      expect((await census(seeded.twinId)).members).toBe(0);
    });
  });

  describe("the target database", () => {
    it.each([
      ["no DATABASE_URL at all", undefined],
      ["an unparseable one", "not a url"]
    ])("refuses with %s and touches nothing", async (_label, databaseUrl) => {
      const before = await census(seeded.twinId);
      const revoke = vi.fn(async () => true);
      const out = lines();

      // The environment's own URL is what `undefined` falls back to: take it away for this run.
      vi.stubEnv("DATABASE_URL", undefined);

      try {
        await expect(
          runWipeSandboxTwins({
            db,
            revoke,
            log: out.log,
            apply: true,
            confirmDatabase: DATABASE,
            databaseUrl,
            clinicIds: [seeded.twinId]
          })
        ).rejects.toThrow(/DATABASE_URL/);
      } finally {
        vi.unstubAllEnvs();
      }

      // Nothing was logged, queried or wiped: the check comes first.
      expect(out.log).not.toHaveBeenCalled();
      expect(revoke).not.toHaveBeenCalled();
      expect(await census(seeded.twinId)).toEqual(before);
    });

    it("--apply without --confirm-database refuses, names the expected target and wipes nothing", async () => {
      const before = await census(seeded.twinId);
      const revoke = vi.fn(async () => true);

      await expect(
        runWipeSandboxTwins({
          db,
          revoke,
          log: lines().log,
          apply: true,
          databaseUrl: URL,
          clinicIds: [seeded.twinId]
        })
      ).rejects.toThrow(/--confirm-database "weekend@localhost:5432\/voone"/);

      expect(revoke).not.toHaveBeenCalled();
      expect(await census(seeded.twinId)).toEqual(before);
    });

    it("--apply with the wrong --confirm-database refuses and wipes nothing", async () => {
      const before = await census(seeded.twinId);
      const revoke = vi.fn(async () => true);

      await expect(
        runWipeSandboxTwins({
          db,
          revoke,
          log: lines().log,
          apply: true,
          confirmDatabase: "db.example.com:5432/voone",
          databaseUrl: URL,
          clinicIds: [seeded.twinId]
        })
      ).rejects.toThrow(/Refusing to wipe/);

      expect(revoke).not.toHaveBeenCalled();
      expect(await census(seeded.twinId)).toEqual(before);
    });

    it("--apply with the right --confirm-database proceeds", async () => {
      const result = await runWipeSandboxTwins({
        db,
        revoke: async () => true,
        log: lines().log,
        apply: true,
        confirmDatabase: DATABASE,
        databaseUrl: URL,
        clinicIds: [seeded.twinId]
      });

      expect(result).toMatchObject({ wiped: 1, exitCode: 0 });
    });

    it("a dry run needs no confirmation and still prints the target", async () => {
      const out = lines();

      await runWipeSandboxTwins({ db, log: out.log, databaseUrl: URL, clinicIds: [seeded.twinId] });

      expect(out.text()).toContain(`Connected to database: ${DATABASE}`);
    });
  });

  it("logs --clinic ids that are not twins as ignored", async () => {
    const out = lines();

    await runWipeSandboxTwins({
      db,
      log: out.log,
      databaseUrl: URL,
      clinicIds: [seeded.twinId, seeded.realId, "no-such-clinic"]
    });

    expect(out.text()).toContain(`ignored, not a sandbox twin: ${seeded.realId}, no-such-clinic`);
  });

  it("logs a failure with its error code and without the connection string", async () => {
    const out = lines();
    const failing = Object.assign(
      new Error("Can't reach postgresql://weekend:s3cret@db.example.com:5432/voone"),
      { name: "PrismaClientKnownRequestError", code: "P1001" }
    );
    // The real client, except that the wipe's transaction fails the way a lost connection does.
    const flaky = new Proxy(db, {
      get: (target, property) => {
        if (property === "$transaction") {
          return async () => {
            throw failing;
          };
        }

        const value: unknown = Reflect.get(target, property);

        return typeof value === "function" ? value.bind(target) : value;
      }
    });

    const result = await runWipeSandboxTwins({
      db: flaky,
      revoke: async () => true,
      log: out.log,
      apply: true,
      confirmDatabase: DATABASE,
      databaseUrl: URL,
      clinicIds: [seeded.twinId]
    });

    expect(result).toMatchObject({ failed: 1, exitCode: 1 });
    expect(out.text()).toContain("PrismaClientKnownRequestError P1001: Can't reach <url>");
    expect(out.text()).not.toContain("s3cret");
  });
});

describe("describeDatabase", () => {
  it("names the user, host, port and database, never the password", () => {
    expect(describeDatabase(URL)).toBe("weekend@localhost:5432/voone");
    expect(describeDatabase(URL)).not.toContain("s3cret");
  });

  it("tells two Supabase pooler projects apart: the project reference is in the user", () => {
    const pooler = (user: string) =>
      `postgresql://${user}:s3cret@aws-0-eu-west-1.pooler.supabase.com:5432/postgres`;

    expect(describeDatabase(pooler("postgres.projectaaaa"))).toBe(
      "postgres.projectaaaa@aws-0-eu-west-1.pooler.supabase.com:5432/postgres"
    );
    expect(describeDatabase(pooler("postgres.projectaaaa"))).not.toBe(
      describeDatabase(pooler("postgres.projectbbbb"))
    );
  });

  it("names a URL with no user by host, port and database alone", () => {
    expect(describeDatabase("postgresql://localhost:5432/voone")).toBe("localhost:5432/voone");
  });

  it("refuses a confirmation that names the host but not the user", async () => {
    const before = await census(seeded.twinId);
    const revoke = vi.fn(async () => true);

    await expect(
      runWipeSandboxTwins({
        db,
        revoke,
        log: lines().log,
        apply: true,
        confirmDatabase: "localhost:5432/voone",
        databaseUrl: URL,
        clinicIds: [seeded.twinId]
      })
    ).rejects.toThrow(/Refusing to wipe/);

    expect(revoke).not.toHaveBeenCalled();
    expect(await census(seeded.twinId)).toEqual(before);
  });
});

describe("parseArguments", () => {
  it("defaults to a dry run", () => {
    expect(parseArguments([])).toEqual({ apply: false, allowUnrevoked: false });
  });

  it("reads --apply, --allow-unrevoked, --confirm-database and repeated --clinic", () => {
    expect(
      parseArguments([
        "--apply",
        "--allow-unrevoked",
        "--confirm-database",
        "weekend@localhost:5432/voone",
        "--clinic",
        "a",
        "--clinic",
        "b"
      ])
    ).toEqual({
      apply: true,
      allowUnrevoked: true,
      confirmDatabase: "weekend@localhost:5432/voone",
      clinicIds: ["a", "b"]
    });
  });

  it.each([
    [["--bogus"], /Unknown argument: --bogus/],
    [["--clinic"], /--clinic needs a value/],
    [["--clinic", "--apply"], /--clinic needs a value/],
    [["--confirm-database"], /--confirm-database needs a value/]
  ])("aborts on %j", (argv, message) => {
    expect(() => parseArguments(argv)).toThrow(message);
  });
});
