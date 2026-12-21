export const BD_INSTALL_URL = "https://github.com/steveyegge/beads#installation";
export const BD_PINNED_INSTALL_URL = "https://github.com/steveyegge/beads/releases/tag/v1.3.4";
export const DOLT_INSTALL_URL = "https://docs.dolthub.com/introduction/installation";

export type FactoryStartupPreflightErrorCode =
  | "bd_missing"
  | "bd_unavailable"
  | "bd_version_unsupported"
  | "dolt_missing"
  | "dolt_version_unsupported"
  | "dolt_unreachable"
  | "store_invalid"
  | "preflight_unavailable";

export interface FactoryStartupPreflightError {
  readonly code: FactoryStartupPreflightErrorCode;
  readonly message: string;
  readonly helpUrl?: string;
  readonly detectedVersion?: string;
  readonly requiredVersion?: string;
}

export type FactoryStartupPreflightResult =
  | {
      readonly ok: true;
      readonly workspaceId: string;
      readonly checkedAt: string;
      readonly cached: boolean;
      readonly bdVersion: string;
      readonly doltVersion: string;
    }
  | {
      readonly ok: false;
      readonly workspaceId: string;
      readonly checkedAt: string;
      readonly error: FactoryStartupPreflightError;
    };
