import { createHash } from "node:crypto";

import {
  DELIVERY_POLICY_KEYS,
  DELIVERY_POLICY_KEY_LIST,
  DELIVERY_POLICY_PREFIX,
  type DeliveryPolicyConfigKey,
} from "./delivery-keys.ts";
import { normalizeDeliveryAgentId } from "./delivery-agents.ts";
import {
  DELIVERY_POLICY_SCHEMA_VERSION,
  type DeliveryCleanup,
  type DeliveryExecution,
  type DeliveryHandoff,
  type DeliveryIntegrationMode,
  type DeliveryPolicy,
  type DeliveryReviewer,
  type DeliveryTrigger,
} from "../../shared/delivery-policy.ts";

/**
 * Defaults for the optional integration keys. They must match
 * `DEFAULT_DELIVERY_POLICY_DEFAULTS` in `delivery-setup.ts`, so a store with
 * missing keys parses the same way a first-open seed writes it.
 */
export const DEFAULT_INTEGRATION_EXECUTION: DeliveryExecution = "linked_session_prompt";
export const DEFAULT_INTEGRATION_TRIGGER: DeliveryTrigger = "automatic";
export const DEFAULT_INTEGRATION_HANDOFF: DeliveryHandoff = "staged";
export const DEFAULT_INTEGRATION_RECOVERY: "agent" | "manual" = "agent";
export const DEFAULT_REVIEW_MAX_ROUNDS = 5;
export const DEFAULT_PULL_REQUEST_MERGE: "manual" | "automatic" = "manual";
export const DEFAULT_PULL_REQUEST_METHOD: "merge" | "squash" | "rebase" = "merge";

export function writableDeliveryPolicy(policy: DeliveryPolicy): DeliveryPolicy {
  return {
    ...policy,
    schemaVersion: DELIVERY_POLICY_SCHEMA_VERSION,
    review: {
      ...policy.review,
      reviewer: policy.review.reviewer === "either" ? "both" : policy.review.reviewer,
      maxRounds: policy.review.maxRounds ?? DEFAULT_REVIEW_MAX_ROUNDS,
    },
    pullRequest: {
      merge: policy.pullRequest?.merge ?? DEFAULT_PULL_REQUEST_MERGE,
      method: policy.pullRequest?.method ?? DEFAULT_PULL_REQUEST_METHOD,
    },
  };
}

export interface DeliveryPolicyDiagnostic {
  readonly code:
    | "missing_key"
    | "invalid_value"
    | "invalid_combination"
    | "revision_mismatch"
    | "unversioned"
    | "invalid_version";
  readonly key?: string;
  readonly message: string;
}

export interface DeliveryPolicyInitialized {
  readonly status: "initialized";
  readonly policy: DeliveryPolicy;
  /** Content revision; used as the guard for saves and delivery actions. */
  readonly revision: string;
  /** Revision persisted by a writer, when present. */
  readonly storedRevision?: string;
  /** Keys whose stored value was absent and a documented default applied. */
  readonly defaultsApplied: readonly DeliveryPolicyConfigKey[];
  /** Additive `custom.delivery.*` keys this build does not interpret. */
  readonly unknownKeys: readonly string[];
  /** A supported older schema can be read until an explicit save upgrades it. */
  readonly migrationAvailable: boolean;
}

export type DeliveryPolicyState =
  | { readonly status: "uninitialized"; readonly deliveryKeys: readonly string[] }
  | DeliveryPolicyInitialized
  | {
      readonly status: "invalid";
      readonly code:
        | "unversioned"
        | "invalid_version"
        | "incomplete"
        | "invalid_value"
        | "invalid_combination"
        | "revision_mismatch";
      readonly diagnostics: readonly DeliveryPolicyDiagnostic[];
      readonly deliveryKeys: readonly string[];
      readonly schemaVersion?: string;
    }
  | {
      readonly status: "unsupported_version";
      readonly schemaVersion: string;
      readonly diagnostics: readonly DeliveryPolicyDiagnostic[];
      readonly deliveryKeys: readonly string[];
    };

const REQUIRED_KEYS = [
  DELIVERY_POLICY_KEYS.integrationMode,
  DELIVERY_POLICY_KEYS.targetBranch,
  DELIVERY_POLICY_KEYS.reviewRequired,
  DELIVERY_POLICY_KEYS.reviewReviewer,
  DELIVERY_POLICY_KEYS.reviewIndependent,
  DELIVERY_POLICY_KEYS.cleanupAfterIntegration,
] as const;

