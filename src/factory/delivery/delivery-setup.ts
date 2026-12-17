/** Store-wide first-open delivery setup layered over the existing policy module. */

import {
  DEFAULT_INTEGRATION_EXECUTION,
  DEFAULT_INTEGRATION_HANDOFF,
  DEFAULT_INTEGRATION_RECOVERY,
  DEFAULT_INTEGRATION_TRIGGER,
  DEFAULT_PULL_REQUEST_MERGE,
  DEFAULT_PULL_REQUEST_METHOD,
  DEFAULT_REVIEW_MAX_ROUNDS,
  deliveryPolicyConfigEntries,
  deliveryPolicyRevision,
  parseDeliveryPolicy,
  validateDeliveryPolicy,
  type DeliveryPolicy,
} from "./delivery-policy.ts";
import type { FactoryRepository } from "../store/repository.ts";
import type { DeliverySetupState } from "../../shared/delivery-setup.ts";
import { sameStore, type StoreIdentity, type WorkspaceRegistry } from "../store/workspaces.ts";

export type { DeliverySetupState } from "../../shared/delivery-setup.ts";

export const DELIVERY_INITIALIZED_KEY = "custom.delivery.initialized";
export const DELIVERY_REQUIRED_STATUSES = [
  { name: "in_review", category: "wip" },
  { name: "ready_to_integrate", category: "wip" },
] as const;

/**
 * Plugin defaults used only when a store still has missing delivery keys.
 * The integration values reuse the parser's documented defaults so first-open
 * seeding and a missing-key parse can never disagree.
 */
export const DEFAULT_DELIVERY_POLICY_DEFAULTS: DeliveryPolicy = {
  schemaVersion: 2,
  integrationMode: "direct_merge",
  targetBranch: "main",
  review: {
    required: false,
    reviewer: "both",
    independent: false,
    maxRounds: DEFAULT_REVIEW_MAX_ROUNDS,
  },
  integration: {
    execution: DEFAULT_INTEGRATION_EXECUTION,
    trigger: DEFAULT_INTEGRATION_TRIGGER,
    handoff: DEFAULT_INTEGRATION_HANDOFF,
    recovery: DEFAULT_INTEGRATION_RECOVERY,
  },
  pullRequest: {
    merge: DEFAULT_PULL_REQUEST_MERGE,
    method: DEFAULT_PULL_REQUEST_METHOD,
  },
  cleanup: { afterIntegration: "manual" },
};

/** Compatibility alias for callers that named the original first-open constant. */
export const DEFAULT_FIRST_OPEN_POLICY = DEFAULT_DELIVERY_POLICY_DEFAULTS;

export interface DeliverySetupDependencies {
  readonly registry: WorkspaceRegistry;
  readonly repository: FactoryRepository;
}

export class DeliverySetupError extends Error {
  constructor(readonly code: "invalid" | "conflict" | "incompatible" | "busy", message: string) {
    super(message);
    this.name = "DeliverySetupError";
  }
}

const locks = new Map<string, Promise<void>>();

export async function readDeliverySetup(
  dependencies: DeliverySetupDependencies,
  workspaceId: string,
): Promise<DeliverySetupState> {
  const first = await dependencies.registry.verify(workspaceId, dependencies.repository);
  return withStoreLock(first.identity, async () => {
    const verified = await dependencies.registry.verify(workspaceId, dependencies.repository);
    if (!sameStore(first.identity, verified.identity)) {
      throw new DeliverySetupError("conflict", "The Factory store changed while delivery setup was read");
    }
    return readState(dependencies, workspaceId, verified.identity.projectId);
  });
}

