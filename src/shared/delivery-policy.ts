/**
 * Delivery policy contract shared by the Gateway and the Control UI.
 *
 * The store-level policy is parsed, validated and written by
 * `src/factory/delivery/delivery-policy.ts`; the browser only needs the resulting shape
 * and the resolved per-ticket requirements. Declaring both here keeps the UI
 * free of the module that owns store access and hashing.
 */

export const DELIVERY_POLICY_SCHEMA_VERSION = 2 as const;

export type DeliveryIntegrationMode = "direct_merge" | "pull_request";
export type DeliveryReviewer = "agent" | "human" | "either" | "both";
export type DeliveryCleanup = "manual" | "automatic";
export type DeliveryExecution = "manual" | "linked_session_prompt";
export type DeliveryTrigger = "explicit" | "automatic";
export type DeliveryHandoff = "staged" | "inline";
export type EffectiveDeliveryIntegrationMode = DeliveryIntegrationMode | "none";

/** The resolved store-level delivery policy, as stored in `custom.delivery.*`. */
export interface DeliveryPolicy {
  readonly schemaVersion: 1 | typeof DELIVERY_POLICY_SCHEMA_VERSION;
  readonly integrationMode: DeliveryIntegrationMode;
  /** Explicit branch name; never inferred from the host or the current branch. */
  readonly targetBranch: string;
  readonly review: {
    readonly required: boolean;
    readonly reviewer: DeliveryReviewer;
    readonly independent: boolean;
    readonly maxRounds: number;
    /** Gateway agent id; absent or empty means the ticket assignee. */
    readonly agent?: string;
  };
  readonly cleanup: {
    readonly afterIntegration: DeliveryCleanup;
  };
  readonly pullRequest: {
    readonly merge: "manual" | "automatic";
    readonly method: "merge" | "squash" | "rebase";
  };
  readonly integration: {
    readonly execution: DeliveryExecution;
    /** Explicit by default; automatic dispatch also needs separate authority. */
    readonly trigger: DeliveryTrigger;
    /** Staged by default; inline skips the wait and dispatches a dedicated integrator. */
    readonly handoff?: DeliveryHandoff;
    readonly recovery?: "agent" | "manual";
    /** Gateway agent id; absent or empty means the ticket assignee. */
    readonly agent?: string;
  };
}

/** One ticket's resolved delivery requirements. */
export interface DeliveryRequirements {
  readonly integration: boolean;
  readonly verification: boolean;
  readonly review: boolean;
  readonly mode: EffectiveDeliveryIntegrationMode;
  readonly diagnostic?: string;
}
