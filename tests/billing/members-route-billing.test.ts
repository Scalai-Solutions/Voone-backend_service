import type { AddressInfo } from "node:net";

import { PrismaClient } from "@prisma/client";
import express from "express";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// env.ts is parsed on first import and the redemption code needs its secret.
vi.hoisted(() => {
  process.env.CARD_REDEMPTION_SECRET ??= "test-only-redemption-secret-0123456789";
});

// A guard that refuses everything: the route-level wiring is what is under test, the rule has its
// own tests. billing.module is the one place the routes get their guard from.
vi.mock("../../src/routes/v1/billing.module", async () => {
  const { BillingRequiredError } = await import("../../src/modules/billing/billing.errors");

  return {
    billing: {
      guard: {
        assertCanOperate: async () => {
          throw new BillingRequiredError("Pago pendiente.");
        },
        assertCanPublishFirstProgramme: async () => {}
      }
    }
  };
});

import { errorHandler } from "../../src/common/middleware/error-handler";
import { membersRouter } from "../../src/routes/v1/members.route";

const db = new PrismaClient();
const SLUG = "billing-members-route";

const app = express();

app.use(express.json());
app.use("/api/v1", membersRouter);
app.use(errorHandler);

const post = async (path: string, body: unknown) => {
  const server = app.listen(0);

  try {
    const port = (server.address() as AddressInfo).port;
    const response = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    });

    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  } finally {
    server.close();
  }
};

let clinicId: string;

beforeAll(async () => {
  await db.clinic.deleteMany({ where: { slug: SLUG } });
  clinicId = (
    await db.clinic.create({
      data: { slug: SLUG, name: "Members route", addressLine: "Calle 1", pincode: "28001" }
    })
  ).id;
});

afterAll(async () => {
  await db.member.deleteMany({ where: { clinicId } });
  await db.clinic.deleteMany({ where: { slug: SLUG } });
  await db.$disconnect();
});

describe("member creation routes when the clinic's payment is not in order", () => {
  it.each([
    ["real", {}],
    ["test", { isTest: true }]
  ])("refuses a staff-entered %s member with 402 and creates nobody", async (_kind, flag) => {
    const result = await post(`/clinics/${SLUG}/members/pass`, {
      name: "Verónica Navarro Gil",
      email: "veronica@example.test",
      phone: "612345678",
      ...flag
    });

    expect(result.status).toBe(402);
    expect(result.body).toMatchObject({ code: "BILLING_REQUIRED", message: "Pago pendiente." });
    expect(await db.member.count({ where: { clinicId } })).toBe(0);
  });

  it("refuses a QR sign-up of a new person with 402 and creates nobody", async () => {
    const result = await post(`/clinics/${SLUG}/members`, {
      name: "Verónica Navarro Gil",
      phone: "612345678",
      consentMarketing: false,
      consentSource: "staff_entry"
    });

    expect(result.status).toBe(402);
    expect(await db.member.count({ where: { clinicId } })).toBe(0);
  });
});