const KNOWN_KEYS = new Set<string>(DELIVERY_POLICY_KEY_LIST);

export class DeliveryPolicyValidationError extends Error {
  readonly diagnostics: readonly DeliveryPolicyDiagnostic[];

  constructor(diagnostics: readonly DeliveryPolicyDiagnostic[]) {
    super(diagnostics.map((diagnostic) => diagnostic.message).join("; "));
    this.name = "DeliveryPolicyValidationError";
    this.diagnostics = diagnostics;
  }
}

/** Conservative branch shape; the store and git still make the final decision. */
export function isValidTargetBranch(value: unknown): value is string {
  if (typeof value !== "string" || !value || value.length > 200) return false;
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value)) return false;
  return !(
    value.includes("..") ||
    value.includes("//") ||
    value.includes("@{") ||
    value.endsWith("/") ||
    value.endsWith(".lock")
  );
}

export function deliveryPolicyRevision(policy: DeliveryPolicy): string {
  const reviewAgent = normalizeDeliveryAgentId(policy.review.agent);
  const integrationAgent = normalizeDeliveryAgentId(policy.integration.agent);
  const canonical = [
    `schema_version=${policy.schemaVersion}`,
    `integration_mode=${policy.integrationMode}`,
    `target_branch=${policy.targetBranch}`,
    `review.required=${policy.review.required ? "true" : "false"}`,
    `review.reviewer=${policy.review.reviewer}`,
    `review.independent=${policy.review.independent ? "true" : "false"}`,
    ...(reviewAgent ? [`review.agent=${reviewAgent}`] : []),
    ...(policy.schemaVersion === 2 ? [
      `review.max_rounds=${policy.review.maxRounds}`,
      `pull_request.merge=${policy.pullRequest.merge}`,
      `pull_request.method=${policy.pullRequest.method}`,
    ] : []),
    `cleanup.after_integration=${policy.cleanup.afterIntegration}`,
    `integration.execution=${policy.integration.execution}`,
    `integration.trigger=${policy.integration.trigger}`,
    // Keep existing staged-policy revisions stable across this additive key.
    ...(policy.integration.handoff === "inline" ? ["integration.handoff=inline"] : []),
    ...(policy.integration.recovery === "manual" ? ["integration.recovery=manual"] : []),
    ...(integrationAgent ? [`integration.agent=${integrationAgent}`] : []),
  ].join("\n");
  return `v${policy.schemaVersion}:${createHash("sha256").update(canonical).digest("hex").slice(0, 32)}`;
}

