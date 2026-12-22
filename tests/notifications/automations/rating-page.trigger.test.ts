import { AutomationEvent, Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";

import { resolveAutomations } from "../../../src/modules/notifications/automations/automation-settings.service";
import { automationDefinition } from "../../../src/modules/notifications/automations/catalog";
import {
  RatingPageNotifier,
  RatingPageTrigger,
  ReviewRequestModeNotifier,
  ReviewRequestModeTrigger,
  dueForRatingPage,
  type RatingPageSettings
} from "../../../src/modules/notifications/automations/triggers/rating-page.trigger";
import { REVIEW_REQUEST_DELAY_MS } from "../../../src/modules/notifications/automations/triggers/review-request.trigger";

const DEFAULTS = resolveAutomations([]);
/** The copy switching the page on saves: the only copy the page sends. */
const PAGE_BODY = automationDefinition(AutomationEvent.REVIEW_REQUEST).ratingPage!.body;
const now = new Date("2026-12-05T10:00:00Z");
const today = { dateKey: "2026-12-05", year: 2026, month: 12, day: 5 };
const enabledSetting = { ...DEFAULTS.REVIEW_REQUEST, enabled: true, body: PAGE_BODY };
const PAGE_COPY = { header: enabledSetting.header, body: PAGE_BODY };
const ctx = { clinicId: "c1", today, now, setting: enabledSetting };

const SETTINGS: RatingPageSettings = {
  ratingPageEnabled: true,
  ratingEveryVisits: 3,
  ratingPageEnabledAt: new Date("2026-12-01T00:00:00Z"),
  marketingEnabled: true,
  googleReviewUrl: "https://g.page/r/abc/review",
  googleFormUrl: "https://forms.gle/abc"
};

const linkFor = (token: string) => `https://app.test/opina/${token}`;

interface StoredLink {
  id?: string;
  token?: string;
  memberId: string;
  visitNumber: number;
  rating: number | null;
  sentAt: Date | null;
}

/** Only what the rating page reads and writes, recording what it creates, sends and marks sent. */
const stub = (
  opts: {
    automationEnabled?: boolean;
    /** The saved review body; the page's own copy unless set. */
    body?: string;
    /** What paidVisit.count answers: the recorded visit's position. */
    position?: number;
    visit?: { id: string; createdAt: Date } | null;
    /** Non-voided visits per member (ids <member>-1, <member>-2, ...), for the catch-up. */
    counts?: Record<string, number>;
    /** Members whose latest visit falls in the catch-up's window. */
    recent?: string[];
    /** The window's visits, when not just each recent member's latest. */
    recentVisits?: Array<{ id: string; memberId: string }>;
    links?: StoredLink[];
    withPass?: string[];
    createFails?: boolean;
    dispatch?: (request: { recipients: Array<{ memberId: string }> }) => unknown;
  } = {}
) => {
  const created: Array<Record<string, unknown>> = [];
  const sent: Array<Record<string, unknown>> = [];
  const marked: string[] = [];
  const countArgs: Array<{ where: Record<string, unknown> }> = [];
  const recentArgs: Array<{ where: Record<string, unknown> }> = [];

  const prisma = {
    clinicAutomation: {
      findMany: async () =>
        opts.automationEnabled === false
          ? []
          : [{ ...enabledSetting, body: opts.body ?? PAGE_BODY, event: "REVIEW_REQUEST" }]
    },
    paidVisit: {
      count: async (args: { where: Record<string, unknown> }) => {
        countArgs.push(args);
        return opts.position ?? 0;
      },
      findFirst: async () =>
        opts.visit === undefined ? { id: "v-latest", createdAt: now } : opts.visit,
      // The catch-up's two reads: the window's visits (dated), then the members' whole history.
      findMany: async (args: { where: Record<string, unknown> }) => {
        if (args.where.occurredAt) {
          recentArgs.push(args);
          return (
            opts.recentVisits ??
            (opts.recent ?? []).map((memberId) => ({
              id: `${memberId}-${opts.counts?.[memberId] ?? 0}`,
              memberId
            }))
          );
        }

        return Object.entries(opts.counts ?? {}).flatMap(([memberId, count]) =>
          Array.from({ length: count }, (_, index) => ({
            id: `${memberId}-${index + 1}`,
            memberId
          }))
        );
      }
    },
    reviewFeedback: {
      findMany: async () => opts.links ?? [],
      create: async ({ data }: { data: Record<string, unknown> }) => {
        if (opts.createFails) {
          throw new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
            code: "P2002",
            clientVersion: "test"
          });
        }
        created.push(data);
        return { id: `rf-${created.length}`, token: `tok${created.length}` };
      },
      findFirst: async () => {
        const unsent = (opts.links ?? []).find(
          (link) => link.sentAt === null && link.rating === null
        );
        return unsent ? { id: unsent.id ?? "rf-old", token: unsent.token ?? "oldtoken" } : null;
      },
      updateMany: async ({ where }: { where: { id: string } }) => {
        marked.push(where.id);
        return { count: 1 };
      }
    },
    member: {
      findMany: async () => (opts.withPass ?? ["m1", "a", "b"]).map((id) => ({ id }))
    }
  };
  const sender = {
    dispatch: async (
      request: Record<string, unknown> & { recipients: Array<{ memberId: string }> }
    ) => {
      const answer = opts.dispatch?.(request) ?? { recipients: 1, deliveriesCreated: 1 };
      sent.push(request);
      return answer;
    }
  };

  return {
    prisma: prisma as never,
    sender: sender as never,
    created,
    sent,
    marked,
    countArgs,
    recentArgs
  };
};

