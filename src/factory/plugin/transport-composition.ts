import {
  buildChildEnvironment,
  createCliStoreClient,
  createReadOnlyStoreClient,
  describeStoreTransport,
  overrideStoreClient,
  splitStoreClient,
  type FactoryStoreClient,
} from "../store/store-client.ts";
import { createHttpStoreClient, type HttpStoreClient } from "../store/http-store.ts";
import {
  ENDPOINT_NAMESPACE,
  EndpointAllocator,
  type EndpointIdentity,
} from "../store/endpoint-allocator.ts";
import { ServeServerSupervisor } from "../store/serve-server.ts";
import {
  DEFAULT_DOLT_CONFIG,
  DoltServerSupervisor,
} from "../store/dolt-server.ts";
import type { FactoryReadRequest, FactoryWriteResult } from "../store/runner.ts";
import type { FactoryWriteRequest } from "../store/write-commands.ts";
import type { FactoryStoreReader, WorkspaceRegistry } from "../store/workspaces.ts";
import type { FactoryPluginConfig, FactoryStoreWriteTransportMode } from "./config.ts";
import type { FactoryPluginHost } from "./host.ts";

export interface FactoryTransportOverrides {
  readonly client?: FactoryStoreClient;
  readonly reader?: FactoryStoreReader;
  readonly doltServerFactory?: (
    options: ConstructorParameters<typeof DoltServerSupervisor>[0],
  ) => DoltServerSupervisor;
  readonly writer?: {
    write(workspaceId: string, request: FactoryWriteRequest): Promise<FactoryWriteResult>;
  };
}

