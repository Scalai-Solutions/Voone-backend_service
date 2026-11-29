/**
 * Brings every installed wallet card up to date with the code that is deployed now.
 *
 * Why this exists: an Apple pass is a file on the member's phone and a Google object carries
 * per-member text, so a change to how a card is laid out (the order of its details, a new link)
 * reaches a card only when that member is synced. Saving a clinic's template does it for that clinic;
 * a code change affects every clinic at once and nothing saves a template. This asks for one sync
 * per member, which re-PATCHes the clinic's Google class first and then sends each Apple card the
 * push that makes the phone collect the new pass. Nobody needs to install their card again.
 *
 * Safe to repeat: a sync only writes what the card says. It is done in batches with a pause (see
 * `enqueueInBatches`), because signing a pass is CPU-bound on the process that serves reception.
 *
 *   npm run wallet:refresh-cards                          # every clinic, report only
 *   npm run wallet:refresh-cards -- --apply               # actually sync
 *   npm run wallet:refresh-cards -- --clinic <id> --apply
 *
 * Needs the production environment (database, wallet credentials, queue). Run it where the
 * backend runs, not against a developer's `.env`, or it will sync real members' cards.
 */

import "dotenv/config";

import { prisma } from "../src/infrastructure/database/prisma-client";
import { refreshClinicCards } from "../src/modules/wallet-refresh/clinic-card-refresh";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const clinicFlag = args.indexOf("--clinic");
const onlyClinic = clinicFlag >= 0 ? args[clinicFlag + 1] : undefined;

const main = async (): Promise<void> => {
  const clinics = await prisma.clinic.findMany({
    where: {
      ...(onlyClinic ? { id: onlyClinic } : {}),
      members: { some: { erasedAt: null, walletObjects: { some: {} } } }
    },
    select: {
      id: true,
      name: true,
      _count: {
        select: { members: { where: { erasedAt: null, walletObjects: { some: {} } } } }
      }
    },
    orderBy: { name: "asc" }
  });

  let queued = 0;

  for (const clinic of clinics) {
    const cards = clinic._count.members;

    if (!apply) {
      console.log(`${clinic.name}: ${cards} card${cards === 1 ? "" : "s"} would be synced`);
      continue;
    }

    const count = await refreshClinicCards(clinic.id);

    queued += count;
    console.log(`${clinic.name}: ${count} of ${cards} queued`);
  }

  console.log(
    apply
      ? `Queued ${queued} card${queued === 1 ? "" : "s"} across ${clinics.length} clinic${clinics.length === 1 ? "" : "s"}.`
      : `Dry run: ${clinics.length} clinic${clinics.length === 1 ? "" : "s"}, nothing was written. Re-run with --apply to sync.`
  );
};

main()
  .catch((error: unknown) => {
    console.error("Wallet card refresh failed:", error instanceof Error ? error.name : error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
