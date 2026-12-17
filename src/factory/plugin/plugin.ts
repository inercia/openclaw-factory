import {
  createFactoryGatewayBinding,
  isFactoryLiveGatewayHost,
  registerFactoryControlUiDescriptor,
  registerFactorySessionExtension,
  type FactoryPluginHost,
} from "./host.ts";
import { composeFactoryServices } from "./service-composition.ts";
import { composeFactoryTransport } from "./transport-composition.ts";
import { readFactoryPluginConfig, type FactoryPluginConfig } from "./config.ts";
import { existsSync, lstatSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { registerFactoryWorkflowGuidance } from "../delivery/workflow-guidance.ts";
import { registerUnavailableViewerGateway, type FactoryViewerAuthorizer } from "../gateway/register.ts";
import { createTicketClaim } from "../sessions/ticket-claim.ts";
import { RepositoryDiscoveryService, readAgentRepositorySearchRoots } from "../store/repository-discovery.ts";
import type { FactoryRepository } from "../store/repository.ts";
import { StoreAdoptionRegistry } from "../store/store-adoption.ts";
import type { FactoryStoreClient } from "../store/store-client.ts";
import type { DoltServerSupervisor } from "../store/dolt-server.ts";
import { WorkspaceRegistry, type FactoryStoreReader } from "../store/workspaces.ts";
import { inspectFactoryArtifact, type FactoryArtifactDiagnostic } from "./artifact-revision.ts";
import {
  configureNativePrAutomations,
  refreshNativePrAutomationsOnCronChange,
  resetNativePrAutomations,
} from "../delivery/native-pr-automations.ts";
import { resolveServiceCron } from "./scheduler-composition.ts";

export { readLiveArchivePolicy, readSchedulerCards } from "./scheduler-composition.ts";

export {
  FACTORY_TICKET_NAMESPACE,
  registerFactoryControlUiDescriptor,
  registerFactorySessionExtension,
  type FactoryPluginHost,
  type FactorySessionExtensionRegistration,
} from "./host.ts";

export {
  readFactoryPluginConfig,
  readDeferralsConfig,
  readLiveAutoWake,
  readNudgeTimingConfig,
  readPromptsConfig,
  readSessionsConfig,
  type FactoryColumnsConfig,
  type FactoryDeferralsConfig,
  type FactoryPluginConfig,
  type FactoryPromptAction,
  type FactoryPromptsConfig,
  type FactorySchedulerConfig,
  type FactorySessionsConfig,
  type FactoryStoreHttpConfig,
  type FactoryStoreTransportMode,
  type FactoryStoreWriteTransportMode,
  type FactoryWatchConfig,
  type FactoryWriteConfig,
} from "./config.ts";

export interface FactoryPluginRuntime {
  readonly config?: FactoryPluginConfig;
  stop(): Promise<void>;
}

function formatFactoryArtifactDiagnostic(diagnostic: FactoryArtifactDiagnostic): string {
  const revision = diagnostic.revision ? ` revision ${diagnostic.revision}` : "";
  const detail = diagnostic.mismatches.join("; ") || "artifact metadata unavailable";
  return `factory: plugin artifact${revision} is ${diagnostic.status}: ${detail}`;
}

function formatFactoryArtifactWarning(diagnostic: FactoryArtifactDiagnostic): string {
  return [
    "FACTORY PLUGIN ARTIFACT IS STALE OR PARTIAL. Do not trust the installed bundled Factory skill's delivery guidance.",
    formatFactoryArtifactDiagnostic(diagnostic),
    "Stop Factory delivery work and repair or replace the Factory plugin installation before writing ticket state or evidence.",
  ].join("\n");
}

/**
 * Registers the read-only runtime. Returns a runtime handle for tests and for
 * hosts that dispose explicitly; production disposal goes through
 * `api.lifecycle.onDispose`.
 */
export function registerFactoryPlugin(
  api: FactoryPluginHost,
  overrides: {
    /** Fully composed repository; wins over the separate reader/writer overrides. */
    readonly repository?: FactoryRepository;
    /** Fully composed transport; wins over the separate reader/writer overrides. */
    readonly client?: FactoryStoreClient;
    readonly reader?: FactoryStoreReader;
    readonly authorizer?: FactoryViewerAuthorizer;
    readonly repair?: import("../gateway/register.ts").FactoryViewerGatewayOptions["repair"];
    readonly writer?: {
      write(
        workspaceId: string,
        request: import("../store/write-commands.ts").FactoryWriteRequest,
      ): Promise<import("../store/runner.ts").FactoryWriteResult>;
    };
    readonly doltServerFactory?: (
      options: ConstructorParameters<typeof DoltServerSupervisor>[0],
    ) => DoltServerSupervisor;
  } = {},
): FactoryPluginRuntime {
  if (api.registrationMode === "cli-metadata") {
    return { stop: async () => undefined };
  }
  if (!isFactoryLiveGatewayHost(api)) {
    // Discovery and preparation registrations are intentionally read-only:
    // they neither publish Gateway ownership nor register lifecycle services.
    // This leaves any live generation and its scheduler binding untouched.
    return { stop: async () => undefined };
  }

  if (!registerFactoryControlUiDescriptor(api)) {
    api.logger.warn("factory: this host cannot register the Control UI descriptor; Factory navigation will be unavailable");
  }

  const gatewayBinding = createFactoryGatewayBinding(api);
  api = gatewayBinding.api;

  resetNativePrAutomations();

  // The link lives on the session, so the namespace must exist before any
  // launch tries to write it (ob-3i5.34).
  if (!registerFactorySessionExtension(api, gatewayBinding.viable)) {
    api.logger.warn(
      "factory: this host cannot register session extensions; ticket launches will not link sessions",
    );
  }

  const parsed = readFactoryPluginConfig(api.pluginConfig);
  if (parsed.error) {
    api.logger.warn(`factory: ${parsed.error}`);
    registerUnavailableViewerGateway(api, `Factory is not configured: ${parsed.error}`);
    gatewayBinding.activate();
    return { stop: async () => gatewayBinding.retire() };
  }
  const config = parsed.config!;

  let registry: WorkspaceRegistry;
  try {
    registry = WorkspaceRegistry.create({
      executable: config.executable,
      workspaces: config.workspaces,
      ...(config.store?.defaultRoot ? { defaultRoot: config.store.defaultRoot } : {}),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Invalid workspace configuration";
    api.logger.warn(`factory: ${message}`);
    registerUnavailableViewerGateway(api, `Factory is not configured: ${message}`);
    gatewayBinding.activate();
    return { stop: async () => gatewayBinding.retire() };
  }

  const stateRoot = process.env.OPENCLAW_STATE_DIR?.trim() || join(homedir(), ".openclaw");
  const ticketClaim = createTicketClaim({ dir: join(stateRoot, "plugins", "factory", "session-claims") });
  const storeAdoptions = new StoreAdoptionRegistry(
    join(stateRoot, "plugins", "factory", "store-adoptions.json"),
  );
  const repositoryServices = new Map<string, RepositoryDiscoveryService>();
  const repositoryService = (workspaceId: string): RepositoryDiscoveryService => {
    const existing = repositoryServices.get(workspaceId);
    if (existing) return existing;
    const boardRoot = registry.resolve(workspaceId).root;
    const boardHasGitDirectory = (() => {
      const git = join(boardRoot, ".git");
      try {
        return existsSync(git) && lstatSync(git).isDirectory();
      } catch {
        return false;
      }
    })();
    const service = new RepositoryDiscoveryService({
      roots: () => {
        let runtimeConfig: unknown;
        try {
          runtimeConfig = api.runtime?.config?.current?.();
        } catch {
          runtimeConfig = undefined;
        }
        return [
          ...readAgentRepositorySearchRoots(runtimeConfig),
          ...(boardHasGitDirectory
            ? [{ path: boardRoot, label: "board", kind: "board" as const }]
            : []),
        ];
      },
      excludedPaths: [stateRoot, join(stateRoot, "worktrees")],
    });
    repositoryServices.set(workspaceId, service);
    return service;
  };

  // A short lifecycle reminder keeps claim, progress, blocked and close-with-
  // evidence visible in the turns that can reach a configured store. Use the
  // registry's canonical roots, including bare ids expanded under defaultRoot.
  const artifact = inspectFactoryArtifact();
  if (artifact.status !== "current") {
    api.logger.warn(formatFactoryArtifactDiagnostic(artifact));
  } else {
    api.logger.info(
      `factory: plugin artifact revision is current (${artifact.revision})`,
    );
  }
  let lifecycle: ReturnType<typeof composeFactoryServices>;
  try {
    const transport = composeFactoryTransport({
      api,
      config,
      registry,
      overrides,
      isCurrent: gatewayBinding.current,
    });
    lifecycle = composeFactoryServices({
      api, config, registry, stateRoot, ticketClaim, storeAdoptions, repositoryService,
      transport, overrides,
      isCurrent: gatewayBinding.viable,
      isActive: gatewayBinding.current,
      retire: gatewayBinding.retire,
      activate: gatewayBinding.activate,
    });
    // Hosts without a service lifecycle publish after composition. A normal
    // Gateway host publishes only from factory-scheduler.start, after the
    // successor service has completed startup and owns its generation slot.
    if (typeof api.registerService !== "function" || config.scheduler?.enabled !== true) {
      gatewayBinding.activate();
      void lifecycle.start();
    }
    const nativePrAutomations = lifecycle.nativePrAutomations;
    if (
      registerFactoryWorkflowGuidance(
        api,
        [...registry.roots().values()],
        () => artifact.status === "current" ? undefined : formatFactoryArtifactWarning(artifact),
        gatewayBinding.viable,
        nativePrAutomations
          ? (ctx) => nativePrAutomations.autoFixGuidanceFor(ctx)
          : undefined,
      )
    ) {
      api.logger.info("factory: workflow guidance is active for configured workspaces");
    }
    if (typeof api.on === "function") {
      api.on("cron_changed", async (event, ctx) => {
        const cron = resolveServiceCron(ctx);
        configureNativePrAutomations(() => cron);
        await refreshNativePrAutomationsOnCronChange(event);
        nativePrAutomations?.setCron(cron);
        await nativePrAutomations?.handleCronChanged(event);
      });
    }
  } catch (error) {
    gatewayBinding.retire();
    throw error;
  }

  api.logger.info(
    config.writes?.enabled
      ? `factory: viewer registered for ${registry.size} workspace(s); writes enabled${
          config.writes.allowDelete ? " (delete allowed)" : ""
        } for ${config.writes.workspaces.join(", ") || "no workspace"}`
      : `factory: read-only viewer registered for ${registry.size} workspace(s)`,
  );

  return { config, stop: lifecycle.stop };
}