describe("dueForRatingPage", () => {
  const due = async (
    candidates: Array<{ memberId: string; visitNumber: number }>,
    opts: Parameters<typeof stub>[0] = {}
  ) =>
    (await dueForRatingPage(stub(opts).prisma, "c1", candidates, 3)).map(
      (candidate) => `${candidate.memberId}:${candidate.visitNumber}`
    );

  it("asks at every multiple of the clinic's number, and never before the first", async () => {
    expect(
      await due(
        [
          { memberId: "m1", visitNumber: 0 },
          { memberId: "a", visitNumber: 3 },
          { memberId: "b", visitNumber: 4 },
          { memberId: "m1", visitNumber: 6 }
        ],
        { withPass: ["m1", "a", "b"] }
      )
    ).toEqual(["a:3", "m1:6"]);
  });

  it("never asks again once the member rated, whatever the visit", async () => {
    expect(
      await due([{ memberId: "a", visitNumber: 6 }], {
        links: [{ memberId: "a", visitNumber: 3, rating: 5, sentAt: now }]
      })
    ).toEqual([]);
  });

  it("does not ask twice for one visit number, but retries a link that never went out", async () => {
    const links: StoredLink[] = [
      { memberId: "a", visitNumber: 3, rating: null, sentAt: now },
      { memberId: "b", visitNumber: 3, rating: null, sentAt: null }
    ];

    expect(
      await due(
        [
          { memberId: "a", visitNumber: 3 },
          { memberId: "b", visitNumber: 3 }
        ],
        { links }
      )
    ).toEqual(["b:3"]);
  });

  it("skips a member with no synced pass to receive it", async () => {
    expect(await due([{ memberId: "a", visitNumber: 3 }], { withPass: [] })).toEqual([]);
  });
});

