function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readNoCheckoutConfig(raw: unknown): {
  readonly config?: { readonly maxConcurrent: number };
  readonly error?: string;
} {
  if (raw === undefined) return { config: { maxConcurrent: 1 } };
  if (!isRecord(raw)) return { error: "scheduler.noCheckout must be an object" };
  if (Object.keys(raw).some((key) => key !== "maxConcurrent")) {
    return { error: "scheduler.noCheckout contains an unsupported key" };
  }
  const maxConcurrent = raw.maxConcurrent ?? 1;
  if (typeof maxConcurrent !== "number" || !Number.isInteger(maxConcurrent) ||
      maxConcurrent < 0 || maxConcurrent > 32) {
    return { error: "scheduler.noCheckout.maxConcurrent must be a whole number between 0 and 32" };
  }
  return { config: { maxConcurrent } };
}