/** Validates a typed policy at runtime; typed callers can still be wrong. */
export function validateDeliveryPolicy(policy: DeliveryPolicy): readonly DeliveryPolicyDiagnostic[] {
  const diagnostics: DeliveryPolicyDiagnostic[] = [];
  const value = policy as unknown as Record<string, unknown>;
  if (value.schemaVersion !== 1 && value.schemaVersion !== DELIVERY_POLICY_SCHEMA_VERSION) {
    diagnostics.push({
      code: "invalid_version",
      key: DELIVERY_POLICY_KEYS.schemaVersion,
      message: `Delivery policy schema version must be 1 or ${DELIVERY_POLICY_SCHEMA_VERSION}`,
    });
  }
  if (policy.integrationMode !== "direct_merge" && policy.integrationMode !== "pull_request") {
    diagnostics.push({
      code: "invalid_value",
      key: DELIVERY_POLICY_KEYS.integrationMode,
      message: "integration_mode must be direct_merge or pull_request",
    });
  }
  if (!isValidTargetBranch(policy.targetBranch)) {
    diagnostics.push({
      code: "invalid_value",
      key: DELIVERY_POLICY_KEYS.targetBranch,
      message: "target_branch is not a valid branch name",
    });
  }
  if (typeof policy.review?.required !== "boolean") {
    diagnostics.push({
      code: "invalid_value",
      key: DELIVERY_POLICY_KEYS.reviewRequired,
      message: "review.required must be a boolean",
    });
  }
  const reviewers = policy.schemaVersion === 1 ? ["agent", "human", "either"] : ["agent", "human", "both"];
  if (!policy.review || !reviewers.includes(policy.review.reviewer)) {
    diagnostics.push({
      code: "invalid_value",
      key: DELIVERY_POLICY_KEYS.reviewReviewer,
      message: policy.schemaVersion === 1
        ? "review.reviewer must be agent, human or either for schema v1"
        : "review.reviewer must be agent, human or both for schema v2",
    });
  }
  if (typeof policy.review?.independent !== "boolean") {
    diagnostics.push({
      code: "invalid_value",
      key: DELIVERY_POLICY_KEYS.reviewIndependent,
      message: "review.independent must be a boolean",
    });
  }
  if ((policy.schemaVersion === 2 || policy.review?.maxRounds !== undefined) &&
      (!Number.isInteger(policy.review?.maxRounds) || policy.review.maxRounds < 1 || policy.review.maxRounds > 20)) {
    diagnostics.push({
      code: "invalid_value",
      key: DELIVERY_POLICY_KEYS.reviewMaxRounds,
      message: "review.maxRounds must be a whole number between 1 and 20",
    });
  }
  if (policy.review?.agent !== undefined && typeof policy.review.agent !== "string") {
    diagnostics.push({
      code: "invalid_value",
      key: DELIVERY_POLICY_KEYS.reviewAgent,
      message: "review.agent must be an agent id, empty, or inherit",
    });
  }
  if (policy.cleanup?.afterIntegration !== "manual" && policy.cleanup?.afterIntegration !== "automatic") {
    diagnostics.push({
      code: "invalid_value",
      key: DELIVERY_POLICY_KEYS.cleanupAfterIntegration,
      message: "cleanup.after_integration must be manual or automatic",
    });
  }
  if (policy.integration?.execution !== "manual" && policy.integration?.execution !== "linked_session_prompt") {
    diagnostics.push({
      code: "invalid_value",
      key: DELIVERY_POLICY_KEYS.integrationExecution,
      message: "integration.execution must be manual or linked_session_prompt",
    });
  }
  if (policy.integration?.trigger !== "explicit" && policy.integration?.trigger !== "automatic") {
    diagnostics.push({
      code: "invalid_value",
      key: DELIVERY_POLICY_KEYS.integrationTrigger,
      message: "integration.trigger must be explicit or automatic",
    });
  }
  if (policy.integration?.recovery !== undefined && policy.integration.recovery !== "agent" && policy.integration.recovery !== "manual") {
    diagnostics.push({ code: "invalid_value", key: DELIVERY_POLICY_KEYS.integrationRecovery, message: "integration.recovery must be agent or manual" });
  }
  if (policy.integration?.handoff !== undefined &&
      policy.integration.handoff !== "staged" && policy.integration.handoff !== "inline") {
    diagnostics.push({
      code: "invalid_value",
      key: DELIVERY_POLICY_KEYS.integrationHandoff,
      message: "integration.handoff must be staged or inline",
    });
  }
  if (policy.integration?.handoff === "inline" && policy.integration.execution !== "linked_session_prompt") {
    diagnostics.push({
      code: "invalid_combination",
      key: DELIVERY_POLICY_KEYS.integrationHandoff,
      message: "Inline handoff requires integration.execution=linked_session_prompt",
    });
  }
  if (policy.integration?.agent !== undefined && typeof policy.integration.agent !== "string") {
    diagnostics.push({
      code: "invalid_value",
      key: DELIVERY_POLICY_KEYS.integrationAgent,
      message: "integration.agent must be an agent id, empty, or inherit",
    });
  }
  if (policy.integration?.handoff === "inline" && policy.review?.required &&
      policy.integration.trigger !== "automatic") {
    diagnostics.push({
      code: "invalid_combination",
      key: DELIVERY_POLICY_KEYS.integrationHandoff,
      message: "Inline handoff with required review requires integration.trigger=automatic",
    });
  }
  if (policy.integration?.trigger === "automatic" && policy.integration?.execution === "manual") {
    diagnostics.push({
      code: "invalid_combination",
      key: DELIVERY_POLICY_KEYS.integrationTrigger,
      message: "An automatic trigger requires linked_session_prompt execution, not manual",
    });
  }
  if ((policy.schemaVersion === 2 || policy.pullRequest?.merge !== undefined) &&
      policy.pullRequest?.merge !== "manual" && policy.pullRequest?.merge !== "automatic") {
    diagnostics.push({
      code: "invalid_value",
      key: DELIVERY_POLICY_KEYS.pullRequestMerge,
      message: "pullRequest.merge must be manual or automatic",
    });
  }
  if ((policy.schemaVersion === 2 || policy.pullRequest?.method !== undefined) &&
      policy.pullRequest?.method !== "merge" && policy.pullRequest?.method !== "squash" && policy.pullRequest?.method !== "rebase") {
    diagnostics.push({
      code: "invalid_value",
      key: DELIVERY_POLICY_KEYS.pullRequestMethod,
      message: "pullRequest.method must be merge, squash or rebase",
    });
  }
  return diagnostics;
}

