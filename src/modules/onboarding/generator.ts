import { config } from "../../config/env";

/**
 * Which engine produced a programme.
 *
 * "v1" is the original engine (`engine.ts`, 1.x); "v2" is the team's tier algorithm
 * (`tier-generator.ts`, 2.x). A stored programme records its own `engineVersion`, and that tag, not
 * a setting, decides how it is edited, compared and redrafted, so changing the default below never
 * changes a programme that already exists.
 */
export type Generator = "v1" | "v2";

/** What the new generator stamps on the programmes it builds. */
export const ALGORITHM_ENGINE_VERSION = "2.0.0";

/**
 * A programme is new-generator exactly when its tag starts with "2.". Anything else, including no
 * tag, an empty one or a 1.x one (every programme live today), is the old engine, so a missing or
 * odd tag can only ever route to the rules a programme was built under.
 */
export const generatorOf = (program: { engineVersion?: string }): Generator =>
  /^2\./.test(program.engineVersion ?? "") ? "v2" : "v1";

/** The generator a new programme gets when the caller does not say: the old engine unless configured. */
export const defaultGenerator = (
  setting: Generator | undefined = config.ONBOARDING_GENERATOR
): Generator => (setting === "v2" ? "v2" : "v1");
