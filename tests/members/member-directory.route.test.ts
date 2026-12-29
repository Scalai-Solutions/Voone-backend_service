import express, { type Express } from "express";
import { describe, expect, it } from "vitest";

import { errorHandler } from "../../src/common/middleware/error-handler";
import { MemberNotFoundError } from "../../src/common/errors/membership.errors";
import type { MemberDirectoryService } from "../../src/modules/members/member-directory.service";
import { createMemberDirectoryRouter } from "../../src/routes/v1/member-directory.route";

const CLINIC = "clinic-1";

const summary = {
  id: "m-1",
  name: "Verónica Navarro",
  identity: "+34612345678",
  email: null,
  templateId: "tpl-1",
  templateName: "AURÉA Clinic Club",
  points: 500,
  moneySpent: 120,
  lastVisitedAt: "2026-09-04T00:00:00.000Z",
  tier: "",
  walletStatus: { apple: "added", google: "unavailable" },
  history: [{ id: "h1", label: "Hydrafacial", points: 120, date: "2026-09-04" }]
};

const buildApp = () => {
  const calls: unknown[] = [];
  const counts: unknown[] = [];

  const directory = {
    list: async (options: unknown) => {
      calls.push(options);

      return [summary];
    },
    count: async (options: unknown) => {
      counts.push(options);

      return 37;
    },
    kindCounts: async () => ({ real: 30, test: 7 }),
    tiers: async (clinicId: string, kind?: string) => {
      calls.push({ tiers: clinicId, kind });

      return [
        { tier: "Bronce", count: 30 },
        { tier: "Oro", count: 7 }
      ];
    },
    get: async (memberId: string, clinicId?: string) => {
      calls.push(clinicId ? { get: memberId, clinicId } : { get: memberId });

      if (memberId !== "m-1") throw new MemberNotFoundError(memberId);

      return summary;
    },
    delete: async (options: unknown) => {
      calls.push({ delete: options });
    },
    update: async (options: unknown) => {
      calls.push({ update: options });

      return summary;
    }
  } as unknown as MemberDirectoryService;

  const app = express();
  // The real app mounts express.json() globally (src/app.ts); a PATCH body needs it.
  app.use(express.json());
  app.use(
    "/api/v1",
    createMemberDirectoryRouter({
      directory,
      clinicIdForSlug: async (slug) => (slug === "aurea" ? CLINIC : null),
      scope: {
        clinicById: async (id) => ({ id, isSandbox: false }),
        clinicOfMember: async () => null
      },
      revokeMemberCard: async () => true,
      syncMemberCard: () => undefined,
      treatmentsFor: async (clinicId) => {
        calls.push({ treatmentsFor: clinicId });

        return [{ id: "t-1", name: "Hydrafacial", priceEuro: 120, points: 120 }];
      }
    })
  );
  app.use(errorHandler);

  return { app, calls, counts };
};

const request = async (app: Express, path: string, init?: RequestInit) => {
  const server = app.listen(0);

  try {
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const response = await fetch(`http://127.0.0.1:${port}${path}`, init);
    const text = await response.text();

    return {
      status: response.status,
      body: text ? JSON.parse(text) : null,
      total: response.headers.get("X-Total-Count"),
      real: response.headers.get("X-Real-Count"),
      test: response.headers.get("X-Test-Count")
    };
  } finally {
    server.close();
  }
};

const get = (app: Express, path: string) => request(app, path);
const del = (app: Express, path: string) => request(app, path, { method: "DELETE" });
const patch = (app: Express, path: string, body: unknown) =>
  request(app, path, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });

