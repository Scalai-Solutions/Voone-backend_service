-- "Modo prueba": a clinic can have one sandbox twin, a private copy for trying the product.
-- isSandbox marks the twin so every cross-clinic list and aggregate can leave it out;
-- sandboxOfId points at the real clinic (unique: at most one twin) and restricts its deletion;
-- sandboxCopiedFrom records which programme version and template the twin was copied from.

-- AlterTable
ALTER TABLE "Clinic" ADD COLUMN     "isSandbox" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "sandboxCopiedFrom" JSONB,
ADD COLUMN     "sandboxOfId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "Clinic_sandboxOfId_key" ON "Clinic"("sandboxOfId");

-- AddForeignKey
ALTER TABLE "Clinic" ADD CONSTRAINT "Clinic_sandboxOfId_fkey" FOREIGN KEY ("sandboxOfId") REFERENCES "Clinic"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