function invalid(
  code: Extract<DeliveryPolicyState, { status: "invalid" }>["code"],
  diagnostics: readonly DeliveryPolicyDiagnostic[],
  deliveryKeys: readonly string[],
  schemaVersion?: string,
): Extract<DeliveryPolicyState, { status: "invalid" }> {
  return { status: "invalid", code, diagnostics, deliveryKeys, schemaVersion };
}

function readEnum<T extends string>(
  values: Readonly<Record<string, string>>,
  key: string,
  allowed: readonly T[],
  diagnostics: DeliveryPolicyDiagnostic[],
): T | undefined {
  const raw = values[key];
  if (raw === undefined) {
    diagnostics.push({ code: "missing_key", key, message: `${key} is not set` });
    return undefined;
  }
  if (!(allowed as readonly string[]).includes(raw)) {
    diagnostics.push({
      code: "invalid_value",
      key,
      message: `${key} must be one of ${allowed.join(", ")}`,
    });
    return undefined;
  }
  return raw as T;
}

function readBoolean(
  values: Readonly<Record<string, string>>,
  key: string,
  diagnostics: DeliveryPolicyDiagnostic[],
): boolean | undefined {
  const raw = values[key];
  if (raw === undefined) {
    diagnostics.push({ code: "missing_key", key, message: `${key} is not set` });
    return undefined;
  }
  if (raw !== "true" && raw !== "false") {
    diagnostics.push({ code: "invalid_value", key, message: `${key} must be true or false` });
    return undefined;
  }
  return raw === "true";
}

function readWholeNumber(
  values: Readonly<Record<string, string>>,
  key: string,
  minimum: number,
  maximum: number,
  diagnostics: DeliveryPolicyDiagnostic[],
): number | undefined {
  const raw = values[key];
  if (raw === undefined) {
    diagnostics.push({ code: "missing_key", key, message: `${key} is not set` });
    return undefined;
  }
  const value = /^[0-9]+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    diagnostics.push({
      code: "invalid_value",
      key,
      message: `${key} must be a whole number between ${minimum} and ${maximum}`,
    });
    return undefined;
  }
  return value;
}

