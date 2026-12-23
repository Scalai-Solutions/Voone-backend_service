import express from "express";
import { describe, expect, it } from "vitest";

import { errorHandler } from "../../src/common/middleware/error-handler";
import { config } from "../../src/config/env";
import {
  MAX_COMMENT_LENGTH,
  feedbackLink,
  isFeedbackToken,
  newFeedbackToken,
  normalizeComment,
  ratingOutcome
} from "../../src/modules/review-feedback/review-feedback";
import {
  FEEDBACK_PAGE_SIZE,
  ReviewFeedbackService
} from "../../src/modules/review-feedback/review-feedback.service";
import { createReviewFeedbackRouter } from "../../src/routes/v1/review-feedback.route";

const GOOGLE = "https://g.page/r/abc/review";
const LINKS = { googleReviewUrl: GOOGLE };
const TOKEN = "AbCdEf123_-x";
const now = new Date("2026-12-05T10:00:00Z");

describe("ratingOutcome", () => {
  it("asks 5 stars for a Google review, with no comment box", () => {
    expect(ratingOutcome(5, LINKS)).toEqual({
      rating: 5,
      destination: "GOOGLE",
      url: GOOGLE,
      googleUrl: GOOGLE,
      asksComment: false,
      comment: null
    });
  });

  it("asks 1 to 4 stars for a comment, keeping the quiet way to Google", () => {
    for (const rating of [1, 2, 3, 4]) {
      expect(ratingOutcome(rating, LINKS)).toEqual({
        rating,
        destination: "NONE",
        url: null,
        googleUrl: GOOGLE,
        asksComment: true,
        comment: null
      });
    }
  });

  it("carries the comment already left", () => {
    expect(ratingOutcome(3, LINKS, "Muy bien")).toMatchObject({ comment: "Muy bien" });
  });

  it("asks nothing of Google when the clinic has since cleared its link", () => {
    expect(ratingOutcome(5, { googleReviewUrl: null })).toMatchObject({
      destination: "NONE",
      url: null,
      googleUrl: null,
      asksComment: false
    });
  });
});

describe("normalizeComment", () => {
  it("trims, unifies line endings and turns blank text into null", () => {
    expect(normalizeComment("  Hola\r\nadiós  ")).toBe("Hola\nadiós");
    expect(normalizeComment("   \n ")).toBeNull();
  });
});

describe("the member's link", () => {
  it("is 12 URL-safe characters, and different every time", () => {
    const tokens = Array.from({ length: 50 }, newFeedbackToken);

    expect(tokens.every(isFeedbackToken)).toBe(true);
    expect(new Set(tokens).size).toBe(tokens.length);
  });

  it("looks up nothing that is not a token we could have made", () => {
    for (const value of ["", "short", `${TOKEN}x`, "AbCdEf123/.x", "AbCdEf 23_-x"]) {
      expect(isFeedbackToken(value)).toBe(false);
    }
  });

  it("points at the rating page on the frontend, with or without a trailing slash", () => {
    expect(feedbackLink("https://app.voone.es", TOKEN)).toBe(`https://app.voone.es/opina/${TOKEN}`);
    expect(feedbackLink("https://app.voone.es/", TOKEN)).toBe(
      `https://app.voone.es/opina/${TOKEN}`
    );
  });
});

/** A stored link and its clinic, recording the service's writes. */
const stub = (
  stored: {
    rating?: number | null;
    comment?: string | null;
    isActive?: boolean;
    found?: boolean;
    settings?: { googleReviewUrl: string | null } | null;
    rows?: Array<Record<string, unknown>>;
  } = {}
) => {
  const updates: Array<{ where: Record<string, unknown>; data: Record<string, unknown> }> = [];
  const lookups: unknown[] = [];
  const listArgs: Array<Record<string, unknown>> = [];
  const record = async (args: (typeof updates)[number]) => (updates.push(args), { count: 1 });
  const prisma = {
    reviewFeedback: {
      findUnique: async (args: unknown) => {
        lookups.push(args);

        if (stored.found === false) return null;

        return {
          id: "rf-1",
          rating: stored.rating ?? null,
          comment: stored.comment ?? null,
          clinic: {
            name: "Clínica Sapphira",
            isActive: stored.isActive ?? true,
            template: { logoUrl: "https://cdn.test/logo.png", hexBackgroundColor: "#1F2937" },
            notificationSettings: stored.settings === undefined ? LINKS : stored.settings
          }
        };
      },
      update: record,
      updateMany: record,
      findMany: async (args: Record<string, unknown>) => (listArgs.push(args), stored.rows ?? [])
    },
    $transaction: async (ops: unknown[]) => Promise.all(ops)
  };

  return {
    service: new ReviewFeedbackService(prisma as never, () => now),
    updates,
    lookups,
    listArgs
  };
};

