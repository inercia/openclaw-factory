/**
 * Versioned, store-level delivery policy.
 *
 * The policy lives in `custom.delivery.*` config keys and is the only
 * authority for review, integration and cleanup behaviour. It is deliberately
 * not a per-board setting: every board, agent and RPC caller that reads the same
 * Factory store resolves the same policy.
 *
 * Missing policy is never permission to merge. The reader distinguishes:
 *
 * - `uninitialized`: no delivery keys at all.
 * - `initialized`: schema version 1, every required key valid, revision current.
 * - `invalid`: keys exist but are partial, contradictory or were torn by a
 *   concurrent write.
 * - `unsupported_version`: a future or unknown schema version, which must be
 *   read as opaque data and never interpreted with version-1 rules.
 *
 * Writes are guarded optimistically. `bd config set` has no compare-and-swap in
 * the pinned CLI, so the store is read before the write, all keys are written in
 * a fixed order with the schema version last, and the result is read back. A
 * concurrent writer is reported as a conflict after the read-back instead of
 * silently winning. This is honest optimistic concurrency, not a fence.
 */

import {
  DELIVERY_POLICY_KEYS,
  DELIVERY_POLICY_PREFIX,
  type DeliveryPolicyConfigKey,
} from "./delivery-keys.ts";
import type { FactoryReadRequest, FactoryReadResult, FactoryWriteResult } from "../store/runner.ts";
import type { FactoryWriteRequest } from "../store/write-commands.ts";
import { normalizeDeliveryAgentId } from "./delivery-agents.ts";

export {
  DELIVERY_POLICY_SCHEMA_VERSION,
  type DeliveryCleanup,
  type DeliveryExecution,
  type DeliveryHandoff,
  type DeliveryIntegrationMode,
  type DeliveryPolicy,
  type DeliveryRequirements,
  type DeliveryReviewer,
  type DeliveryTrigger,
  type EffectiveDeliveryIntegrationMode,
} from "../../shared/delivery-policy.ts";

import {
  DELIVERY_POLICY_SCHEMA_VERSION,
  type DeliveryCleanup,
  type DeliveryExecution,
  type DeliveryHandoff,
  type DeliveryIntegrationMode,
  type DeliveryPolicy,
  type DeliveryRequirements,
  type DeliveryReviewer,
  type DeliveryTrigger,
  type EffectiveDeliveryIntegrationMode,
} from "../../shared/delivery-policy.ts";

export {
  DEFAULT_INTEGRATION_EXECUTION,
  DEFAULT_INTEGRATION_HANDOFF,
  DEFAULT_INTEGRATION_RECOVERY,
  DEFAULT_INTEGRATION_TRIGGER,
  DEFAULT_PULL_REQUEST_MERGE,
  DEFAULT_PULL_REQUEST_METHOD,
  DEFAULT_REVIEW_MAX_ROUNDS,
  DeliveryPolicyValidationError,
  deliveryPolicyRevision,
  isValidTargetBranch,
  parseDeliveryPolicy,
  validateDeliveryPolicy,
  type DeliveryPolicyDiagnostic,
  type DeliveryPolicyInitialized,
  type DeliveryPolicyState,
} from "./delivery-policy-schema.ts";
import {
  DeliveryPolicyValidationError,
  deliveryPolicyRevision,
  parseDeliveryPolicy,
  validateDeliveryPolicy,
  writableDeliveryPolicy,
  type DeliveryPolicyDiagnostic,
  type DeliveryPolicyInitialized,
  type DeliveryPolicyState,
} from "./delivery-policy-schema.ts";
export {
  DELIVERY_REQUIREMENT_KEYS,
  effectiveDeliveryMode,
  readDeliveryIntegrationChoice,
  readDeliveryRequirementOverrides,
  resolveDeliveryRequirements,
  type DeliveryIntegrationChoice,
  type DeliveryRequirementKey,
  type DeliveryRequirementOverrides,
} from "./delivery-policy-requirements.ts";

export interface DeliveryConfigEntry {
  readonly key: DeliveryPolicyConfigKey;
  readonly value: string;
}

/**
 * Every key, in write order: semantic values, revision, schema version last.
 *
 * The schema version is the completion marker for a first write. A failure
 * before it leaves an unversioned partial policy that readers reject; a failure
 * after the revision but before it is impossible because it is last.
 */
