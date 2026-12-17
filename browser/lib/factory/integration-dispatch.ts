type PhaseDispatchFact = {
  readonly state?: unknown;
  readonly code?: unknown;
  readonly reason?: unknown;
  readonly sessionKey?: unknown;
};

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function integrationDispatchFailure(result: unknown): Error | undefined {
  const outer = record(result);
  const nested = record(outer?.phaseDispatch);
  const fact = nested ?? outer;
  if (!fact || (fact.state !== "failed" && fact.state !== "partial")) return undefined;

  const reason = typeof fact.reason === "string" && fact.reason.trim()
    ? fact.reason.trim()
    : fact.state === "partial"
      ? "Integration dispatch could not be confirmed"
      : "Integration dispatch was refused";
  const code = typeof fact.code === "string" && fact.code.trim()
    ? fact.code.trim()
    : "PHASE_DISPATCH_FAILED";
  return Object.assign(new Error(`${reason} (${code})`), {
    code,
    phaseDispatch: nested ? { ...nested } : { ...fact },
  });
}

export function requireIntegrationDispatchAccepted(
  result: PhaseDispatchFact,
  fallback = "Integration dispatch was not accepted",
): asserts result is PhaseDispatchFact & { state: "accepted"; sessionKey: string } {
  const failure = integrationDispatchFailure(result);
  if (failure) throw failure;
  if (result.state !== "accepted" || typeof result.sessionKey !== "string" || !result.sessionKey) {
    const reason = typeof result.reason === "string" && result.reason.trim()
      ? result.reason.trim()
      : fallback;
    const code = typeof result.code === "string" && result.code.trim()
      ? result.code.trim()
      : "PHASE_DISPATCH_FAILED";
    throw Object.assign(new Error(`${reason} (${code})`), {
      code,
      phaseDispatch: result,
    });
  }
}