export async function saveDeliverySetup(
  dependencies: DeliverySetupDependencies,
  workspaceId: string,
  input: { readonly policy: unknown; readonly expectedRevision?: string | null },
): Promise<DeliverySetupState> {
  const policy = normalizePolicy(input.policy);
  const first = await dependencies.registry.verify(workspaceId, dependencies.repository);
  return withStoreLock(first.identity, async () => {
    const verified = await dependencies.registry.verify(workspaceId, dependencies.repository);
    if (!sameStore(first.identity, verified.identity)) {
      throw new DeliverySetupError("conflict", "The Factory store changed before delivery setup was saved");
    }

    let current = await readState(dependencies, workspaceId, verified.identity.projectId);
    if (current.status === "incompatible") {
      throw new DeliverySetupError("incompatible", current.problems.join("; "));
    }
    if (current.status === "ready") {
      if (!input.expectedRevision || input.expectedRevision !== current.revision) {
        if (samePolicy(current.policy, policy)) return current;
        throw new DeliverySetupError("conflict", "Delivery setup changed after it was opened");
      }
    } else if (input.expectedRevision !== undefined && input.expectedRevision !== current.revision) {
      throw new DeliverySetupError("conflict", "Delivery setup changed after it was opened");
    }

    const config = await readConfig(dependencies, workspaceId);
    const statuses = await readStatuses(dependencies, workspaceId);
    const problems: string[] = [];
    const statusCustom = mergeDeliveryStatuses(config["status.custom"] ?? "", statuses, problems);
    if (problems.length) throw new DeliverySetupError("incompatible", problems.join("; "));

    const phaseOne = Object.fromEntries(deliveryPolicyConfigEntries(policy).map((entry) => [entry.key, entry.value]));
    phaseOne[DELIVERY_INITIALIZED_KEY] = "false";
    phaseOne["status.custom"] = statusCustom;
    const configured = await dependencies.repository.write(workspaceId, {
      kind: "delivery_setup",
      values: phaseOne,
    });
    current = await readState(dependencies, workspaceId, verified.identity.projectId);
    const matches = samePolicy(current.policy, policy) && current.statusCustom === statusCustom;
    if (!configured.ok && !matches) {
      throw new DeliverySetupError("conflict", configured.error.message);
    }
    if (!matches) {
      throw new DeliverySetupError("conflict", "Delivery setup changed concurrently; initialization was not completed");
    }

    const initialized = await dependencies.repository.write(workspaceId, {
      kind: "delivery_setup",
      values: { [DELIVERY_INITIALIZED_KEY]: "true" },
    });
    const final = await readState(dependencies, workspaceId, verified.identity.projectId);
    if (final.status === "ready" && samePolicy(final.policy, policy) && final.statusCustom === statusCustom) {
      return final;
    }
    if (!initialized.ok) {
      throw new DeliverySetupError(
        "conflict",
        `Policy and statuses were saved, but initialization could not be verified; retry the same choices (${initialized.error.message})`,
      );
    }
    throw new DeliverySetupError("conflict", "Delivery initialization changed concurrently or could not be verified");
  });
}

export interface SeedDeliveryDefaultsResult {
  readonly state: DeliverySetupState;
  readonly seeded: boolean;
  readonly reason?: string;
}

/**
 * Fill only missing delivery keys from plugin defaults. Existing store values
 * always win. The two writes mirror delivery.save: policy/status values are
 * verified while initialized is false, then initialized is written last.
 */
