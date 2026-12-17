/**
 * Store-level delivery configuration keys.
 *
 * Delivery policy is store truth, not board or file configuration: every board
 * and agent reading the same Factory store resolves the same keys. The namespace
 * stays separate from presentation metadata such as `custom.openclaw.store.*`
 * and `metadata.openclawFactory`, so changing a board name cannot alter delivery.
 *
 * The keys are versioned as a set by `custom.delivery.schema_version`; a reader
 * that does not know the version must refuse to infer a policy instead of
 * falling back to unsafe defaults.
 */

export const DELIVERY_POLICY_PREFIX = "custom.delivery.";

export const DELIVERY_POLICY_KEYS = {
  schemaVersion: "custom.delivery.schema_version",
  initialized: "custom.delivery.initialized",
  integrationMode: "custom.delivery.integration_mode",
  targetBranch: "custom.delivery.target_branch",
  reviewRequired: "custom.delivery.review.required",
  reviewReviewer: "custom.delivery.review.reviewer",
  reviewIndependent: "custom.delivery.review.independent",
  reviewMaxRounds: "custom.delivery.review.max_rounds",
  reviewAgent: "custom.delivery.review.agent",
  pullRequestMerge: "custom.delivery.pull_request.merge",
  pullRequestMethod: "custom.delivery.pull_request.method",
  cleanupAfterIntegration: "custom.delivery.cleanup.after_integration",
  integrationExecution: "custom.delivery.integration.execution",
  integrationTrigger: "custom.delivery.integration.trigger",
  integrationHandoff: "custom.delivery.integration.handoff",
  integrationRecovery: "custom.delivery.integration.recovery",
  integrationAgent: "custom.delivery.integration.agent",
  revision: "custom.delivery.revision",
} as const;

export type DeliveryPolicyConfigKey =
  (typeof DELIVERY_POLICY_KEYS)[keyof typeof DELIVERY_POLICY_KEYS];

/** Every key the plugin may write in this namespace; unknown keys stay untouched. */
export const DELIVERY_POLICY_KEY_LIST = [
  DELIVERY_POLICY_KEYS.schemaVersion,
  DELIVERY_POLICY_KEYS.initialized,
  DELIVERY_POLICY_KEYS.integrationMode,
  DELIVERY_POLICY_KEYS.targetBranch,
  DELIVERY_POLICY_KEYS.reviewRequired,
  DELIVERY_POLICY_KEYS.reviewReviewer,
  DELIVERY_POLICY_KEYS.reviewIndependent,
  DELIVERY_POLICY_KEYS.reviewMaxRounds,
  DELIVERY_POLICY_KEYS.reviewAgent,
  DELIVERY_POLICY_KEYS.pullRequestMerge,
  DELIVERY_POLICY_KEYS.pullRequestMethod,
  DELIVERY_POLICY_KEYS.cleanupAfterIntegration,
  DELIVERY_POLICY_KEYS.integrationExecution,
  DELIVERY_POLICY_KEYS.integrationTrigger,
  DELIVERY_POLICY_KEYS.integrationHandoff,
  DELIVERY_POLICY_KEYS.integrationRecovery,
  DELIVERY_POLICY_KEYS.integrationAgent,
  DELIVERY_POLICY_KEYS.revision,
] as const satisfies readonly DeliveryPolicyConfigKey[];

/** Presentation metadata owned by ob-gqo.1; never read as delivery policy. */
export const STORE_PRESENTATION_PREFIX = "custom.openclaw.store.";

/** Per-ticket delivery evidence metadata key. */
export const DELIVERY_EVIDENCE_METADATA_KEY = "openclawDelivery";