describe("ReviewFeedbackService", () => {
  it("shows the clinic and no outcome for a link not rated yet", async () => {
    expect(await stub().service.view(TOKEN)).toEqual({
      clinic: { name: "Clínica Sapphira", logoUrl: "https://cdn.test/logo.png", color: "#1F2937" },
      outcome: null
    });
  });

  it("shows where the stars lead once the link was rated", async () => {
    expect((await stub({ rating: 2, comment: "Tardaron" }).service.view(TOKEN)).outcome).toEqual({
      rating: 2,
      destination: "NONE",
      url: null,
      googleUrl: GOOGLE,
      asksComment: true,
      comment: "Tardaron"
    });
  });

  it("treats an unknown link, and one of a clinic no longer active, as not found", async () => {
    await expect(stub({ found: false }).service.view(TOKEN)).rejects.toMatchObject({
      statusCode: 404
    });
    await expect(stub({ isActive: false }).service.rate(TOKEN, 5)).rejects.toMatchObject({
      statusCode: 404
    });
  });

  it("saves the stars, and keeps the first rating time when they change", async () => {
    const { service, updates } = stub();

    expect(await service.rate(TOKEN, 5)).toMatchObject({ destination: "GOOGLE", url: GOOGLE });
    expect(updates).toEqual([
      { where: { id: "rf-1" }, data: { rating: 5 } },
      { where: { id: "rf-1", ratedAt: null }, data: { ratedAt: now } }
    ]);
  });

  it("answers NONE when the clinic has no settings row", async () => {
    expect(await stub({ settings: null }).service.rate(TOKEN, 1)).toEqual({
      rating: 1,
      destination: "NONE",
      url: null,
      googleUrl: null,
      asksComment: true,
      comment: null
    });
  });

  it("saves a comment under 1 to 4 stars, and clears it when sent blank", async () => {
    const { service, updates } = stub({ rating: 3 });

    expect(await service.comment(TOKEN, "  La espera fue larga  ")).toMatchObject({
      comment: "La espera fue larga"
    });
    await service.comment(TOKEN, "   ");

    expect(updates).toEqual([
      { where: { id: "rf-1" }, data: { comment: "La espera fue larga", commentedAt: now } },
      { where: { id: "rf-1" }, data: { comment: null, commentedAt: null } }
    ]);
  });

  it("refuses a comment on a link not rated yet, or rated 5 stars", async () => {
    for (const rating of [null, 5]) {
      const { service, updates } = stub({ rating });

      await expect(service.comment(TOKEN, "Hola")).rejects.toMatchObject({ statusCode: 400 });
      expect(updates).toEqual([]);
    }
  });

  it("records each destination the first time only", async () => {
    const { service, updates } = stub();

    await service.click(TOKEN, "GOOGLE");
    await service.click(TOKEN, "FORM");

    expect(updates).toEqual([
      { where: { id: "rf-1", googleClickedAt: null }, data: { googleClickedAt: now } },
      { where: { id: "rf-1", formClickedAt: null }, data: { formClickedAt: now } }
    ]);
  });

  it("lists the clinic's ratings newest first, with Google and the form kept apart", async () => {
    const { service, listArgs } = stub({
      rows: [
        {
          id: "rf-2",
          memberId: "m2",
          rating: 5,
          ratedAt: new Date("2026-12-04T18:00:00Z"),
          createdAt: new Date("2026-12-04T10:00:00Z"),
          googleClickedAt: new Date("2026-12-04T18:00:05Z"),
          formClickedAt: null,
          comment: null,
          member: { name: "Lucía Pérez" },
          visit: { occurredAt: new Date("2026-12-04T09:30:00Z") }
        },
        {
          id: "rf-1",
          memberId: "m1",
          rating: 2,
          ratedAt: new Date("2026-12-03T12:00:00Z"),
          createdAt: new Date("2026-12-03T10:00:00Z"),
          googleClickedAt: null,
          formClickedAt: new Date("2026-12-03T12:00:04Z"),
          comment: "Me hicieron esperar",
          member: { name: "Ana Ruiz" },
          visit: null
        }
      ]
    });

    const { items, nextCursor } = await service.listRated("c1");

    expect(listArgs[0]).toMatchObject({
      where: { clinicId: "c1", rating: { not: null }, ratedAt: { not: null } },
      orderBy: [{ ratedAt: "desc" }, { id: "desc" }],
      take: FEEDBACK_PAGE_SIZE + 1
    });
    expect(items).toEqual([
      {
        id: "rf-2",
        memberId: "m2",
        memberName: "Lucía Pérez",
        visitDate: "2026-12-04T09:30:00.000Z",
        rating: 5,
        ratedAt: "2026-12-04T18:00:00.000Z",
        googleClicked: true,
        formClicked: false,
        comment: null
      },
      {
        id: "rf-1",
        memberId: "m1",
        memberName: "Ana Ruiz",
        visitDate: null,
        rating: 2,
        ratedAt: "2026-12-03T12:00:00.000Z",
        googleClicked: false,
        formClicked: true,
        comment: "Me hicieron esperar"
      }
    ]);
    expect(nextCursor).toBeNull();
  });

  it("pages through a long list from the last item shown", async () => {
    const row = (index: number) => ({
      id: `rf-${index}`,
      memberId: "m1",
      rating: 4,
      ratedAt: now,
      createdAt: now,
      googleClickedAt: null,
      formClickedAt: null,
      comment: null,
      member: { name: "Ana Ruiz" },
      visit: null
    });
    const { service, listArgs } = stub({
      rows: Array.from({ length: FEEDBACK_PAGE_SIZE + 1 }, (_, index) => row(index))
    });

    const first = await service.listRated("c1");
    await service.listRated("c1", first.nextCursor ?? undefined);

    expect(first.items).toHaveLength(FEEDBACK_PAGE_SIZE);
    expect(first.nextCursor).toBe(`rf-${FEEDBACK_PAGE_SIZE - 1}`);
    expect(listArgs[1]).toMatchObject({
      cursor: { id: `rf-${FEEDBACK_PAGE_SIZE - 1}` },
      skip: 1
    });
  });
});