export async function seedDeliveryDefaults(
  dependencies: DeliverySetupDependencies,
  workspaceId: string,
  defaults: DeliveryPolicy,
): Promise<SeedDeliveryDefaultsResult> {
  normalizePolicy(defaults);
  const first = await dependencies.registry.verify(workspaceId, dependencies.repository);
  return withStoreLock(first.identity, async () => {
    const verified = await dependencies.registry.verify(workspaceId, dependencies.repository);
    if (!sameStore(first.identity, verified.identity)) {
      return {
        state: await readState(dependencies, workspaceId, verified.identity.projectId),
        seeded: false,
        reason: "delivery defaults not seeded: the Factory store changed during the read",
      };
    }

    const config = await readConfig(dependencies, workspaceId);
    const statuses = await readStatuses(dependencies, workspaceId);
    const statusProblems: string[] = [];
    const statusCustom = mergeDeliveryStatuses(config["status.custom"] ?? "", statuses, statusProblems);
    if (statusProblems.length) {
      return {
        state: await readState(dependencies, workspaceId, verified.identity.projectId),
        seeded: false,
        reason: `delivery defaults not seeded: ${statusProblems.join("; ")}`,
      };
    }

    const defaultsMap = Object.fromEntries(
      deliveryPolicyConfigEntries(defaults).map((entry) => [entry.key, entry.value]),
    );
    const missingEntries: Record<string, string> = {};
    const legacySchema = config["custom.delivery.schema_version"] === "1";
    for (const [key, value] of Object.entries(defaultsMap)) {
      if (
        key !== "custom.delivery.revision" &&
        config[key] === undefined &&
        !(legacySchema && (key === "custom.delivery.review.max_rounds" ||
          key === "custom.delivery.pull_request.merge" ||
          key === "custom.delivery.pull_request.method"))
      ) missingEntries[key] = value;
    }

    const merged = { ...defaultsMap, ...config };
    delete merged["custom.delivery.revision"];
    const policyState = parseDeliveryPolicy(merged);
    if (policyState.status !== "initialized") {
      const details = "diagnostics" in policyState
        ? policyState.diagnostics.map((diagnostic) => diagnostic.message).join("; ")
        : `policy is ${policyState.status}`;
      return {
        state: await readState(dependencies, workspaceId, verified.identity.projectId),
        seeded: false,
        reason: `delivery defaults not seeded: ${details}`,
      };
    }
    const revision = deliveryPolicyRevision(policyState.policy);
    const semanticKeysMissing = Object.keys(missingEntries).some((key) =>
      key !== "custom.delivery.revision" && key !== DELIVERY_INITIALIZED_KEY,
    );
    if (config["custom.delivery.revision"] === undefined) {
      missingEntries["custom.delivery.revision"] = revision;
    } else if (config["custom.delivery.revision"] !== revision) {
      if (semanticKeysMissing) missingEntries["custom.delivery.revision"] = revision;
      else {
        return {
          state: await readState(dependencies, workspaceId, verified.identity.projectId),
          seeded: false,
          reason: "delivery defaults not seeded: stored delivery policy revision does not match its values",
        };
      }
    }

    const initializedRaw = config[DELIVERY_INITIALIZED_KEY];
    if (initializedRaw !== undefined && initializedRaw !== "true" && initializedRaw !== "false") {
      return {
        state: await readState(dependencies, workspaceId, verified.identity.projectId),
        seeded: false,
        reason: "delivery defaults not seeded: custom.delivery.initialized must be true or false",
      };
    }
    const statusMissing = config["status.custom"] !== statusCustom;
    const needsInitialization = initializedRaw !== "true";
    if (!Object.keys(missingEntries).length && !statusMissing && !needsInitialization) {
      return {
        state: await readState(dependencies, workspaceId, verified.identity.projectId),
        seeded: false,
      };
    }

    const phaseOne: Record<string, string> = {
      ...missingEntries,
      [DELIVERY_INITIALIZED_KEY]: "false",
    };
    if (statusMissing) phaseOne["status.custom"] = statusCustom;
    const written = await dependencies.repository.write(workspaceId, {
      kind: "delivery_setup",
      values: phaseOne,
    });
    if (!written.ok) {
      return {
        state: await readState(dependencies, workspaceId, verified.identity.projectId),
        seeded: false,
        reason: `delivery defaults not seeded: ${written.error.message}`,
      };
    }

    const phaseOneState = await readState(dependencies, workspaceId, verified.identity.projectId);
    if (phaseOneState.status !== "setup_required" || phaseOneState.revision !== revision) {
      return {
        state: phaseOneState,
        seeded: false,
        reason: "delivery defaults not seeded: first phase did not verify; initialization remains false",
      };
    }
    const initialized = await dependencies.repository.write(workspaceId, {
      kind: "delivery_setup",
      values: { [DELIVERY_INITIALIZED_KEY]: "true" },
    });
    let final = await readState(dependencies, workspaceId, verified.identity.projectId);
    if (final.status === "ready" && final.revision === revision) {
      return { state: final, seeded: true };
    }
    if (final.initialized) {
      await dependencies.repository.write(workspaceId, {
        kind: "delivery_setup",
        values: { [DELIVERY_INITIALIZED_KEY]: "false" },
      });
      final = await readState(dependencies, workspaceId, verified.identity.projectId);
    }
    return {
      state: final,
      seeded: false,
      reason: initialized.ok
        ? "delivery defaults not seeded: final initialization did not verify"
        : `delivery defaults not seeded: ${initialized.error.message}; initialization could not be verified`,
    };
  });
}

export function mergeDeliveryStatuses(
  raw: string,
  builtInStatuses: readonly string[],
  problems: string[] = [],
): string {
  const definitions = raw.split(",").map((value) => value.trim()).filter(Boolean);
  const names = new Set<string>();
  for (const definition of definitions) {
    const [name, category, extra] = definition.split(":");
    if (!name || extra !== undefined || (category !== undefined && !["active", "wip", "done", "frozen"].includes(category))) {
      problems.push(`invalid existing status definition "${definition}"`);
      continue;
    }
    names.add(name);
    const required = DELIVERY_REQUIRED_STATUSES.find((entry) => entry.name === name);
    if (required && category !== required.category) {
      problems.push(`status ${name} must use category ${required.category}`);
    }
    if (builtInStatuses.includes(name) && category !== undefined) {
      problems.push(`status ${name} already exists as a built-in status`);
    }
  }
  for (const required of DELIVERY_REQUIRED_STATUSES) {
    if (!names.has(required.name)) definitions.push(`${required.name}:${required.category}`);
  }
  return definitions.join(",");
}

