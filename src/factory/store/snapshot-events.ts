import type { FactorySnapshotService, SnapshotView } from "./snapshots.ts";

export const FACTORY_SNAPSHOT_CHANGED_EVENT = "snapshot.changed";
export const FACTORY_SNAPSHOT_CHANGED_EVENT_RATE_MS = 1_000;

export interface FactorySnapshotChangeEvent {
  readonly workspaceId: string;
  readonly generation: number;
  readonly capturedAt: string;
}

interface GatewayEvents {
  emit(
    name: string,
    payload: FactorySnapshotChangeEvent,
    options: { readonly scope: "operator.read" },
  ): void;
}

export interface FactorySnapshotChangeEventServiceOptions {
  readonly snapshots: FactorySnapshotService;
  readonly authorized: (workspaceId: string) => Promise<boolean> | boolean;
  readonly rateMs?: number;
  readonly now?: () => number;
}

/** Publishes advisory invalidation hints after a live snapshot reaches the cache. */
export function createFactorySnapshotChangeEventService(
  options: FactorySnapshotChangeEventServiceOptions,
) {
  const rateMs = Math.max(1, options.rateMs ?? FACTORY_SNAPSHOT_CHANGED_EVENT_RATE_MS);
  const now = options.now ?? Date.now;
  const pending = new Map<string, SnapshotView>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const emittedAt = new Map<string, number>();
  const flushing = new Set<string>();
  let detach: (() => void) | undefined;
  let gatewayEvents: GatewayEvents | undefined;
  let stopped = true;

  const schedule = (workspaceId: string): void => {
    if (stopped || timers.has(workspaceId) || flushing.has(workspaceId)) return;
    const elapsed = now() - (emittedAt.get(workspaceId) ?? -rateMs);
    const delay = Math.max(0, rateMs - elapsed);
    const timer = setTimeout(() => void flush(workspaceId), delay);
    timer.unref?.();
    timers.set(workspaceId, timer);
  };

  async function flush(workspaceId: string): Promise<void> {
    timers.delete(workspaceId);
    if (stopped || !gatewayEvents) return;
    const view = pending.get(workspaceId);
    if (!view) return;
    pending.delete(workspaceId);
    flushing.add(workspaceId);
    // Reserve this workspace's rate slot before asynchronous authorization.
    emittedAt.set(workspaceId, now());
    try {
      if (!(await options.authorized(workspaceId))) return;
      if (stopped || !gatewayEvents) return;
      gatewayEvents.emit(
        FACTORY_SNAPSHOT_CHANGED_EVENT,
        {
          workspaceId,
          generation: view.generation,
          capturedAt: view.capturedAt,
        },
        { scope: "operator.read" },
      );
    } catch {
      // Push is advisory. A listener/authorization failure must not disturb publication.
    } finally {
      flushing.delete(workspaceId);
      if (pending.has(workspaceId)) schedule(workspaceId);
    }
  }

  const enqueue = (view: SnapshotView): void => {
    if (stopped || view.source !== "live" || view.health !== "ok") return;
    pending.set(view.workspaceId, view);
    schedule(view.workspaceId);
  };

  return {
    id: "factory-snapshot-events",
    apiVersion: 2 as const,
    start(ctx: { readonly gatewayEvents?: GatewayEvents }) {
      gatewayEvents = ctx.gatewayEvents;
      stopped = false;
      if (!detach) detach = options.snapshots.observe(enqueue);
    },
    async stop() {
      stopped = true;
      detach?.();
      detach = undefined;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      flushing.clear();
      pending.clear();
      gatewayEvents = undefined;
    },
  };
}