describe("GET /members", () => {
  it("requires clinicId, because the staff key cannot identify a clinic", async () => {
    // The decision this protects: the dashboard calls /v1/members with no clinic at all.
    // A backend that obliged would show every clinic the others' member lists — names and
    // phone numbers of people attending a named aesthetic clinic.
    const { app } = buildApp();

    const res = await get(app, "/api/v1/members");

    expect(res.status).toBe(422);
    expect(JSON.stringify(res.body)).toContain("clinicId");
  });

  it("returns the clinic's members", async () => {
    const { app } = buildApp();

    const res = await get(app, `/api/v1/members?clinicId=${CLINIC}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual([summary]);
    expect(res.total).toBe("37");
  });

  it("passes the search term through", async () => {
    const { app, calls } = buildApp();

    await get(app, `/api/v1/members?clinicId=${CLINIC}&q=nav`);

    expect(calls[0]).toMatchObject({ clinicId: CLINIC, query: "nav" });
  });

  it("defaults the page size rather than returning everything", async () => {
    const { app, calls } = buildApp();

    await get(app, `/api/v1/members?clinicId=${CLINIC}`);

    expect(calls[0]).toMatchObject({ limit: 50, offset: 0 });
  });

  it("refuses an unbounded page size", async () => {
    const { app } = buildApp();

    expect((await get(app, `/api/v1/members?clinicId=${CLINIC}&limit=100000`)).status).toBe(422);
  });

  it("refuses a negative offset", async () => {
    const { app } = buildApp();

    expect((await get(app, `/api/v1/members?clinicId=${CLINIC}&offset=-1`)).status).toBe(422);
  });
});

describe("GET /members/:id", () => {
  it("returns the member", async () => {
    const { app } = buildApp();

    const res = await get(app, "/api/v1/members/m-1");

    expect(res.status).toBe(200);
    expect(res.body.id).toBe("m-1");
  });

  it("404s for an unknown or erased member, without echoing the id", async () => {
    const { app } = buildApp();

    const res = await get(app, "/api/v1/members/ghost");

    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).not.toContain("ghost");
  });

  it("does not shadow the literal /members path", async () => {
    // Registered after it, so "/members" is the list rather than a member called
    // "members". Cheap to assert and expensive to discover.
    const { app, calls } = buildApp();

    await get(app, `/api/v1/members?clinicId=${CLINIC}`);

    expect(calls[0]).toMatchObject({ clinicId: CLINIC });
  });
});

describe("GET /clinics/:slug/members", () => {
  it("scopes by the slug the staff session carries, with no query needed", async () => {
    // The shape the dashboard actually reaches for: its Next handler holds the staff key
    // and derives the clinic from the session, and the session carries the slug. In the
    // path, a caller cannot omit it.
    const { app, calls } = buildApp();

    const res = await get(app, "/api/v1/clinics/aurea/members");

    expect(res.status).toBe(200);
    expect(calls[0]).toMatchObject({ clinicId: CLINIC });
  });

  it("404s an unknown slug rather than returning an empty list", async () => {
    // An unknown clinic and a clinic with no members are different things, and
    // conflating them hides a misconfigured dashboard.
    const { app } = buildApp();

    expect((await get(app, "/api/v1/clinics/nope/members")).status).toBe(404);
  });

  it("still honours search and paging", async () => {
    const { app, calls } = buildApp();

    await get(app, "/api/v1/clinics/aurea/members?q=nav&limit=10&offset=5");

    expect(calls[0]).toMatchObject({ query: "nav", limit: 10, offset: 5 });
  });

  it("reports how many members match the search in X-Total-Count, body unchanged", async () => {
    // A screen that pages by number needs the total; existing callers keep reading the array.
    const { app, counts } = buildApp();

    const res = await get(app, "/api/v1/clinics/aurea/members?q=nav&limit=10&offset=10");

    expect(res.status).toBe(200);
    expect(res.body).toEqual([summary]);
    expect(res.total).toBe("37");
    // The count uses the same clinic and search as the page, never the page window.
    expect(counts).toEqual([{ clinicId: CLINIC, query: "nav", kind: "all" }]);
    expect(res.real).toBe("30");
    expect(res.test).toBe("7");
  });

  it("filters the page and the total by the same tier", async () => {
    const { app, calls, counts } = buildApp();

    await get(app, "/api/v1/clinics/aurea/members?tier=Oro&limit=10&offset=0");

    expect(calls[0]).toMatchObject({ clinicId: CLINIC, tier: "Oro", limit: 10, offset: 0 });
    expect(counts).toEqual([{ clinicId: CLINIC, tier: "Oro", kind: "all" }]);
  });
});

describe("GET /clinics/:slug/members/tiers", () => {
  it("lists the clinic's tiers with counts, not a member called 'tiers'", async () => {
    const { app, calls } = buildApp();

    const res = await get(app, "/api/v1/clinics/aurea/members/tiers");

    expect(res.status).toBe(200);
    expect(res.body).toEqual([
      { tier: "Bronce", count: 30 },
      { tier: "Oro", count: 7 }
    ]);
    // Real members only, unless the screen asks for the test ones.
    expect(calls).toEqual([{ tiers: CLINIC, kind: "real" }]);
  });

  it("404s an unknown slug", async () => {
    const { app } = buildApp();

    expect((await get(app, "/api/v1/clinics/nope/members/tiers")).status).toBe(404);
  });
});

describe("GET /clinics/:slug/members/:memberId", () => {
  it("reads one member scoped to the clinic slug", async () => {
    const { app, calls } = buildApp();

    const res = await get(app, "/api/v1/clinics/aurea/members/m-1");

    expect(res.status).toBe(200);
    expect(res.body).toEqual(summary);
    expect(calls[0]).toEqual({ get: "m-1", clinicId: CLINIC });
  });

  it("404s an unknown slug before reading", async () => {
    const { app, calls } = buildApp();

    expect((await get(app, "/api/v1/clinics/nope/members/m-1")).status).toBe(404);
    expect(calls).toHaveLength(0);
  });
});

describe("DELETE /clinics/:slug/members/:memberId", () => {
  it("deletes a member scoped to the clinic slug", async () => {
    const { app, calls } = buildApp();

    const res = await del(app, "/api/v1/clinics/aurea/members/m-1");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "deleted" });
    expect(calls[0]).toMatchObject({
      delete: { clinicId: CLINIC, memberId: "m-1" }
    });
  });

  it("404s an unknown slug before deleting", async () => {
    const { app, calls } = buildApp();

    expect((await del(app, "/api/v1/clinics/nope/members/m-1")).status).toBe(404);
    expect(calls).toHaveLength(0);
  });
});

describe("GET /points/treatments", () => {
  it("requires clinicId too", async () => {
    const { app } = buildApp();

    expect((await get(app, "/api/v1/points/treatments")).status).toBe(422);
  });

  it("returns the clinic's treatments in the shape the scan flow expects", async () => {
    const { app } = buildApp();

    const res = await get(app, `/api/v1/points/treatments?clinicId=${CLINIC}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual([{ id: "t-1", name: "Hydrafacial", priceEuro: 120, points: 120 }]);
  });
});

describe("PATCH /clinics/:slug/members/:memberId", () => {
  it("edits a member through the directory service, scoped to the slug", async () => {
    const { app, calls } = buildApp();

    const response = await patch(app, "/api/v1/clinics/aurea/members/m-1", {
      name: "Verónica Navarro Ruiz"
    });

    expect(response.status).toBe(200);
    expect(calls).toContainEqual({
      update: {
        clinicId: CLINIC,
        memberId: "m-1",
        patch: { name: "Verónica Navarro Ruiz" },
        syncMemberCard: expect.any(Function)
      }
    });
  });

  it("404s an unknown slug and 422s a patch with nothing to change", async () => {
    const { app } = buildApp();

    expect((await patch(app, "/api/v1/clinics/other/members/m-1", { name: "N" })).status).toBe(404);
    expect((await patch(app, "/api/v1/clinics/aurea/members/m-1", {})).status).toBe(422);
  });
});