export function composeFactoryTransport(input: {
  readonly api: FactoryPluginHost;
  readonly config: FactoryPluginConfig;
  readonly registry: WorkspaceRegistry;
  readonly overrides: FactoryTransportOverrides;
  readonly isCurrent?: () => boolean;
}) {
  const { api, config, registry, overrides } = input;
  const isCurrent = input.isCurrent ?? (() => true);
  // Reads and writes choose their transport separately (ob-3i5.203.7). The CLI
  // adapter keeps the runner's per-store FIFO, budgets, timeouts and decoding
  // unchanged; the HTTP adapter replaces it without touching the repository or
  // its callers. Reader/writer overrides stay available for host tests and
  // fault injection on top of the same transport identity.
  const cliClient: FactoryStoreClient =
    overrides.client ??
    createCliStoreClient({
      executable: config.executable,
      workspaces: registry.configuredRoots(),
    });
  // `store.transport` selects the read transport. It defaults to `auto`: an
  // endpoint that answers serves HTTP, and every operation, plus every
  // workspace without a configured endpoint, keeps answering from the CLI.
  // `http` has no read fallback by design: an operator who selected it wants
  // HTTP or a loud error for board data. Both modes still use the local CLI to
  // prove workspace identity.
  const transportMode = config.store?.transport ?? "auto";
  const httpConfig = config.store?.http;
  // The HTTP client observes this same mutable map while startup asynchronously
  // adds allocated endpoints. Before that happens, auto reads fall back to CLI.
  const httpBaseUrls = new Map(Object.entries(httpConfig?.baseUrls ?? {}));
  const httpReadClient: HttpStoreClient | undefined =
    transportMode !== "cli" && httpConfig
      ? createHttpStoreClient({
          baseUrls: httpBaseUrls,
          ...(httpConfig.actor ? { actor: httpConfig.actor } : {}),
          ...(httpConfig.timeoutMs ? { budgets: { timeoutMs: httpConfig.timeoutMs } } : {}),
          ...(httpConfig.maxConcurrency
            ? { concurrency: { maxConcurrent: httpConfig.maxConcurrency } }
            : {}),
          identityReader: cliClient,
          ...(transportMode === "auto" ? { fallback: cliClient } : {}),
          log: (message) => api.logger.info(message),
        })
      : undefined;
  const readClient = httpReadClient ?? cliClient;
  // Writes keep the CLI as their safe default: only the CLI runs bd hooks and
  // serializes a per-command auto-commit. `writeTransport: "http"` is the
  // explicit opt-in that prefers HTTP for an advertised mutation and completes
  // everything else through the CLI, so delivery evidence and metadata writes
  // keep their current semantics instead of failing on a menu v0 does not serve.
  const writeTransport: FactoryStoreWriteTransportMode =
    config.store?.writeTransport === "http" && httpConfig ? "http" : "cli";
  const httpWriteClient: FactoryStoreClient | undefined =
    writeTransport === "http" && httpConfig
      ? transportMode === "auto" && httpReadClient
        ? httpReadClient
        : createHttpStoreClient({
            baseUrls: httpBaseUrls,
            ...(httpConfig.actor ? { actor: httpConfig.actor } : {}),
            ...(httpConfig.timeoutMs ? { budgets: { timeoutMs: httpConfig.timeoutMs } } : {}),
            ...(httpConfig.maxConcurrency
              ? { concurrency: { maxConcurrent: httpConfig.maxConcurrency } }
              : {}),
            fallback: cliClient,
            log: (message) => api.logger.info(message),
          })
      : undefined;
  const writeClient = httpWriteClient ?? cliClient;
  const storeClient: FactoryStoreClient =
    readClient === writeClient ? readClient : splitStoreClient(readClient, writeClient);
  const readerOverride = overrides.reader;
  const writerOverride = overrides.writer;
  const overriddenClient: FactoryStoreClient =
    readerOverride || writerOverride
      ? overrideStoreClient(storeClient, {
          ...(readerOverride
            ? {
                read: <T = unknown>(workspaceId: string, request: FactoryReadRequest) =>
                  readerOverride.read<T>(workspaceId, request),
              }
            : {}),
          ...(writerOverride
            ? {
                write: (workspaceId: string, request: FactoryWriteRequest) =>
                  writerOverride.write(workspaceId, request),
              }
            : {}),
        })
      : storeClient;
  // Read-only is enforced here as well as at the RPC gate: when writes are off,
  // no service, replay or future caller can mutate the store through this
  // client, whatever transport or server capability happens to be available.
  const client: FactoryStoreClient =
    config.writes?.enabled === true
      ? overriddenClient
      : createReadOnlyStoreClient(overriddenClient);
  api.logger.info(`factory: store transport ${describeStoreTransport(client.transport)}`);
  api.logger.info(`factory: write transport ${writeTransport}${config.writes?.enabled ? "" : " (read-only)"}`);
  // One supervised Dolt server per workspace. The server layout is the only
  // supported store mode, so every configured root gets a supervisor; start()
  // adopts a live server before starting one and reports a missing Dolt.
  const doltServers = new Map<string, DoltServerSupervisor>();
  const doltConfig = config.store?.dolt ?? DEFAULT_DOLT_CONFIG;
  for (const [workspaceId, root] of registry.configuredRoots()) {
    const options = {
      workspaceId,
      root,
      bdExecutable: config.executable,
      config: doltConfig,
      environment: buildChildEnvironment(),
      log: (level: "info" | "warn", message: string) => api.logger[level](message),
    };
    doltServers.set(
      workspaceId,
      overrides.doltServerFactory?.(options) ?? new DoltServerSupervisor(options),
    );
  }
  // Explicit endpoints are retained; missing endpoints are allocated from the
  // persisted loopback registry only after the configured store identity has
  // been verified. A failure leaves the HTTP map unchanged, so auto reads keep
  // answering through the CLI.
  const serveServers = new Map<string, ServeServerSupervisor>();
  const serveConfig = httpConfig?.serve;
  const roots = registry.configuredRoots();
  const endpointSources = new Map<string, "explicit" | "persisted" | "new" | "fallback">();
  const endpointIdentities = new Map<string, EndpointIdentity>();
  const endpointPorts = new Map<string, number>();
  const endpointErrors = new Map<string, string>();
  const provisionFlights = new Map<string, Promise<ServeServerSupervisor | undefined>>();
  for (const workspaceId of roots.keys()) endpointSources.set(workspaceId, "fallback");
  for (const workspaceId of httpBaseUrls.keys()) {
    if (roots.has(workspaceId)) {
      endpointSources.set(workspaceId, "explicit");
      endpointPorts.set(workspaceId, Number(new URL(httpBaseUrls.get(workspaceId)!).port));
    } else {
      api.logger.warn(
        `factory: store.http.baseUrls has no configured workspace ${workspaceId}; not using or starting its endpoint`,
      );
      httpBaseUrls.delete(workspaceId);
    }
  }
  const endpointStore = (() => {
    if (
      !httpConfig || transportMode === "cli" || serveConfig?.enabled === false ||
      roots.size === 0 || !api.runtime?.state?.openKeyedStoreV2
    ) return undefined;
    try {
      return api.runtime.state.openKeyedStoreV2.call(api.runtime.state, {
        namespace: ENDPOINT_NAMESPACE,
        retention: "retained",
      });
    } catch (error) {
      api.logger.warn(
        `factory: endpoint assignments are unavailable: ${error instanceof Error ? error.message : String(error)}; reads use the CLI fallback`,
      );
      return undefined;
    }
  })();
  const allocator = endpointStore
    ? new EndpointAllocator({
        store: endpointStore,
        ...(httpConfig?.portBase !== undefined ? { portBase: httpConfig.portBase } : {}),
        ...(httpConfig?.portWindow !== undefined ? { portWindow: httpConfig.portWindow } : {}),
      })
    : undefined;

  const provisionServe = (workspaceId: string): Promise<ServeServerSupervisor | undefined> => {
    const existing = serveServers.get(workspaceId);
    if (existing) return Promise.resolve(existing);
    const flight = provisionFlights.get(workspaceId);
    if (flight) return flight;
    const run = (async () => {
      if (!isCurrent()) return undefined;
      if (!httpConfig || transportMode === "cli" || serveConfig?.enabled === false) return undefined;
      const root = roots.get(workspaceId);
      if (!root) return undefined;
      let baseUrl = httpBaseUrls.get(workspaceId);
      let source = endpointSources.get(workspaceId) ?? "fallback";
      if (!baseUrl) {
        if (!allocator) {
          const reason = endpointStore
            ? "endpoint allocator could not be constructed"
            : "the retained endpoint store is unavailable";
          endpointErrors.set(workspaceId, reason);
          api.logger.warn(
            `factory: no HTTP endpoint for workspace ${workspaceId}: ${reason}; reads use the CLI fallback`,
          );
          return undefined;
        }
        try {
          const verified = await registry.verify(workspaceId, cliClient);
          if (!isCurrent()) return undefined;
          const identity: EndpointIdentity = {
            workspaceId,
            projectId: verified.identity.projectId,
            schemaVersion: verified.identity.schemaVersion,
            beadsDir: verified.identity.ticketsDir,
          };
          endpointIdentities.set(workspaceId, identity);
          const allocation = await allocator.allocate(identity);
          if (!isCurrent()) return undefined;
          if (allocation.kind === "explicit") {
            baseUrl = allocation.baseUrl;
            source = "explicit";
          } else if (allocation.kind === "allocated") {
            baseUrl = allocation.baseUrl;
            source = "new";
          } else if (allocation.kind === "persisted-reused") {
            baseUrl = allocation.baseUrl;
            source = "persisted";
          } else {
            const reason = allocation.kind === "conflict"
              ? allocation.reason
              : `the loopback range ${allocation.portBase}-${allocation.portBase + allocation.portWindow - 1} is exhausted`;
            endpointErrors.set(workspaceId, reason);
            api.logger.warn(
              `factory: no HTTP endpoint for workspace ${workspaceId}: ${reason}; reads use the CLI fallback`,
            );
            if (allocation.kind === "conflict") endpointPorts.set(workspaceId, allocation.port);
            return undefined;
          }
          httpBaseUrls.set(workspaceId, baseUrl);
          endpointErrors.delete(workspaceId);
          endpointSources.set(workspaceId, source);
          endpointPorts.set(workspaceId, Number(new URL(baseUrl).port));
          api.logger.info(
            `factory: endpoint for workspace ${workspaceId} source=${source} port=${new URL(baseUrl).port}`,
          );
        } catch (error) {
          if (!isCurrent()) return undefined;
          const reason = error instanceof Error ? error.message : String(error);
          endpointErrors.set(workspaceId, reason);
          api.logger.warn(
            `factory: endpoint allocation for workspace ${workspaceId} failed: ${reason}; reads use the CLI fallback`,
          );
          return undefined;
        }
      }
      const server = new ServeServerSupervisor({
        workspaceId,
        root,
        bdExecutable: config.executable,
        baseUrl,
        environment: buildChildEnvironment(),
        ...(serveConfig?.readinessTimeoutMs
          ? { readinessTimeoutMs: serveConfig.readinessTimeoutMs }
          : {}),
        log: (level, message) => api.logger[level](message),
      });
      if (!isCurrent()) return undefined;
      serveServers.set(workspaceId, server);
      return server;
    })();
    provisionFlights.set(workspaceId, run);
    void run.finally(() => provisionFlights.delete(workspaceId));
    return run;
  };

  return {
    cliClient, client, transportMode, httpConfig, httpBaseUrls, httpReadClient, writeTransport,
    doltConfig, doltServers, serveServers, allocator, endpointIdentities, provisionServe,
    endpointSources, endpointPorts, endpointErrors,
  };

}