async function readState(
  dependencies: DeliverySetupDependencies,
  workspaceId: string,
  projectId: string,
): Promise<DeliverySetupState> {
  const config = await readConfig(dependencies, workspaceId);
  const builtIn = await readStatuses(dependencies, workspaceId);
  const policyState = parseDeliveryPolicy(config);
  const problems: string[] = [];
  const statusCustom = config["status.custom"] ?? "";
  const mergedStatuses = mergeDeliveryStatuses(statusCustom, builtIn, problems);
  const initializedRaw = config[DELIVERY_INITIALIZED_KEY];
  if (initializedRaw !== undefined && initializedRaw !== "true" && initializedRaw !== "false") {
    problems.push("custom.delivery.initialized must be true or false");
  }
  const initialized = initializedRaw === "true";

  if (policyState.status === "uninitialized") {
    if (initialized || statusCustom) problems.push("delivery initialization is inconsistent with an empty policy");
    return {
      workspaceId,
      projectId,
      status: problems.length ? "incompatible" : "setup_required",
      setupReason: problems.length ? undefined : "fresh",
      policy: DEFAULT_FIRST_OPEN_POLICY,
      revision: null,
      initialized: false,
      statusCustom,
      problems,
    };
  }
  if (policyState.status !== "initialized") {
    const details = policyState.diagnostics.map((diagnostic) => diagnostic.message);
    return {
      workspaceId,
      projectId,
      status: "incompatible",
      policy: DEFAULT_FIRST_OPEN_POLICY,
      revision: null,
      initialized,
      statusCustom,
      problems: [...problems, ...details],
      migrationAvailable: false,
    };
  }

  if (initialized && mergedStatuses !== statusCustom) {
    problems.push("required delivery statuses are missing from an initialized store");
  }
  return {
    workspaceId,
    projectId,
    status: problems.length ? "incompatible" : initialized ? "ready" : "setup_required",
    ...(initialized || problems.length ? {} : { setupReason: "adoption" as const }),
    policy: policyState.policy,
    revision: policyState.revision,
    initialized,
    statusCustom,
    problems,
    migrationAvailable: policyState.migrationAvailable,
  };
}

async function readConfig(
  dependencies: DeliverySetupDependencies,
  workspaceId: string,
): Promise<Record<string, string>> {
  const result = await dependencies.repository.read<unknown>(workspaceId, { command: "config" });
  if (!result.ok) {
    if (result.error.code === "queue_full" || result.error.code === "queue_timeout") {
      throw new DeliverySetupError("busy", "The board is busy; retrying");
    }
    throw new DeliverySetupError("conflict", `Delivery config could not be read (${result.error.code})`);
  }
  if (!isRecord(result.value)) throw new DeliverySetupError("conflict", "Delivery config did not return an object");
  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(result.value)) {
    if (typeof value === "string") values[key] = value;
  }
  return values;
}

async function readStatuses(
  dependencies: DeliverySetupDependencies,
  workspaceId: string,
): Promise<readonly string[]> {
  const result = await dependencies.repository.read<unknown>(workspaceId, { command: "statuses" });
  if (!result.ok) {
    if (result.error.code === "queue_full" || result.error.code === "queue_timeout") {
      throw new DeliverySetupError("busy", "The board is busy; retrying");
    }
    throw new DeliverySetupError("conflict", `Delivery statuses could not be read (${result.error.code})`);
  }
  if (!isRecord(result.value) || !Array.isArray(result.value.built_in_statuses)) {
    throw new DeliverySetupError("conflict", "Delivery statuses did not return a valid payload");
  }
  return result.value.built_in_statuses
    .filter(isRecord)
    .map((entry) => entry.name)
    .filter((name): name is string => typeof name === "string" && Boolean(name));
}

function normalizePolicy(value: unknown): DeliveryPolicy {
  if (!isRecord(value)) throw new DeliverySetupError("invalid", "policy must be an object");
  const policy = value as unknown as DeliveryPolicy;
  const diagnostics = validateDeliveryPolicy(policy);
  if (diagnostics.length) throw new DeliverySetupError("invalid", diagnostics.map((entry) => entry.message).join("; "));
  return {
    ...policy,
    schemaVersion: 2,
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

function samePolicy(left: DeliveryPolicy, right: DeliveryPolicy): boolean {
  return deliveryPolicyRevision(left) === deliveryPolicyRevision(right);
}

function identityKey(identity: StoreIdentity): string {
  return `${identity.projectId}:${identity.schemaVersion}:${identity.doltMode}`;
}

async function withStoreLock<T>(identity: StoreIdentity, operation: () => Promise<T>): Promise<T> {
  const key = identityKey(identity);
  const previous = locks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.then(() => current, () => current);
  locks.set(key, tail);
  await previous.catch(() => undefined);
  try {
    return await operation();
  } finally {
    release();
    if (locks.get(key) === tail) locks.delete(key);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
