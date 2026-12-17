import type {
  DeliveryPolicy,
  DeliveryRequirements,
  EffectiveDeliveryIntegrationMode,
} from "../../shared/delivery-policy.ts";

export type DeliveryIntegrationChoice = "merge" | "pull_request" | "none";

export function readDeliveryIntegrationChoice(metadata: unknown): {
  readonly value?: DeliveryIntegrationChoice;
  readonly diagnostic?: string;
} {
  if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) return {};
  const raw = (metadata as Record<string, unknown>)["factory.integration"];
  if (raw === undefined) return {};
  if (raw === "merge" || raw === "pull_request" || raw === "none") return { value: raw };
  return { diagnostic: `factory.integration has unsupported value ${JSON.stringify(raw)}` };
}

/** Resolve a leaf ticket's intent through the one store-policy authority. */
export function effectiveDeliveryMode(
  policy: DeliveryPolicy,
  choice: DeliveryIntegrationChoice | undefined,
): EffectiveDeliveryIntegrationMode {
  if (choice === "merge") return "direct_merge";
  if (choice === "pull_request") return "pull_request";
  if (choice === "none") return "none";
  return policy.integrationMode;
}

export const DELIVERY_REQUIREMENT_KEYS = ["requireVerification", "requireIntegration"] as const;
export type DeliveryRequirementKey = (typeof DELIVERY_REQUIREMENT_KEYS)[number];
export type DeliveryRequirementOverrides = Partial<Record<DeliveryRequirementKey, boolean>>;

export function readDeliveryRequirementOverrides(metadata: unknown): {
  overrides: DeliveryRequirementOverrides;
  diagnostic?: string;
} {
  const overrides: DeliveryRequirementOverrides = {};
  if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) return { overrides };
  for (const key of DELIVERY_REQUIREMENT_KEYS) {
    const value = (metadata as Record<string, unknown>)[`factory.${key}`];
    if (value === undefined) continue;
    if (typeof value !== "boolean") return { overrides, diagnostic: `factory.${key} must be a boolean` };
    overrides[key] = value;
  }
  return { overrides };
}

export function resolveDeliveryRequirements(
  policy: DeliveryPolicy,
  input: {
    readonly choice?: DeliveryIntegrationChoice;
    readonly overrides?: DeliveryRequirementOverrides;
    readonly defaults?: DeliveryRequirementOverrides;
    readonly diagnostic?: string;
  },
): DeliveryRequirements {
  const integration = input.overrides?.requireIntegration ??
    (input.choice === "none" ? false : input.defaults?.requireIntegration ?? true);
  const verification = input.overrides?.requireVerification ??
    input.defaults?.requireVerification ?? true;
  const diagnostic = input.diagnostic ??
    (input.choice === "none" && input.overrides?.requireIntegration === true
      ? "factory.integration=none conflicts with factory.requireIntegration=true"
      : undefined);
  return {
    integration,
    verification,
    review: integration && policy.review.required,
    mode: integration ? effectiveDeliveryMode(policy, input.choice) : "none" as const,
    diagnostic,
  };
}
