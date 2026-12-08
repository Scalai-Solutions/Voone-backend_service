import { WalletProviderType } from "@prisma/client";

import { WalletPassDataError } from "../../common/errors/wallet.errors";
import { config } from "../../config/env";
import type {
  ClinicTemplateWithRelations,
  WalletClassSyncResult
} from "../../modules/templates/templates.repository";
import { WalletPlatform, getPassBuilder } from "../wallet.factory";
import { loyaltyCardSchema } from "./loyalty-card";
import { programTemplateFor } from "./program-template";
import { BuiltPass } from "./pass-builder.interface";
import type {
  WalletMerchantLocation,
  WalletMessageInput,
  WalletMessageRef,
  WalletMessageTarget,
  WalletPassProvider,
  WalletPointsPatch
} from "./wallet-pass-provider.interface";
import { WalletProviderRegistry } from "./wallet-provider.registry";

/**
 * Provider-independent orchestration.
 *
 * The two halves here are deliberately different shapes, because the providers are:
 * Google's classes live on Google's servers and are created once per clinic template,
 * while an Apple pass is a signed file built per member. Both sit behind this engine so
 * callers do not reach for a vendor SDK directly.
 */
export class WalletPassEngine {
  constructor(private readonly registry = new WalletProviderRegistry()) {}

  /**
   * `withholdGoogle` leaves Google out for a sandbox in `demo` publishing status (see
   * `googleIsPreviewOnly`): the other providers still get their class.
   */
  async createClassForTemplate(
    template: ClinicTemplateWithRelations,
    options: { withholdGoogle?: boolean } = {}
  ): Promise<WalletClassSyncResult[]> {
    const program = programTemplateFor(template, config.FRONTEND_URL);
    const providers = this.registry
      .enabled()
      .filter(
        (provider) => !(options.withholdGoogle && provider.provider === WalletProviderType.GOOGLE)
      );

    const refs = await Promise.all(providers.map((provider) => provider.provisionProgram(program)));

    return refs.map((ref) => ({ provider: ref.provider, externalClassId: ref.externalId }));
  }

  /** Validate the data, then delegate to the platform's builder. */
  async createPass(platform: WalletPlatform, data: unknown): Promise<BuiltPass> {
    const parsed = loyaltyCardSchema.safeParse(data);

    if (!parsed.success) {
      const details = parsed.error.issues
        .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
        .join("; ");

      throw new WalletPassDataError(`Invalid loyalty pass data: ${details}`);
    }

    return getPassBuilder(platform).build(parsed.data);
  }

  updatePass(): never {
    throw new Error("Not implemented");
  }

  deletePass(): never {
    throw new Error("Not implemented");
  }

  patchPoints(objectId: string, patch: WalletPointsPatch): Promise<void> {
    return this.google().patchPoints(objectId, patch);
  }

  addObjectMessage(objectId: string, message: WalletMessageInput): Promise<WalletMessageRef> {
    return this.google().addObjectMessage(objectId, message);
  }

  addClassMessage(classId: string, message: WalletMessageInput): Promise<WalletMessageRef> {
    return this.google().addClassMessage(classId, message);
  }

  removeMessage(target: WalletMessageTarget, messageId: string): Promise<void> {
    return this.google().removeMessage(target, messageId);
  }

  setLocations(classId: string, locations: WalletMerchantLocation[]): Promise<void> {
    return this.google().setLocations(classId, locations);
  }

  private google(): WalletPassProvider & {
    patchPoints(objectId: string, patch: WalletPointsPatch): Promise<void>;
    addObjectMessage(objectId: string, message: WalletMessageInput): Promise<WalletMessageRef>;
    addClassMessage(classId: string, message: WalletMessageInput): Promise<WalletMessageRef>;
    removeMessage(target: WalletMessageTarget, messageId: string): Promise<void>;
    setLocations(classId: string, locations: WalletMerchantLocation[]): Promise<void>;
  } {
    const provider = this.registry.get(WalletProviderType.GOOGLE);

    if (!provider) {
      throw new WalletPassDataError("Google Wallet provider is not configured");
    }

    if (
      !provider.patchPoints ||
      !provider.addObjectMessage ||
      !provider.addClassMessage ||
      !provider.removeMessage ||
      !provider.setLocations
    ) {
      throw new WalletPassDataError("Google Wallet provider does not support notifications");
    }

    return provider as WalletPassProvider & {
      patchPoints(objectId: string, patch: WalletPointsPatch): Promise<void>;
      addObjectMessage(objectId: string, message: WalletMessageInput): Promise<WalletMessageRef>;
      addClassMessage(classId: string, message: WalletMessageInput): Promise<WalletMessageRef>;
      removeMessage(target: WalletMessageTarget, messageId: string): Promise<void>;
      setLocations(classId: string, locations: WalletMerchantLocation[]): Promise<void>;
    };
  }
}

export const walletPassEngine = new WalletPassEngine();
