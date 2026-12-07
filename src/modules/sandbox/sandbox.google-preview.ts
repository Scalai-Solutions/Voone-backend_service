import { config } from "../../config/env";

/**
 * Whether Google is withheld from this clinic: a sandbox while the Google Wallet issuer is in
 * `demo` publishing status.
 *
 * In `demo` only allow-listed Google accounts can add a pass, so a clinic owner trying test mode
 * with their own account could not install one, and the issuer must not collect test classes either.
 * A sandbox then gets neither a Google class nor a Google object (a preview stands in for the
 * card). In `live` it is a clinic like any other. A real clinic is never affected.
 *
 * The ONE rule, used wherever Google is provisioned or issued for a clinic: `issueWalletPasses`
 * (objects, and the class it creates lazily) and the template save (`templates.service`, which
 * creates the class through `WalletPassEngine.createClassForTemplate`). `status` is a parameter
 * only so a test can state the case; callers leave it out and the environment decides.
 */
export const googleIsPreviewOnly = (
  clinic: { isSandbox: boolean },
  status: "demo" | "live" = config.GOOGLE_WALLET_PUBLISHING_STATUS
): boolean => clinic.isSandbox && status === "demo";