describe("ReviewFeedbackService.status (the Opiniones menu entry)", () => {
  const statusFor = (row: Record<string, unknown> | null) => {
    const writes: string[] = [];
    const prisma = {
      clinicNotificationSettings: {
        findUnique: async () => row,
        upsert: async () => (writes.push("upsert"), row),
        create: async () => (writes.push("create"), row)
      }
    };

    return { service: new ReviewFeedbackService(prisma as never), writes };
  };

  it("shows it while the page is on, and keeps it once the page was switched off", async () => {
    expect(
      await statusFor({ ratingPageEnabled: true, ratingPageEnabledAt: now }).service.status("c1")
    ).toEqual({ ratingPageEnabled: true, everEnabled: true });
    expect(
      await statusFor({ ratingPageEnabled: false, ratingPageEnabledAt: now }).service.status("c1")
    ).toEqual({ ratingPageEnabled: false, everEnabled: true });
  });

  it("hides it for a clinic that never switched the page on, and never creates its settings", async () => {
    for (const row of [null, { ratingPageEnabled: false, ratingPageEnabledAt: null }]) {
      const { service, writes } = statusFor(row);

      expect(await service.status("c1")).toEqual({ ratingPageEnabled: false, everEnabled: false });
      expect(writes).toEqual([]);
    }
  });
});

