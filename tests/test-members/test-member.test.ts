import { NotificationType, PrismaClient, WalletProviderType } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { MemberDirectoryService } from "../../src/modules/members/member-directory.service";
import {
  NOT_TEST_ONLY_NOTIFICATION,
  REAL_MEMBER,
  REAL_VISIT_MEMBER,
  REFERRAL_BOTH_REAL,
  memberKindWhere,
  parseMemberKind
} from "../../src/modules/members/test-member";

/**
 * The shared test-member filters. A test member lives in the real clinic and behaves like any
 * member, but no clinic or platform figure may count them, so every later task imports these.
 */
const db = new PrismaClient();
const SLUG = "test-members-shared";

describe("parseMemberKind", () => {
  it("accepts the three kinds", () => {
    expect(parseMemberKind("real", "all")).toBe("real");
    expect(parseMemberKind("test", "real")).toBe("test");
    expect(parseMemberKind("all", "real")).toBe("all");
  });

  it("falls back for anything else", () => {
    expect(parseMemberKind("everyone", "all")).toBe("all");
    expect(parseMemberKind(undefined, "real")).toBe("real");
    expect(parseMemberKind(["test"], "real")).toBe("real");
    expect(parseMemberKind(null, "all")).toBe("all");
  });
});

describe("member kind filters", () => {
  it("maps each kind to a member filter", () => {
    expect(memberKindWhere("all")).toEqual({});
    expect(memberKindWhere("real")).toEqual({ isTest: false });
    expect(memberKindWhere("test")).toEqual({ isTest: true });
  });

  it("exposes the real-member shapes", () => {
    expect(REAL_MEMBER).toEqual({ isTest: false });
    expect(REAL_VISIT_MEMBER).toEqual({ member: { isTest: false } });
    expect(REFERRAL_BOTH_REAL).toEqual({
      referrer: { isTest: false },
      referred: { isTest: false }
    });
  });
});

describe("against the database", () => {
  let clinicId: string;
  let realId: string;
  let testId: string;
  const notifications: Record<"onlyTest" | "both" | "none", string> = {
    onlyTest: "",
    both: "",
    none: ""
  };

  const wipe = async (): Promise<void> => {
    const clinic = await db.clinic.findUnique({ where: { slug: SLUG } });

    if (!clinic) return;

    await db.notification.deleteMany({ where: { clinicId: clinic.id } });
    await db.member.deleteMany({ where: { clinicId: clinic.id } });
  };

  beforeAll(async () => {
    await wipe();
    const clinic = await db.clinic.upsert({
      where: { slug: SLUG },
      update: {},
      create: { slug: SLUG, name: SLUG, addressLine: "Calle Uno 1", pincode: "28001" }
    });

    clinicId = clinic.id;
    const real = await db.member.create({
      data: {
        clinicId,
        name: "Real Member",
        phone: "+34611000001",
        consentMarketing: false,
        consentSource: "staff_entry"
      }
    });
    const test = await db.member.create({
      data: {
        clinicId,
        name: "Test Member",
        phone: "+34611000002",
        consentMarketing: false,
        consentSource: "staff_entry",
        isTest: true
      }
    });

    realId = real.id;
    testId = test.id;

    const notification = (header: string) =>
      db.notification.create({
        data: { clinicId, type: NotificationType.BROADCAST, header, body: header, notify: true }
      });
    const delivery = (notificationId: string, memberId: string) =>
      db.notificationDelivery.create({
        data: { notificationId, memberId, provider: WalletProviderType.APPLE }
      });

    notifications.onlyTest = (await notification("only test")).id;
    notifications.both = (await notification("both")).id;
    notifications.none = (await notification("none")).id;

    await delivery(notifications.onlyTest, testId);
    await delivery(notifications.both, testId);
    await delivery(notifications.both, realId);
  });

  afterAll(async () => {
    await wipe();
    await db.$disconnect();
  });

  it("flags members as real by default", async () => {
    const [real, test] = await Promise.all([
      db.member.findUniqueOrThrow({ where: { id: realId } }),
      db.member.findUniqueOrThrow({ where: { id: testId } })
    ]);

    expect(real.isTest).toBe(false);
    expect(test.isTest).toBe(true);
  });

  it("filters members by kind", async () => {
    const ids = async (kind: "all" | "real" | "test") =>
      (await db.member.findMany({ where: { clinicId, ...memberKindWhere(kind) } }))
        .map((m) => m.id)
        .sort();

    expect(await ids("all")).toEqual([realId, testId].sort());
    expect(await ids("real")).toEqual([realId]);
    expect(await ids("test")).toEqual([testId]);
  });

  it("hides a notification only when every delivery went to test members", async () => {
    const found = await db.notification.findMany({
      where: { clinicId, ...NOT_TEST_ONLY_NOTIFICATION },
      orderBy: { header: "asc" }
    });

    expect(found.map((n) => n.id).sort()).toEqual([notifications.both, notifications.none].sort());
  });

  it("reports isTest on the directory summary", async () => {
    const directory = new MemberDirectoryService(db, () => new Set());
    const list = await directory.list({ clinicId, limit: 10, offset: 0 });

    expect(list.find((m) => m.id === testId)?.isTest).toBe(true);
    expect(list.find((m) => m.id === realId)?.isTest).toBe(false);
    expect((await directory.get(testId, clinicId)).isTest).toBe(true);
    expect((await directory.get(realId, clinicId)).isTest).toBe(false);
  });
});
