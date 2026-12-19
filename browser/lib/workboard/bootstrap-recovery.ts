export const BOOTSTRAP_RECOVERY_TIMEOUT_MS = 30_000;

export type BootstrapRecoveryOptions = {
  timeoutMs?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
  now?: () => number;
  sleep?: (delayMs: number) => Promise<void>;
};

export type BootstrapRecoveryResult<T> =
  | { ok: true; value: T; attempts: number }
  | { ok: false; attempts: number; lastError: unknown };

/**
 * Waits for a committed first-use bootstrap to become visible through the
 * replacement plugin binding. Reads and time are bounded, so a slow reload
 * cannot turn the accepted write into an unbounded polling loop.
 */
export async function recoverBootstrapValue<T>(
  load: () => Promise<T | undefined>,
  options: BootstrapRecoveryOptions = {},
): Promise<BootstrapRecoveryResult<T>> {
  const timeoutMs = Math.max(0, options.timeoutMs ?? BOOTSTRAP_RECOVERY_TIMEOUT_MS);
  const initialDelayMs = Math.max(1, options.initialDelayMs ?? 250);
  const maxDelayMs = Math.max(initialDelayMs, options.maxDelayMs ?? 1_000);
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((delayMs: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, delayMs)));
  const startedAt = now();
  let attempts = 0;
  let lastError: unknown = undefined;

  while (true) {
    attempts += 1;
    try {
      const value = await load();
      if (value !== undefined) return { ok: true, value, attempts };
    } catch (error) {
      lastError = error;
    }

    const remainingMs = timeoutMs - (now() - startedAt);
    if (remainingMs <= 0) return { ok: false, attempts, lastError };
    const delayMs = Math.min(
      remainingMs,
      maxDelayMs,
      initialDelayMs * (2 ** Math.min(attempts - 1, 10)),
    );
    await sleep(delayMs);
  }
}
