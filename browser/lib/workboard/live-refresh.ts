import { normalizeFactoryChange } from "./change-payload.ts";
import { refreshFactory, shouldDeferFactoryLiveRefresh } from "./loading.ts";
import {
  getFactoryRuntime,
  getFactoryState,
  hasCurrentFactoryCards,
  type FactoryHost,
  type FactoryClientContext,
} from "./runtime.ts";

const FACTORY_LIVE_REFRESH_RETRY_MS = 1000;

function documentHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

function browserOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

function clearRetry(host: FactoryHost): void {
  const runtime = getFactoryRuntime(host);
  if (runtime.liveRefreshRetryTimer) {
    clearTimeout(runtime.liveRefreshRetryTimer);
    delete runtime.liveRefreshRetryTimer;
  }
}

function clearPeriodicRefresh(host: FactoryHost): void {
  const runtime = getFactoryRuntime(host);
  if (runtime.liveRefreshPollTimer) {
    clearTimeout(runtime.liveRefreshPollTimer);
    delete runtime.liveRefreshPollTimer;
  }
}

function schedulePeriodicRefresh(host: FactoryHost): void {
  const runtime = getFactoryRuntime(host);
  const entry = runtime.liveRefreshEntry;
  const interval = entry?.pollIntervalMs;
  if (
    !entry?.client ||
    !interval ||
    !Number.isFinite(interval) ||
    interval <= 0 ||
    documentHidden() ||
    browserOffline() ||
    runtime.liveRefreshPending ||
    runtime.liveRefreshPromise ||
    runtime.liveRefreshRetryTimer
  ) {
    clearPeriodicRefresh(host);
    return;
  }
  if (runtime.liveRefreshPollTimer) {
    return;
  }
  runtime.liveRefreshPollTimer = setTimeout(() => {
    delete runtime.liveRefreshPollTimer;
    if (documentHidden() || browserOffline()) return;
    runtime.liveRefreshPending = true;
    void runPendingRefresh(host);
  }, interval);
  runtime.liveRefreshPollTimer.unref?.();
}

function scheduleRetry(host: FactoryHost): void {
  const runtime = getFactoryRuntime(host);
  if (runtime.liveRefreshRetryTimer) {
    return;
  }
  runtime.liveRefreshRetryTimer = setTimeout(() => {
    delete runtime.liveRefreshRetryTimer;
    void runPendingRefresh(host);
  }, FACTORY_LIVE_REFRESH_RETRY_MS);
}

async function runPendingRefresh(host: FactoryHost): Promise<void> {
  const runtime = getFactoryRuntime(host);
  if (runtime.liveRefreshPromise) {
    return await runtime.liveRefreshPromise;
  }
  const promise = (async () => {
    while (runtime.liveRefreshPending) {
      const entry = runtime.liveRefreshEntry;
      const state = getFactoryState(host);
      if (
        !entry?.client ||
        documentHidden() ||
        browserOffline() ||
        (!entry.refresh && shouldDeferFactoryLiveRefresh(state)) ||
        entry.shouldDefer?.()
      ) {
        clearPeriodicRefresh(host);
        return;
      }
      runtime.liveRefreshPending = false;
      const refreshed = await (entry.refresh?.() ??
        refreshFactory({
          host,
          client: entry.client,
          source: "live",
        }));
      if (!runtime.liveRefreshEntry) {
        return;
      }
      if (!refreshed) {
        runtime.liveRefreshPending = true;
        scheduleRetry(host);
        return;
      }
    }
  })();
  runtime.liveRefreshPromise = promise;
  try {
    await promise;
  } finally {
    if (runtime.liveRefreshPromise === promise) {
      delete runtime.liveRefreshPromise;
    }
    const state = getFactoryState(host);
    if (
      runtime.liveRefreshPending &&
      !runtime.liveRefreshRetryTimer &&
      runtime.liveRefreshEntry?.client &&
      !documentHidden() &&
      !browserOffline() &&
      !runtime.liveRefreshEntry.shouldDefer?.() &&
      (runtime.liveRefreshEntry.refresh || !shouldDeferFactoryLiveRefresh(state))
    ) {
      void runPendingRefresh(host);
    } else {
      schedulePeriodicRefresh(host);
    }
  }
}

export function configureFactoryLiveRefresh(
  params: FactoryClientContext & {
    pollIntervalMs?: number;
    refresh?: () => Promise<boolean>;
    shouldDefer?: () => boolean;
  },
): boolean {
  const runtime = getFactoryRuntime(params.host);
  const requiresCanonicalReload = Boolean(
    params.client && runtime.liveRefreshEntry?.client !== params.client,
  );
  const periodicChanged =
    runtime.liveRefreshEntry?.client !== params.client ||
    runtime.liveRefreshEntry?.pollIntervalMs !== params.pollIntervalMs;
  runtime.liveRefreshEntry = {
    client: params.client,
    pollIntervalMs: params.pollIntervalMs,
    refresh: params.refresh,
    shouldDefer: params.shouldDefer,
  };
  if (periodicChanged) {
    clearPeriodicRefresh(params.host);
  }
  if (runtime.liveRefreshPending && !runtime.liveRefreshRetryTimer) {
    void runPendingRefresh(params.host);
  } else {
    schedulePeriodicRefresh(params.host);
  }
  return requiresCanonicalReload;
}

export function handleFactoryChanged(host: FactoryHost, payload: unknown): boolean {
  const change = normalizeFactoryChange(payload);
  if (!change) {
    return false;
  }
  const runtime = getFactoryRuntime(host);
  if (!runtime.liveRefreshEntry?.refresh && hasCurrentFactoryCards(host, payload)) {
    return false;
  }
  const previous = runtime.liveLastChange;
  if (previous?.epoch === change.epoch && change.revision <= previous.revision) {
    return false;
  }
  runtime.liveLastChange = change;
  queueFactoryLiveRefresh(host);
  return true;
}

export function queueFactoryLiveRefresh(host: FactoryHost): void {
  const runtime = getFactoryRuntime(host);
  runtime.liveRefreshPending = true;
  clearRetry(host);
  clearPeriodicRefresh(host);
  void runPendingRefresh(host);
}

export function resumeFactoryLiveRefresh(host: FactoryHost): void {
  const runtime = getFactoryRuntime(host);
  if (documentHidden() || browserOffline()) {
    clearPeriodicRefresh(host);
    return;
  }
  if (runtime.liveRefreshPending && !runtime.liveRefreshRetryTimer) {
    void runPendingRefresh(host);
  } else {
    schedulePeriodicRefresh(host);
  }
}