export function deliveryPolicyConfigEntries(policy: DeliveryPolicy): readonly DeliveryConfigEntry[] {
  const writable = writableDeliveryPolicy(policy);
  const diagnostics = validateDeliveryPolicy(writable);
  if (diagnostics.length > 0) throw new DeliveryPolicyValidationError(diagnostics);
  const reviewAgent = normalizeDeliveryAgentId(writable.review.agent);
  const integrationAgent = normalizeDeliveryAgentId(writable.integration.agent);
  return [
    { key: DELIVERY_POLICY_KEYS.integrationMode, value: writable.integrationMode },
    { key: DELIVERY_POLICY_KEYS.targetBranch, value: writable.targetBranch },
    { key: DELIVERY_POLICY_KEYS.reviewRequired, value: writable.review.required ? "true" : "false" },
    { key: DELIVERY_POLICY_KEYS.reviewReviewer, value: writable.review.reviewer },
    { key: DELIVERY_POLICY_KEYS.reviewIndependent, value: writable.review.independent ? "true" : "false" },
    { key: DELIVERY_POLICY_KEYS.reviewMaxRounds, value: String(writable.review.maxRounds) },
    ...(reviewAgent ? [{ key: DELIVERY_POLICY_KEYS.reviewAgent, value: reviewAgent }] : []),
    { key: DELIVERY_POLICY_KEYS.pullRequestMerge, value: writable.pullRequest.merge },
    { key: DELIVERY_POLICY_KEYS.pullRequestMethod, value: writable.pullRequest.method },
    { key: DELIVERY_POLICY_KEYS.cleanupAfterIntegration, value: writable.cleanup.afterIntegration },
    { key: DELIVERY_POLICY_KEYS.integrationExecution, value: writable.integration.execution },
    { key: DELIVERY_POLICY_KEYS.integrationTrigger, value: writable.integration.trigger },
    { key: DELIVERY_POLICY_KEYS.integrationHandoff, value: writable.integration.handoff ?? "staged" },
    { key: DELIVERY_POLICY_KEYS.integrationRecovery, value: writable.integration.recovery ?? "agent" },
    ...(integrationAgent ? [{ key: DELIVERY_POLICY_KEYS.integrationAgent, value: integrationAgent }] : []),
    { key: DELIVERY_POLICY_KEYS.revision, value: deliveryPolicyRevision(writable) },
    { key: DELIVERY_POLICY_KEYS.schemaVersion, value: String(DELIVERY_POLICY_SCHEMA_VERSION) },
  ];
}

export interface DeliveryConfigReader {
  read<T = unknown>(
    workspaceId: string,
    request: FactoryReadRequest,
  ): Promise<FactoryReadResult<T>>;
}

export interface DeliveryConfigWriter {
  write(workspaceId: string, request: FactoryWriteRequest): Promise<FactoryWriteResult>;
}

export type DeliveryPolicyReadResult =
  | { readonly ok: true; readonly state: DeliveryPolicyState }
  | {
      readonly ok: false;
      readonly code: "read_failed" | "invalid_output";
      readonly message: string;
      readonly diagnostic?: string;
    };

export function isBusyPolicyRead(result: DeliveryPolicyReadResult): boolean {
  return !result.ok && result.code === "read_failed" &&
    (result.diagnostic === "queue_full" || result.diagnostic === "queue_timeout");
}

function stringMap(value: unknown): Record<string, string> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry !== "string") {
      if (key.startsWith(DELIVERY_POLICY_PREFIX)) return undefined;
      continue;
    }
    result[key] = entry;
  }
  return result;
}

export async function readDeliveryPolicy(
  reader: DeliveryConfigReader,
  workspaceId: string,
): Promise<DeliveryPolicyReadResult> {
  const result = await reader.read<unknown>(workspaceId, { command: "config" });
  if (!result.ok) {
    return {
      ok: false,
      code: "read_failed",
      message: result.error.message,
      diagnostic: result.error.code,
    };
  }
  const values = stringMap(result.value);
  if (!values) {
    return {
      ok: false,
      code: "invalid_output",
      message: "bd config list did not return a flat string map",
    };
  }
  return { ok: true, state: parseDeliveryPolicy(values) };
}

export interface SaveDeliveryPolicyOptions {
  /**
   * Revision observed by the caller, or `null` when initializing a store that
   * has no delivery policy. A mismatched guard writes nothing.
   */
  readonly expectedRevision: string | null;
}

export type DeliveryPolicySaveFailureCode =
  | "read_failed"
  | "invalid_policy"
  | "conflict"
  | "write_failed"
  | "partial_write"
  | "verification_failed";

export type DeliveryPolicySaveResult =
  | {
      readonly ok: true;
      readonly policy: DeliveryPolicy;
      readonly revision: string;
      readonly state: DeliveryPolicyInitialized;
      readonly writtenKeys: readonly DeliveryPolicyConfigKey[];
    }
  | {
      readonly ok: false;
      readonly code: DeliveryPolicySaveFailureCode;
      readonly message: string;
      readonly state?: DeliveryPolicyState;
      readonly writtenKeys?: readonly DeliveryPolicyConfigKey[];
      readonly failedKey?: DeliveryPolicyConfigKey;
      readonly diagnostics?: readonly DeliveryPolicyDiagnostic[];
    };