/** The real router and error handler in front of a recording stand-in for the service. */
const serve = async (
  method: "GET" | "POST",
  path: string,
  body?: unknown,
  rateAnswer: unknown = ratingOutcome(5, LINKS)
) => {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const app = express();

  app.use(express.json());
  app.use(
    "/api/v1",
    createReviewFeedbackRouter({
      feedback: {
        view: async (...args: unknown[]) => (calls.push({ method: "view", args }), {}),
        rate: async (...args: unknown[]) => (calls.push({ method: "rate", args }), rateAnswer),
        comment: async (...args: unknown[]) => (
          calls.push({ method: "comment", args }),
          rateAnswer
        ),
        click: async (...args: unknown[]) => void calls.push({ method: "click", args })
      } as never
    })
  );
  app.use(errorHandler);

  const server = app.listen(0);

  try {
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const response = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        // The writes must come through the edge whenever this environment sets its secret.
        ...(config.EDGE_SHARED_SECRET ? { "x-voone-edge": config.EDGE_SHARED_SECRET } : {})
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const text = await response.text();

    return {
      status: response.status,
      cacheControl: response.headers.get("cache-control"),
      body: text ? JSON.parse(text) : null,
      calls
    };
  } finally {
    server.close();
  }
};

describe("the public rating page routes", () => {
  it("serves the page's view uncached", async () => {
    const res = await serve("GET", `/review-feedback/${TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.cacheControl).toBe("no-store");
    expect(res.calls).toEqual([{ method: "view", args: [TOKEN] }]);
  });

  it("answers 404 for a malformed link without looking it up", async () => {
    const res = await serve("GET", "/review-feedback/not-a-token");

    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      code: "REVIEW_FEEDBACK_NOT_FOUND",
      message: "Este enlace no es válido"
    });
    expect(res.calls).toEqual([]);
  });

  it("saves a rating of 1 to 5 stars and answers where they lead", async () => {
    const res = await serve("POST", `/review-feedback/${TOKEN}/rating`, { rating: 5 });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      rating: 5,
      destination: "GOOGLE",
      url: GOOGLE,
      googleUrl: GOOGLE,
      asksComment: false,
      comment: null
    });
    expect(res.calls).toEqual([{ method: "rate", args: [TOKEN, 5] }]);
  });

  it("saves a comment of up to the longest kept, and refuses anything else", async () => {
    const ok = await serve("POST", `/review-feedback/${TOKEN}/comment`, { comment: "Bien" });

    expect(ok.status).toBe(200);
    expect(ok.calls).toEqual([{ method: "comment", args: [TOKEN, "Bien"] }]);

    for (const comment of ["x".repeat(MAX_COMMENT_LENGTH + 1), 5, null]) {
      const res = await serve("POST", `/review-feedback/${TOKEN}/comment`, { comment });

      expect(res.status).toBe(400);
      expect(res.calls).toEqual([]);
    }
  });

  it("refuses anything but a whole number of stars from 1 to 5", async () => {
    for (const rating of [0, 6, 4.5, "5", null]) {
      const res = await serve("POST", `/review-feedback/${TOKEN}/rating`, { rating });

      expect(res.status).toBe(400);
      expect(res.calls).toEqual([]);
    }
  });

  it("records a body-less click on Google or the form", async () => {
    const google = await serve("POST", `/review-feedback/${TOKEN}/click/google`);
    const form = await serve("POST", `/review-feedback/${TOKEN}/click/form`);

    expect([google.status, form.status]).toEqual([204, 204]);
    expect([...google.calls, ...form.calls]).toEqual([
      { method: "click", args: [TOKEN, "GOOGLE"] },
      { method: "click", args: [TOKEN, "FORM"] }
    ]);
  });

  it("answers 404 for a click on anything else", async () => {
    const res = await serve("POST", `/review-feedback/${TOKEN}/click/maps`);

    expect(res.status).toBe(404);
    expect(res.calls).toEqual([]);
  });
});
