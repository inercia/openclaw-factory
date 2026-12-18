export const FACTORY_DEFAULT_WORKSPACE_ID = "default";

export type FactoryStoreBootstrapErrorCode =
  | "bd_missing"
  | "bd_version_unsupported"
  | "dolt_missing"
  | "dolt_version_unsupported"
  | "invalid_destination"
  | "store_invalid"
  | "configuration_unavailable"
  | "configuration_changed"
  | "bootstrap_failed";

export interface FactoryStoreBootstrapError {
  readonly code: FactoryStoreBootstrapErrorCode;
  readonly message: string;
  readonly helpUrl?: string;
}

export type FactoryStoreBootstrapResult =
  | {
      readonly ok: true;
      readonly state: "created" | "adopted" | "configured";
      readonly workspaceId: string;
      readonly boardReadable: true;
    }
  | {
      readonly ok: false;
      readonly error: FactoryStoreBootstrapError;
    };