describe("RatingPageNotifier (after a visit, with the rating page on)", () => {
  const visit = { id: "v3", createdAt: new Date("2026-12-04T09:00:00Z") };
  const input = { memberId: "m1", clinicId: "c1", visitId: "v3" };

  it("sends the member their own link when this visit is a multiple, and marks it sent", async () => {
    const s = stub({ position: 3, visit });

    await new RatingPageNotifier(s.prisma, s.sender, linkFor).notifyIfDue(input, SETTINGS);

    expect(s.created).toEqual([
      expect.objectContaining({ clinicId: "c1", memberId: "m1", visitNumber: 3, visitId: "v3" })
    ]);
    expect(s.sent).toEqual([
      {
        clinicId: "c1",
        event: "REVIEW_REQUEST",
        idempotencyKey: "review-page:member:m1:v3",
        recipients: [{ memberId: "m1", values: { feedback_link: linkFor("tok1") } }],
        copy: PAGE_COPY,
        meta: { ratingPage: true, visitNumber: 3 }
      }
    ]);
    expect(s.marked).toEqual(["rf-1"]);
  });

  it("counts the recorded visit's own position, not visits recorded after it", async () => {
    const s = stub({ position: 3, visit });

    await new RatingPageNotifier(s.prisma, s.sender, linkFor).notifyIfDue(input, SETTINGS);

    expect(s.countArgs[0].where).toMatchObject({
      clinicId: "c1",
      memberId: "m1",
      voidedAt: null,
      createdAt: { lte: visit.createdAt }
    });
  });

  it("sends nothing between multiples", async () => {
    const s = stub({ position: 4, visit });

    expect(
      await new RatingPageNotifier(s.prisma, s.sender, linkFor).notifyIfDue(input, SETTINGS)
    ).toBeNull();
    expect([...s.created, ...s.sent]).toEqual([]);
  });

  it("creates nothing while the automation, marketing or the Google link is off", async () => {
    const off = stub({ position: 3, visit, automationEnabled: false });
    const noMarketing = stub({ position: 3, visit });
    const noGoogle = stub({ position: 3, visit });

    await new RatingPageNotifier(off.prisma, off.sender, linkFor).notifyIfDue(input, SETTINGS);
    await new RatingPageNotifier(noMarketing.prisma, noMarketing.sender, linkFor).notifyIfDue(
      input,
      { ...SETTINGS, marketingEnabled: false }
    );
    await new RatingPageNotifier(noGoogle.prisma, noGoogle.sender, linkFor).notifyIfDue(input, {
      ...SETTINGS,
      googleReviewUrl: null
    });

    expect([off, noMarketing, noGoogle].flatMap((s) => [...s.created, ...s.sent])).toEqual([]);
  });

  it("no longer needs the clinic's form link: comments stay in Voone", async () => {
    const s = stub({ position: 3, visit });

    await new RatingPageNotifier(s.prisma, s.sender, linkFor).notifyIfDue(input, {
      ...SETTINGS,
      googleFormUrl: null
    });

    expect(s.sent).toHaveLength(1);
  });

  it("sends nothing when the saved copy has no rating link (switched off mid-send)", async () => {
    const s = stub({ position: 3, visit, body: DEFAULTS.REVIEW_REQUEST.body });

    expect(
      await new RatingPageNotifier(s.prisma, s.sender, linkFor).notifyIfDue(input, SETTINGS)
    ).toBeNull();
    expect([...s.created, ...s.sent]).toEqual([]);
  });

  it("does not count a send that went nowhere as asked", async () => {
    const s = stub({
      position: 3,
      visit,
      dispatch: () => ({ skipped: "MARKETING_OFF", recipients: 0, deliveriesCreated: 0 })
    });

    await new RatingPageNotifier(s.prisma, s.sender, linkFor).notifyIfDue(input, SETTINGS);

    expect(s.sent).toHaveLength(1);
    expect(s.marked).toEqual([]);
  });

  it("reuses the link an earlier attempt made but never sent, under the same key", async () => {
    const s = stub({
      position: 3,
      visit,
      createFails: true,
      links: [
        {
          id: "rf-old",
          token: "oldtoken",
          memberId: "m1",
          visitNumber: 3,
          rating: null,
          sentAt: null
        }
      ]
    });

    await new RatingPageNotifier(s.prisma, s.sender, linkFor).notifyIfDue(input, SETTINGS);

    expect(s.sent).toEqual([
      expect.objectContaining({
        idempotencyKey: "review-page:member:m1:v3",
        recipients: [{ memberId: "m1", values: { feedback_link: linkFor("oldtoken") } }]
      })
    ]);
    expect(s.marked).toEqual(["rf-old"]);
  });

  it("does nothing for a visit voided before the hook ran", async () => {
    const s = stub({ position: 3, visit: null });

    expect(
      await new RatingPageNotifier(s.prisma, s.sender, linkFor).notifyIfDue(input, SETTINGS)
    ).toBeNull();
    expect(s.sent).toEqual([]);
  });
});

