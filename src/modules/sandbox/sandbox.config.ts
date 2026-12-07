/** The slice of the app config the sandbox reads, so tests can pass plain values. */
export interface SandboxEnv {
  SANDBOX_ENABLED?: boolean;
  SANDBOX_CLINIC_IDS?: string;
}

export interface SandboxSettings {
  enabled: boolean;
  /** Empty means every clinic; otherwise only these clinic ids may have a twin. */
  allowedClinicIds: string[];
}

/** Read at call time from the config object, so the flag is a runtime setting, not a build one. */
export const sandboxSettings = (env: SandboxEnv): SandboxSettings => ({
  enabled: env.SANDBOX_ENABLED === true,
  allowedClinicIds: (env.SANDBOX_CLINIC_IDS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id.length > 0)
});

/** False unless the flag is on and, when there is an allowlist, the clinic is on it. */
export const sandboxAvailableFor = (settings: SandboxSettings, clinicId: string): boolean =>
  settings.enabled &&
  (settings.allowedClinicIds.length === 0 || settings.allowedClinicIds.includes(clinicId));
