import { WalletProviderType } from "@prisma/client";

import { BaseWalletProvider } from "../../src/wallet/engine/base-wallet-provider";
import type { LoyaltyCard } from "../../src/wallet/engine/loyalty-card";
import type {
  CardRef,
  InstallArtifact,
  IssuedCard,
  ProgramRef,
  ProgramTemplate,
  WalletMerchantLocation,
  WalletMessageInput,
  WalletMessageRef,
  WalletMessageTarget,
  WalletPointsPatch
} from "../../src/wallet/engine/wallet-pass-provider.interface";
import type { WalletSyncRepository } from "../../src/wallet/engine/wallet-sync.repository";

/**
 * Recording wallet providers for the sandbox isolation test (tests/sandbox/isolation.test.ts).
 *
 * The test mocks the LEAF factories (`createAppleWalletProvider`, `createGoogleWalletProvider`,
 * `createAppleRefreshChannel`) to return these, so every construction path in the app gets one:
 * the registry, the sync service the inline queues build, the Apple web-service router and the
 * Google class refresh. Each call records the operation and every id it names, so the test can
 * assert that a sandbox session only ever reached its own template, class, objects and serials.
 *
 * They sit on the real `PrismaWalletSyncRepository` (through the base class), so `WalletClass` and
 * `WalletObject` rows are written exactly as production writes them.
 */
export interface ProviderCall {
  provider: "APPLE" | "GOOGLE" | "APNS";
  op: string;
  /** Every id the call named: template, class, object, serial, member. */
  ids: string[];
}

export const providerCalls: ProviderCall[] = [];

const record = (provider: ProviderCall["provider"], op: string, ids: Array<string | undefined>) => {
  providerCalls.push({ provider, op, ids: ids.filter((id): id is string => Boolean(id)) });
};

const targetId = (target: WalletMessageTarget): string => target.id;

const appleFile = (): InstallArtifact => ({
  kind: "file",
  buffer: Buffer.from("signed"),
  fileName: "card.pkpass",
  contentType: "application/vnd.apple.pkpass"
});

/** The shared Pass Type Identifier: one value for every clinic, twin or not. */
export const FAKE_PASS_TYPE = "pass.test.isolation-shared";

export class RecordingApple extends BaseWalletProvider {
  readonly provider = WalletProviderType.APPLE;

  constructor(repo: WalletSyncRepository) {
    super(repo);
  }

  isConfigured(): boolean {
    return true;
  }

  protected async doProvision(template: ProgramTemplate): Promise<ProgramRef> {
    record("APPLE", "provision", [template.templateId]);

    return { provider: this.provider, externalId: FAKE_PASS_TYPE };
  }

  protected async doIssue(card: LoyaltyCard): Promise<IssuedCard> {
    record("APPLE", "issue", [card.memberId, card.serialNumber]);

    return {
      ref: { provider: this.provider, externalId: card.serialNumber, memberId: card.memberId },
      install: appleFile()
    };
  }

  protected async doSync(ref: CardRef, card: LoyaltyCard): Promise<void> {
    record("APPLE", "sync", [ref.externalId, ref.memberId, card.memberId, card.serialNumber]);
  }

  protected async doRevoke(ref: CardRef): Promise<void> {
    record("APPLE", "revoke", [ref.externalId, ref.memberId]);
  }

  protected async doInstallArtifact(ref: CardRef, card: LoyaltyCard): Promise<InstallArtifact> {
    record("APPLE", "install", [ref.externalId, ref.memberId, card.memberId]);

    return appleFile();
  }
}

export class RecordingGoogle extends BaseWalletProvider {
  readonly provider = WalletProviderType.GOOGLE;

  constructor(repo: WalletSyncRepository) {
    super(repo);
  }

  isConfigured(): boolean {
    return true;
  }

  /** The real adapter's class id carries the template id: that is what makes a twin's class its own. */
  protected async doProvision(template: ProgramTemplate): Promise<ProgramRef> {
    const classId = `issuer.club-${template.templateId}`;

    record("GOOGLE", "provision", [template.templateId, classId]);

    return { provider: this.provider, externalId: classId };
  }

  protected async doIssue(card: LoyaltyCard, program: ProgramRef): Promise<IssuedCard> {
    const objectId = `issuer.member_${card.memberId}`;

    record("GOOGLE", "issue", [card.memberId, program.externalId, objectId]);

    return {
      ref: { provider: this.provider, externalId: objectId, memberId: card.memberId },
      install: { kind: "link", url: `https://pay.google.test/save/${objectId}` }
    };
  }

  protected async doSync(ref: CardRef, card: LoyaltyCard): Promise<void> {
    record("GOOGLE", "sync", [ref.externalId, ref.memberId, card.memberId]);
  }

  protected async doRevoke(ref: CardRef): Promise<void> {
    record("GOOGLE", "revoke", [ref.externalId, ref.memberId]);
  }

  protected async doInstallArtifact(ref: CardRef, card: LoyaltyCard): Promise<InstallArtifact> {
    record("GOOGLE", "install", [ref.externalId, ref.memberId, card.memberId]);

    return { kind: "link", url: `https://pay.google.test/save/${ref.externalId}` };
  }

  protected async doPatchPoints(objectId: string, patch: WalletPointsPatch): Promise<void> {
    void patch;
    record("GOOGLE", "patchPoints", [objectId]);
  }

  protected async doAddObjectMessage(
    objectId: string,
    message: WalletMessageInput
  ): Promise<WalletMessageRef> {
    void message;
    record("GOOGLE", "addObjectMessage", [objectId]);

    return { messageId: `msg-${objectId}-${providerCalls.length}` };
  }

  protected async doAddClassMessage(
    classId: string,
    message: WalletMessageInput
  ): Promise<WalletMessageRef> {
    void message;
    record("GOOGLE", "addClassMessage", [classId]);

    return { messageId: `msg-${classId}-${providerCalls.length}` };
  }

  protected async doRemoveMessage(target: WalletMessageTarget, messageId: string): Promise<void> {
    void messageId;
    record("GOOGLE", "removeMessage", [targetId(target)]);
  }

  protected async doSetLocations(
    classId: string,
    locations: WalletMerchantLocation[]
  ): Promise<void> {
    void locations;
    record("GOOGLE", "setLocations", [classId]);
  }

  /** What `refreshGoogleClasses` calls after a template save. */
  async refreshClass(template: ProgramTemplate, ref: ProgramRef): Promise<void> {
    record("GOOGLE", "refreshClass", [template.templateId, ref.externalId]);
  }
}

/** Stands in for APNs: records which serials a refresh push would have named. */
export class RecordingRefreshChannel {
  async notifyRefresh(refs: CardRef[]): Promise<void> {
    record(
      "APNS",
      "notifyRefresh",
      refs.flatMap((ref) => [ref.externalId, ref.memberId])
    );
  }
}