describe("RatingPageTrigger (daily catch-up, with the rating page on)", () => {
  it("sends each due member itself and hands the dispatcher nobody", async () => {
    const s = stub({ recent: ["a", "b"], counts: { a: 3, b: 2 } });

    const recipients = await new RatingPageTrigger(s.prisma, s.sender, linkFor).findRecipients(
      ctx,
      SETTINGS
    );

    expect(recipients).toEqual([]);
    expect(s.sent).toEqual([
      expect.objectContaining({
        idempotencyKey: "review-page:member:a:v3",
        recipients: [{ memberId: "a", values: { feedback_link: linkFor("tok1") } }],
        copy: PAGE_COPY
      })
    ]);
  });

  it("still asks for a multiple the member has since gone past", async () => {
    // Visit 3 came in this week (the pass was not ready then), and visit 4 before the catch-up.
    const s = stub({
      counts: { a: 4 },
      recentVisits: [
        { id: "a-3", memberId: "a" },
        { id: "a-4", memberId: "a" }
      ]
    });

    await new RatingPageTrigger(s.prisma, s.sender, linkFor).findRecipients(ctx, SETTINGS);

    expect(s.created).toEqual([expect.objectContaining({ visitNumber: 3, visitId: "a-3" })]);
    expect(s.sent).toEqual([
      expect.objectContaining({ idempotencyKey: "review-page:member:a:v3" })
    ]);
  });

  it("sends a member one message a day, for their latest due visit", async () => {
    const s = stub({
      counts: { a: 6 },
      recentVisits: ["a-3", "a-4", "a-5", "a-6"].map((id) => ({ id, memberId: "a" }))
    });

    await new RatingPageTrigger(s.prisma, s.sender, linkFor).findRecipients(ctx, SETTINGS);

    expect(s.sent).toEqual([
      expect.objectContaining({ idempotencyKey: "review-page:member:a:v6" })
    ]);
  });

  it("sends nothing while the saved copy has no rating link", async () => {
    const s = stub({ recent: ["a"], counts: { a: 3 } });

    await new RatingPageTrigger(s.prisma, s.sender, linkFor).findRecipients(
      { ...ctx, setting: { ...enabledSetting, body: DEFAULTS.REVIEW_REQUEST.body } },
      SETTINGS
    );

    expect([...s.created, ...s.sent]).toEqual([]);
  });

  it("only looks at visits recorded since the page was switched on", async () => {
    const s = stub({ recent: [] });

    await new RatingPageTrigger(s.prisma, s.sender, linkFor).findRecipients(ctx, SETTINGS);

    expect(s.recentArgs[0].where).toMatchObject({
      clinicId: "c1",
      voidedAt: null,
      createdAt: { gte: SETTINGS.ratingPageEnabledAt }
    });
  });

  it("leaves visits recorded within the hour to the delayed after-visit job", async () => {
    const s = stub({ recent: [] });

    await new RatingPageTrigger(s.prisma, s.sender, linkFor).findRecipients(ctx, SETTINGS);

    expect(s.recentArgs[0].where).toMatchObject({
      createdAt: { lte: new Date(ctx.now.getTime() - REVIEW_REQUEST_DELAY_MS) }
    });
  });

  it("keeps going when one member's send fails", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const s = stub({
      recent: ["a", "b"],
      counts: { a: 3, b: 6 },
      dispatch: (request) => {
        if (request.recipients[0].memberId === "a") throw new Error("queue down");
        return { recipients: 1, deliveriesCreated: 1 };
      }
    });

    await new RatingPageTrigger(s.prisma, s.sender, linkFor).findRecipients(ctx, SETTINGS);

    expect(s.marked).toEqual(["rf-2"]);
    expect(logged).toHaveBeenCalledOnce();
    logged.mockRestore();
  });

  it("does nothing while marketing is off", async () => {
    const s = stub({ recent: ["a"], counts: { a: 3 } });

    expect(
      await new RatingPageTrigger(s.prisma, s.sender, linkFor).findRecipients(ctx, {
        ...SETTINGS,
        marketingEnabled: false
      })
    ).toEqual([]);
    expect([...s.created, ...s.sent]).toEqual([]);
  });
});

