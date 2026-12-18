import { createFactorySnapshotChangeEventService } from "../store/snapshot-events.ts";
import { createFactoryDeferWakeService } from "../delivery/defer-wake.ts";
import {
  reconcileFactorySchedulerAutomation,
} from "../scheduler/scheduler-automation-declare.ts";
import type { FactoryViewerAuthorizer } from "../gateway/register.ts";
import type { FactoryOutboxRepository } from "../store/outbox.ts";
import type { FactoryRepository } from "../store/repository.ts";
import type { FactorySnapshotService } from "../store/snapshots.ts";
import type { SnapshotStoreChangeSignal } from "../store/store-signal.ts";
import type { FactoryJournalWatchService } from "../store/events-watch.ts";
import type { WorkspaceRegistry } from "../store/workspaces.ts";
import type { FactoryStoreClient } from "../store/store-client.ts";
import type { HttpStoreClient } from "../store/http-store.ts";
import type { EndpointAllocator, EndpointIdentity } from "../store/endpoint-allocator.ts";
import type { ServeServerSupervisor } from "../store/serve-server.ts";
import type { DoltServerSupervisor } from "../store/dolt-server.ts";
import type { FactoryPluginConfig } from "./config.ts";
import type { FactoryPluginHost } from "./host.ts";
import { readLiveAutoWake } from "./config.ts";
import {
  resolveServiceCron,
  schedulerAutomationOptions,
  type createSchedulerControl,
} from "./scheduler-composition.ts";
import { resolveFactoryPluginRoot } from "./artifact-revision.ts";
import type { NativePrAutomationCoordinator } from "../delivery/native-pr-automations.ts";

export interface FactoryPluginLifecycle {
  readonly start: (workspaceId?: string) => Promise<void>;
  readonly stop: () => Promise<void>;
  readonly nativePrAutomations?: NativePrAutomationCoordinator;
}

