import type { PrismaClient } from "@prisma/client";

import type { CardRef } from "../../wallet/engine/wallet-pass-provider.interface";
import { buildWalletRegistry } from "../../wallet/wallet.composition";

/**
 * Voids one wallet object at its provider. Resolves true when the provider did it, false when no
 * provider is configured for that object (nothing to revoke); a provider failure rejects.
 * The same shape member erasure uses (`MemberDirectoryService`'s `revokeCard`).
 */
export type RevokeWalletObject = (ref: CardRef) => Promise<boolean>;

/**
 * The production revoker: resolves the provider from the wallet registry, as the member
 * erasure route does. The registry is built on the first revoke, once per revoker, so making one
 * costs nothing when no wallet object is ever revoked.
 */
export const createRegistryRevoker = (prisma: PrismaClient): RevokeWalletObject => {
  let registry: ReturnType<typeof buildWalletRegistry> | undefined;

  return async (ref) => {
    registry ??= buildWalletRegistry(prisma);

    const provider = registry.get(ref.provider);

    if (!provider) return false;

    await provider.revokeCard(ref);

    return true;
  };
};
