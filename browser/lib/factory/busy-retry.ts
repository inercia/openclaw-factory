export function isFactoryBusy(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const record = error as { code?: unknown; message?: unknown };
  return record.code === "BUSY" || record.message === "The board is busy; retrying";
}

export interface BusyRetryOptions {
  readonly attempts?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly random?: () => number;
  readonly signal?: AbortSignal;
  readonly onRetry?: (attempt: number, error: unknown) => void;
  readonly delay?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
}

const sleep = (milliseconds: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      return;
    }
    const abort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, milliseconds);
    signal?.addEventListener("abort", abort, { once: true });
  });

/** Retry only bounded queue saturation; ordinary failures remain immediate. */
export async function retryFactoryBusy<T>(
  operation: () => Promise<T>,
  options: BusyRetryOptions = {},
): Promise<T> {
  // One guarded retry is enough to recover a transient queue rejection. More
  // attempts would turn a page render problem into sustained read pressure.
  const attempts = Math.max(1, Math.floor(options.attempts ?? 2));
  const base = Math.max(0, options.baseDelayMs ?? 200);
  const maximum = Math.max(base, options.maxDelayMs ?? 1_500);
  const random = options.random ?? Math.random;
  const wait = options.delay ?? sleep;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (!isFactoryBusy(error) || attempt === attempts - 1) throw error;
      options.onRetry?.(attempt + 1, error);
      const exponential = Math.min(maximum, base * 2 ** attempt);
      const jittered = Math.floor(exponential * (0.5 + random() * 0.5));
      await wait(jittered, options.signal);
    }
  }
  throw new Error("Factory busy retry exhausted");
}