/** A settings read that answers `row`, for the mode classes. */
const settingsPrisma = (row: Record<string, unknown> | null) =>
  ({ clinicNotificationSettings: { findUnique: async () => row } }) as never;

describe("ReviewRequestModeNotifier", () => {
  const build = (row: Record<string, unknown> | null) => {
    const calls: string[] = [];
    const inputs: unknown[] = [];
    const notifier = new ReviewRequestModeNotifier(
      settingsPrisma(row),
      {} as never,
      {
        notifyIfDue: async (input: unknown) => {
          calls.push("original");
          inputs.push(input);
          return null;
        }
      } as never,
      {
        notifyIfDue: async () => {
          calls.push("ratingPage");
          return null;
        }
      } as never
    );

    return { notifier, calls, inputs };
  };

  it("runs the original request, with its original input, for a clinic without the page", async () => {
    for (const row of [null, { ...SETTINGS, ratingPageEnabled: false }]) {
      const { notifier, calls, inputs } = build(row);

      await notifier.notifyIfDue({ memberId: "m1", clinicId: "c1", visitId: "v1" });

      expect(calls).toEqual(["original"]);
      expect(inputs).toEqual([{ memberId: "m1", clinicId: "c1" }]);
    }
  });

  it("runs the rating page for a clinic that switched it on", async () => {
    const { notifier, calls } = build(SETTINGS as unknown as Record<string, unknown>);

    await notifier.notifyIfDue({ memberId: "m1", clinicId: "c1", visitId: "v1" });

    expect(calls).toEqual(["ratingPage"]);
  });
});

describe("ReviewRequestModeTrigger", () => {
  const build = (row: Record<string, unknown> | null) => {
    const calls: string[] = [];
    const trigger = new ReviewRequestModeTrigger(
      settingsPrisma(row),
      {} as never,
      {
        isDue: () => true,
        idempotencyKey: (clinicId: string, day: { dateKey: string }) =>
          `review:${clinicId}:${day.dateKey}`,
        findRecipients: async () => {
          calls.push("original");
          return [{ memberId: "m1" }];
        }
      } as never,
      {
        findRecipients: async () => {
          calls.push("ratingPage");
          return [];
        }
      } as never
    );

    return { trigger, calls };
  };

  it("keeps the original trigger's schedule and key", () => {
    const { trigger } = build(null);

    expect(trigger.event).toBe("REVIEW_REQUEST");
    expect(trigger.isDue()).toBe(true);
    expect(trigger.idempotencyKey("c1", today)).toBe("review:c1:2026-12-05");
  });

  it("runs the original trigger for a clinic without the page, and its answer is kept", async () => {
    const { trigger, calls } = build({ ...SETTINGS, ratingPageEnabled: false });

    expect(await trigger.findRecipients(ctx)).toEqual([{ memberId: "m1" }]);
    expect(calls).toEqual(["original"]);
  });

  it("runs the rating page for a clinic that switched it on", async () => {
    const { trigger, calls } = build(SETTINGS as unknown as Record<string, unknown>);

    expect(await trigger.findRecipients(ctx)).toEqual([]);
    expect(calls).toEqual(["ratingPage"]);
  });
});
