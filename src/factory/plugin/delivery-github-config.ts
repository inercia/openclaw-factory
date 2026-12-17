export interface FactoryDeliveryGithubConfig {
  readonly botAllowlist: readonly string[];
  readonly maxCallsPerPass: number;
  readonly delegatedPollIntervalMinutes: number;
}

export function readDeliveryGithubConfig(raw: unknown): {
  config?: FactoryDeliveryGithubConfig;
  error?: string;
} {
  if (raw === undefined) {
    return { config: { botAllowlist: [], maxCallsPerPass: 10, delegatedPollIntervalMinutes: 15 } };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { error: "delivery.github must be an object" };
  }
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "botAllowlist" && key !== "maxCallsPerPass" && key !== "delegatedPollIntervalMinutes") {
      return { error: `delivery.github.${key} is not supported` };
    }
  }
  const input = record.botAllowlist;
  if (input !== undefined && (!Array.isArray(input) ||
      input.some((entry) => typeof entry !== "string" || !entry.trim()))) {
    return { error: "delivery.github.botAllowlist must be an array of non-empty strings" };
  }
  const botAllowlist = Array.isArray(input)
    ? [...new Set(input.map((entry) => entry.trim()))]
    : [];
  const maxCallsPerPass = record.maxCallsPerPass ?? 10;
  if (!Number.isInteger(maxCallsPerPass) || Number(maxCallsPerPass) < 1 || Number(maxCallsPerPass) > 50) {
    return { error: "delivery.github.maxCallsPerPass must be an integer from 1 to 50" };
  }
  const delegatedPollIntervalMinutes = record.delegatedPollIntervalMinutes ?? 15;
  if (!Number.isInteger(delegatedPollIntervalMinutes) ||
      Number(delegatedPollIntervalMinutes) < 1 || Number(delegatedPollIntervalMinutes) > 1440) {
    return { error: "delivery.github.delegatedPollIntervalMinutes must be an integer from 1 to 1440" };
  }
  return {
    config: {
      botAllowlist,
      maxCallsPerPass: Number(maxCallsPerPass),
      delegatedPollIntervalMinutes: Number(delegatedPollIntervalMinutes),
    },
  };
}
