import type { PrismaClient } from "@prisma/client";
import { describe, expect, it } from "vitest";

import { MemberDirectoryService } from "../../src/modules/members/member-directory.service";

/** Erases member m-1 against a stub that records which tables were cleared for whom. */
const erase = async (): Promise<string[]> => {
  const deleted: string[] = [];
  const op = (table: string) => ({
    deleteMany: async ({ where }: { where: { memberId: string } }) => {
      deleted.push(`${table}:${where.memberId}`);
      return { count: 1 };
    }
  });
  const prisma = {
    member: {
      findFirst: async () => ({ id: "m-1", walletObjects: [] }),
      updateMany: async () => ({ count: 1 })
    },
    memberBono: op("memberBono"),
    passClaim: op("passClaim"),
    walletObject: op("walletObject"),
    memberWalletMessage: op("memberWalletMessage"),
    reviewFeedback: op("reviewFeedback"),
    $transaction: async (operations: Array<Promise<unknown>>) => Promise.all(operations)
  } as unknown as PrismaClient;

  await new MemberDirectoryService(prisma, () => new Set()).delete({
    clinicId: "c-1",
    memberId: "m-1",
    revokeCard: async () => true
  } as never);

  return deleted;
};

/**
 * Erasure overwrites the member row in place, so the cascades on the member's tables never
 * fire: the last clinic message sent to them, and their rating-page answers, are deleted
 * explicitly.
 */
describe("member erasure", () => {
  it("deletes the member's stored wallet message with the rest of their data", async () => {
    expect(await erase()).toContain("memberWalletMessage:m-1");
  });

  it("deletes the member's ratings from the review request's rating page", async () => {
    expect(await erase()).toContain("reviewFeedback:m-1");
  });
});