/** Parses the flat config map returned by `bd config list --json`. */
export function parseDeliveryPolicy(values: Readonly<Record<string, string>>): DeliveryPolicyState {
  const deliveryKeys = Object.keys(values)
    .filter((key) => key.startsWith(DELIVERY_POLICY_PREFIX))
    .sort();
  if (deliveryKeys.length === 0) return { status: "uninitialized", deliveryKeys };

  const rawVersion = values[DELIVERY_POLICY_KEYS.schemaVersion];
  if (rawVersion === undefined) {
    return invalid(
      "unversioned",
      [
        {
          code: "unversioned",
          key: DELIVERY_POLICY_KEYS.schemaVersion,
          message:
            "custom.delivery.* keys exist without custom.delivery.schema_version; refusing to infer a policy",
        },
      ],
      deliveryKeys,
    );
  }
  if (!/^[0-9]+$/.test(rawVersion)) {
    return invalid(
      "invalid_version",
      [
        {
          code: "invalid_version",
          key: DELIVERY_POLICY_KEYS.schemaVersion,
          message: "delivery schema_version is not a non-negative integer",
        },
      ],
      deliveryKeys,
      rawVersion,
    );
  }
  const schemaVersion = Number(rawVersion);
  if (schemaVersion !== 1 && schemaVersion !== DELIVERY_POLICY_SCHEMA_VERSION) {
    return {
      status: "unsupported_version",
      schemaVersion: rawVersion,
      diagnostics: [
        {
          code: "invalid_version",
          key: DELIVERY_POLICY_KEYS.schemaVersion,
          message: `Delivery policy schema version ${rawVersion} is not supported by this build`,
        },
      ],
      deliveryKeys,
    };
  }

  const diagnostics: DeliveryPolicyDiagnostic[] = [];
  const rawIntegrationMode = readEnum<DeliveryIntegrationMode>(
    values,
    DELIVERY_POLICY_KEYS.integrationMode,
    ["direct_merge", "pull_request"],
    diagnostics,
  );
  const rawTargetBranch = values[DELIVERY_POLICY_KEYS.targetBranch];
  if (rawTargetBranch === undefined) {
    diagnostics.push({
      code: "missing_key",
      key: DELIVERY_POLICY_KEYS.targetBranch,
      message: "custom.delivery.target_branch is not set",
    });
  } else if (!isValidTargetBranch(rawTargetBranch)) {
    diagnostics.push({
      code: "invalid_value",
      key: DELIVERY_POLICY_KEYS.targetBranch,
      message: "custom.delivery.target_branch is not a valid branch name",
    });
  }
  const rawReviewRequired = readBoolean(values, DELIVERY_POLICY_KEYS.reviewRequired, diagnostics);
  const rawReviewReviewer = readEnum<DeliveryReviewer>(
    values,
    DELIVERY_POLICY_KEYS.reviewReviewer,
    schemaVersion === 1 ? ["agent", "human", "either"] : ["agent", "human", "both"],
    diagnostics,
  );
  const rawReviewIndependent = readBoolean(values, DELIVERY_POLICY_KEYS.reviewIndependent, diagnostics);
  const rawReviewMaxRounds = schemaVersion === 1
    ? DEFAULT_REVIEW_MAX_ROUNDS
    : readWholeNumber(values, DELIVERY_POLICY_KEYS.reviewMaxRounds, 1, 20, diagnostics) ?? DEFAULT_REVIEW_MAX_ROUNDS;
  const rawPullRequestMerge = schemaVersion === 1
    ? DEFAULT_PULL_REQUEST_MERGE
    : readEnum<"manual" | "automatic">(
      values,
      DELIVERY_POLICY_KEYS.pullRequestMerge,
      ["manual", "automatic"],
      diagnostics,
    ) ?? DEFAULT_PULL_REQUEST_MERGE;
  const rawPullRequestMethod = schemaVersion === 1
    ? DEFAULT_PULL_REQUEST_METHOD
    : readEnum<"merge" | "squash" | "rebase">(
      values,
      DELIVERY_POLICY_KEYS.pullRequestMethod,
      ["merge", "squash", "rebase"],
      diagnostics,
    ) ?? DEFAULT_PULL_REQUEST_METHOD;
  const rawCleanup = readEnum<DeliveryCleanup>(
    values,
    DELIVERY_POLICY_KEYS.cleanupAfterIntegration,
    ["manual", "automatic"],
    diagnostics,
  );

  const rawReviewAgent = normalizeDeliveryAgentId(values[DELIVERY_POLICY_KEYS.reviewAgent]);
  const rawIntegrationAgent = normalizeDeliveryAgentId(values[DELIVERY_POLICY_KEYS.integrationAgent]);

  const defaultsApplied: DeliveryPolicyConfigKey[] = [];
  let rawExecution: DeliveryExecution;
  if (values[DELIVERY_POLICY_KEYS.integrationExecution] === undefined) {
    rawExecution = DEFAULT_INTEGRATION_EXECUTION;
    defaultsApplied.push(DELIVERY_POLICY_KEYS.integrationExecution);
  } else {
    rawExecution =
      readEnum<DeliveryExecution>(
        values,
        DELIVERY_POLICY_KEYS.integrationExecution,
        ["manual", "linked_session_prompt"],
        diagnostics,
      ) ?? DEFAULT_INTEGRATION_EXECUTION;
  }
  let rawTrigger: DeliveryTrigger;
  if (values[DELIVERY_POLICY_KEYS.integrationTrigger] === undefined) {
    rawTrigger = DEFAULT_INTEGRATION_TRIGGER;
    defaultsApplied.push(DELIVERY_POLICY_KEYS.integrationTrigger);
  } else {
    rawTrigger =
      readEnum<DeliveryTrigger>(
        values,
        DELIVERY_POLICY_KEYS.integrationTrigger,
        ["explicit", "automatic"],
        diagnostics,
      ) ?? DEFAULT_INTEGRATION_TRIGGER;
  }
  let rawHandoff: DeliveryHandoff;
  if (values[DELIVERY_POLICY_KEYS.integrationHandoff] === undefined) {
    rawHandoff = DEFAULT_INTEGRATION_HANDOFF;
    defaultsApplied.push(DELIVERY_POLICY_KEYS.integrationHandoff);
  } else {
    rawHandoff =
      readEnum<DeliveryHandoff>(
        values,
        DELIVERY_POLICY_KEYS.integrationHandoff,
        ["staged", "inline"],
        diagnostics,
      ) ?? DEFAULT_INTEGRATION_HANDOFF;
  }

  const rawRecovery = values[DELIVERY_POLICY_KEYS.integrationRecovery] === undefined
    ? DEFAULT_INTEGRATION_RECOVERY
    : readEnum<"agent" | "manual">(values, DELIVERY_POLICY_KEYS.integrationRecovery, ["agent", "manual"], diagnostics) ?? DEFAULT_INTEGRATION_RECOVERY;
  if (values[DELIVERY_POLICY_KEYS.integrationRecovery] === undefined) defaultsApplied.push(DELIVERY_POLICY_KEYS.integrationRecovery);

  const missingRequired = REQUIRED_KEYS.filter((key) => values[key] === undefined);
  if (diagnostics.length > 0 || missingRequired.length > 0) {
    const allDiagnostics = [
      ...diagnostics,
      ...missingRequired
        .filter((key) => !diagnostics.some((diagnostic) => diagnostic.key === key))
        .map<DeliveryPolicyDiagnostic>((key) => ({
          code: "missing_key",
          key,
          message: `${key} is not set`,
        })),
    ];
    const code = allDiagnostics.some((diagnostic) => diagnostic.code !== "missing_key")
      ? "invalid_value"
      : "incomplete";
    return invalid(code, allDiagnostics, deliveryKeys, rawVersion);
  }

  const policy: DeliveryPolicy = {
    schemaVersion,
    integrationMode: rawIntegrationMode!,
    targetBranch: rawTargetBranch!,
    review: {
      required: rawReviewRequired!,
      reviewer: rawReviewReviewer!,
      independent: rawReviewIndependent!,
      maxRounds: rawReviewMaxRounds,
      ...(rawReviewAgent ? { agent: rawReviewAgent } : {}),
    },
    cleanup: { afterIntegration: rawCleanup! },
    pullRequest: { merge: rawPullRequestMerge, method: rawPullRequestMethod },
    integration: {
      execution: rawExecution,
      trigger: rawTrigger,
      handoff: rawHandoff,
      recovery: rawRecovery,
      ...(rawIntegrationAgent ? { agent: rawIntegrationAgent } : {}),
    },
  };

  if (policy.integration.trigger === "automatic" && policy.integration.execution === "manual") {
    return invalid(
      "invalid_combination",
      [
        {
          code: "invalid_combination",
          key: DELIVERY_POLICY_KEYS.integrationTrigger,
          message: "An automatic trigger requires linked_session_prompt execution, not manual",
        },
      ],
      deliveryKeys,
      rawVersion,
    );
  }
  const combinationDiagnostics = validateDeliveryPolicy(policy).filter(
    (diagnostic) => diagnostic.code === "invalid_combination",
  );
  if (combinationDiagnostics.length > 0) {
    return invalid("invalid_combination", combinationDiagnostics, deliveryKeys, rawVersion);
  }

  const revision = deliveryPolicyRevision(policy);
  const storedRevision = values[DELIVERY_POLICY_KEYS.revision];
  if (storedRevision !== undefined && storedRevision !== revision) {
    return invalid(
      "revision_mismatch",
      [
        {
          code: "revision_mismatch",
          key: DELIVERY_POLICY_KEYS.revision,
          message:
            "Stored delivery policy revision does not match its values; the policy may be torn or was edited externally",
        },
      ],
      deliveryKeys,
      rawVersion,
    );
  }

  return {
    status: "initialized",
    policy,
    revision,
    storedRevision,
    defaultsApplied,
    unknownKeys: deliveryKeys.filter((key) => !KNOWN_KEYS.has(key)),
    migrationAvailable: schemaVersion === 1,
  };
}