export function registerFactoryLifecycle(input: {
  readonly api: FactoryPluginHost;
  readonly config: FactoryPluginConfig;
  readonly registry: WorkspaceRegistry;
  readonly doltServers: ReadonlyMap<string, DoltServerSupervisor>;
  readonly serveServers: ReadonlyMap<string, ServeServerSupervisor>;
  readonly provisionServe: (workspaceId: string) => Promise<ServeServerSupervisor | undefined>;
  readonly allocator?: EndpointAllocator;
  readonly endpointIdentities: ReadonlyMap<string, EndpointIdentity>;
  readonly httpReadClient?: HttpStoreClient;
  readonly snapshots: FactorySnapshotService;
  readonly authorizer: FactoryViewerAuthorizer;
  readonly schedulerControl: ReturnType<typeof createSchedulerControl>;
  readonly repository: FactoryRepository;
  readonly getDiscoveryRefresh: () => Promise<void> | undefined;
  readonly stopJournalWatch: () => void;
  readonly journalWatch?: FactoryJournalWatchService;
  readonly stopChanges: () => void;
  readonly changes: SnapshotStoreChangeSignal;
  readonly outbox?: FactoryOutboxRepository;
  readonly client: FactoryStoreClient;
  readonly endpointErrors: Map<string, string>;
  readonly isCurrent: () => boolean;
  readonly retire: () => void;
  readonly activate: () => void;
}): FactoryPluginLifecycle {
  const {
    api, config, registry, doltServers, serveServers, provisionServe, allocator,
    endpointIdentities, httpReadClient, snapshots, authorizer, schedulerControl,
    repository, getDiscoveryRefresh, stopJournalWatch, journalWatch, stopChanges, changes, outbox, client,
    endpointErrors, isCurrent, retire,
  } = input;
  if (typeof api.registerService === "function") {
    api.registerService(createFactorySnapshotChangeEventService({
      snapshots,
      authorized: async (workspaceId) => {
        const allowed = await authorizer.allowedWorkspaces({ scopes: ["operator.read"] });
        return allowed.includes(workspaceId);
      },
    }));
  }

  let startManagedTransport: (workspaceId?: string) => Promise<void> = async () => undefined;
  if (typeof api.registerService === "function") {
    const pluginRoot = resolveFactoryPluginRoot(api);
    api.registerService({
      id: "factory-scheduler",
      apiVersion: 2,
      reload: { configPrefixes: ["plugins.entries.factory.config"] },
      start: async (ctx) => {
        if (schedulerControl) {
          if (await schedulerControl.startService(ctx)) {
            input.activate();
            void startManagedTransport();
          }
          return;
        } else {
          await reconcileFactorySchedulerAutomation({
            cron: resolveServiceCron(ctx),
            options: schedulerAutomationOptions(api, {
              enabled: config.scheduler?.enabled === true,
              config: config.scheduler,
              sessions: config.sessions,
              workspaceIds: registry.ids(),
              pluginRoot,
            }),
          });
        }
        input.activate();
        void startManagedTransport();
      },
      stop: () => schedulerControl?.stopService() ?? Promise.resolve(),
    });
  } else if (config.scheduler?.enabled === true) {
    api.logger.warn(
      "factory: this host cannot register background services; automatic scheduling stays browser-owned",
    );
  }

  // Dated defers are a store-maintenance concern, not scheduler work. Register
  // this service even when scheduling is disabled or the auto-wake switch is
  // currently off, so a live settings change can take effect on the next tick.
  const deferWake = createFactoryDeferWakeService({
    config: config.deferrals,
    workspaceIds: registry.ids(),
    canWrite: (workspaceId) => Boolean(
      config.writes?.enabled &&
      ((config.writes.workspaces.includes("*") && registry.configuredIds().includes(workspaceId)) ||
        config.writes.workspaces.includes(workspaceId)),
    ),
    readSnapshot: (workspaceId) => snapshots.refresh(workspaceId),
    write: (workspaceId, request) => repository.write(workspaceId, request),
    enabled: () => readLiveAutoWake(api.runtime, config.deferrals),
    log: (level, message) => api.logger[level](message),
  });
  if (typeof api.registerService === "function") {
    api.registerService(deferWake.registration);
  } else {
    api.logger.warn(
      "factory: this host cannot register background services; dated deferrals will not auto-wake",
    );
  }

  let stopped: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    stopped ??= (async () => {
      retire();
      await getDiscoveryRefresh();
      stopJournalWatch();
      await journalWatch?.stop();
      stopChanges();
      changes.close();
      await deferWake.stopService();
      await snapshots.stop();
      await outbox?.close();
      await client.close?.();
      // Stop servers last: every read must be finished before the store closes,
      // and the HTTP front end before the database it talks to.
      // Reload retires this registration, not an existing bd serve process.
      // The replacement runtime adopts the identity-checked endpoint.
      for (const server of serveServers.values()) server.dispose();
      // Plugin config reloads replace this runtime without replacing the
      // independently running databases. Detach supervision and let the next
      // generation adopt the persisted pid/port. Stopping here both discards the
      // endpoint and turns a temporary bd prerequisite failure into a Dolt
      // outage.
      for (const server of doltServers.values()) server.dispose();
    })();
    return stopped;
  };

  api.lifecycle?.onDispose?.(stop);
  // Endpoint allocation uses a retained keyed store handle owned by the active
  // plugin runtime. Never consult it while a replacement is only being
  // prepared: start servers after the service has activated this generation so
  // a retired runtime cannot mutate endpoint state or invalidate its successor.
  const transportStarts = new Map<string, Promise<void>>();
  startManagedTransport = (workspaceId?: string) => {
    if (!isCurrent()) return Promise.resolve();
    const entries = workspaceId === undefined
      ? [...doltServers]
      : (() => {
          const server = doltServers.get(workspaceId);
          return server ? [[workspaceId, server] as const] : [];
        })();
    return Promise.all(entries.map(async ([id, server]) => {
      const existing = transportStarts.get(id);
      if (existing) return existing;
      const run = (async () => {
        try {
          await server.start();
          if (!isCurrent()) return;
          const serve = await provisionServe(id);
          if (!serve || !isCurrent()) return;
          try {
            await serve.start();
            if (!isCurrent()) return;
            const identity = endpointIdentities.get(id);
            if (identity) await allocator?.confirm(identity);
            if (!isCurrent()) return;
            endpointErrors.delete(id);
            httpReadClient?.invalidate(id);
          } catch (error) {
            if (!isCurrent()) return;
            api.logger.warn(
              "factory: bd serve for workspace " +
                id +
                " is unavailable: " +
                (error instanceof Error ? error.message : String(error)),
            );
          }
        } catch (error) {
          if (!isCurrent()) return;
          api.logger.warn(
            "factory: Dolt server for workspace " +
              id +
              " is unavailable: " +
              (error instanceof Error ? error.message : String(error)),
          );
        }
      })().finally(() => transportStarts.delete(id));
      transportStarts.set(id, run);
      return run;
    })).then(() => undefined);
  };
  return {
    start: startManagedTransport,
    stop,
    ...(schedulerControl?.nativePrAutomations
      ? { nativePrAutomations: schedulerControl.nativePrAutomations }
      : {}),
  };

}