function guardState(
  state: DeliveryPolicyState,
  expectedRevision: string | null,
): { ok: true } | { ok: false; message: string } {
  if (expectedRevision === null) {
    if (state.status === "uninitialized") return { ok: true };
    return { ok: false, message: "A delivery policy already exists; reload it before saving" };
  }
  if (state.status === "initialized") {
    if (state.revision === expectedRevision) return { ok: true };
    return { ok: false, message: "The delivery policy changed since it was read" };
  }
  if (state.status === "unsupported_version") {
    return {
      ok: false,
      message: `Delivery policy schema version ${state.schemaVersion} is unsupported; repair it explicitly`,
    };
  }
  if (state.status === "invalid") {
    return { ok: false, message: `The delivery policy is invalid (${state.code}); repair it explicitly` };
  }
  return { ok: false, message: "The store has no delivery policy to update" };
}

/**
 * Writes a complete policy with an optimistic revision guard.
 *
 * The pre-read must match `expectedRevision`; after writing, the policy is
 * re-read and its revision must equal the intended one. A concurrent external
 * writer that lands after our write is therefore reported as a conflict rather
 * than silently replaced. Native `bd config set` has no CAS and this path
 * cannot fence a writer that races between our read-back and its own write.
 */
export async function saveDeliveryPolicy(
  parts: { readonly reader: DeliveryConfigReader; readonly writer: DeliveryConfigWriter },
  workspaceId: string,
  policy: DeliveryPolicy,
  options: SaveDeliveryPolicyOptions,
): Promise<DeliveryPolicySaveResult> {
  const nextPolicy = writableDeliveryPolicy(policy);
  const diagnostics = validateDeliveryPolicy(nextPolicy);
  if (diagnostics.length > 0) {
    return {
      ok: false,
      code: "invalid_policy",
      message: "The delivery policy is not valid",
      diagnostics,
    };
  }

  const before = await readDeliveryPolicy(parts.reader, workspaceId);
  if (!before.ok) {
    return { ok: false, code: "read_failed", message: before.message };
  }
  const guard = guardState(before.state, options.expectedRevision);
  if (!guard.ok) {
    return { ok: false, code: "conflict", message: guard.message, state: before.state };
  }

  const entries = deliveryPolicyConfigEntries(nextPolicy);
  const intendedRevision = deliveryPolicyRevision(nextPolicy);
  const writtenKeys: DeliveryPolicyConfigKey[] = [];
  // Omitting an agent key means "inherit". Clear a previously configured key
  // so it cannot keep selecting the old agent after the store value was removed.
  const previousPolicy = before.state.status === "initialized" ? before.state.policy : undefined;
  const staleAgentKeys: DeliveryPolicyConfigKey[] = [];
  if (previousPolicy) {
    if (!normalizeDeliveryAgentId(nextPolicy.review.agent) && normalizeDeliveryAgentId(previousPolicy.review.agent)) {
      staleAgentKeys.push(DELIVERY_POLICY_KEYS.reviewAgent);
    }
    if (!normalizeDeliveryAgentId(nextPolicy.integration.agent) && normalizeDeliveryAgentId(previousPolicy.integration.agent)) {
      staleAgentKeys.push(DELIVERY_POLICY_KEYS.integrationAgent);
    }
  }
  for (const entry of entries) {
    const result = await parts.writer.write(workspaceId, {
      kind: "config",
      action: "set",
      key: entry.key,
      value: entry.value,
    });
    if (!result.ok) {
      return {
        ok: false,
        code: writtenKeys.length > 0 ? "partial_write" : "write_failed",
        message: result.error.message,
        state: before.state,
        writtenKeys,
        failedKey: entry.key,
      };
    }
    writtenKeys.push(entry.key);
  }

  for (const key of staleAgentKeys) {
    const result = await parts.writer.write(workspaceId, { kind: "config", action: "unset", key });
    if (!result.ok) {
      return {
        ok: false,
        code: writtenKeys.length > 0 ? "partial_write" : "write_failed",
        message: result.error.message,
        state: before.state,
        writtenKeys,
        failedKey: key,
      };
    }
    writtenKeys.push(key);
  }

  const after = await readDeliveryPolicy(parts.reader, workspaceId);
  if (!after.ok) {
    return {
      ok: false,
      code: "verification_failed",
      message: `The policy was written but could not be re-read: ${after.message}`,
      writtenKeys,
    };
  }
  if (after.state.status !== "initialized") {
    if (after.state.status === "invalid" && after.state.code === "revision_mismatch") {
      return {
        ok: false,
        code: "conflict",
        message: "The delivery policy changed while this save was in flight",
        state: after.state,
        writtenKeys,
      };
    }
    return {
      ok: false,
      code: "verification_failed",
      message: `The written policy did not read back as initialized (${after.state.status})`,
      state: after.state,
      writtenKeys,
    };
  }
  if (after.state.revision !== intendedRevision) {
    return {
      ok: false,
      code: "conflict",
      message: "The delivery policy changed while this save was in flight",
      state: after.state,
      writtenKeys,
    };
  }
  return {
    ok: true,
    policy: nextPolicy,
    revision: intendedRevision,
    state: after.state,
    writtenKeys,
  };
}
