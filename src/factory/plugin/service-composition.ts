import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { readDeliveryEvidenceMetadata } from "../delivery/delivery-evidence.ts";
import { DeliveryIntegrationCoordinator } from "../delivery/delivery-integration.ts";
import { GitDeliveryIntegrationHost, normalizeRepositoryIdentity } from "../delivery/delivery-integration-host.ts";
import { GitDeliveryEvidenceHost } from "../delivery/delivery-evidence-writer.ts";
import { readDeliveryPolicy } from "../delivery/delivery-policy.ts";
import type { GatewayDeliveryState } from "../gateway/contracts.ts";
import {
  registerFactoryViewerGateway,
  resolveFactoryViewerAuthorizer,
  type FactoryViewerAuthorizer,
  type FactoryViewerGatewayOptions,
} from "../gateway/register.ts";
import { createTicketOperations } from "../delivery/ticket-operations.ts";
import { resolvePrimarySessionLinkWithRunState } from "../scheduler/scheduler-session-links.ts";
import { probeGatewayRequest } from "../scheduler/scheduler-host.ts";
import { reconcileTicketCustody, type CustodyInventoryEntry } from "../scheduler/worktree-custody.ts";
import { createTicketClaim } from "../sessions/ticket-claim.ts";
import { decodeShowPayload } from "../store/decode.ts";
import type { DoltServerState } from "../store/dolt-server.ts";
import { FactoryStoreDiscovery, DISCOVERY_DEFAULTS } from "../store/discovery.ts";
import { createDashboardSettingsService } from "../store/dashboard-settings.ts";
import { FactoryJournalWatchService, JournalCheckpointStore } from "../store/events-watch.ts";
import { createStoreMetadataService } from "../store/store-metadata.ts";
import { createSnapshotRefresh } from "../store/store-change.ts";
import { FactorySnapshotService } from "../store/snapshots.ts";
import { SnapshotStoreChangeSignal } from "../store/store-signal.ts";
import { FactoryOutboxRepository } from "../store/outbox.ts";
import { purgeRetiredSnapshots, RETIRED_SNAPSHOT_NAMESPACE } from "../store/snapshot-store-cleanup.ts";
import { ReadPathMetrics } from "../store/read-path-metrics.ts";
import { createCachedFactoryRepository, createFactoryRepository, type FactoryRepository } from "../store/repository.ts";
import type { RepositoryDiscoveryService } from "../store/repository-discovery.ts";
import { FactoryStartupPreflight } from "../store/startup-preflight.ts";
import type { StoreAdoptionRegistry } from "../store/store-adoption.ts";
import type { WorkspaceRegistry } from "../store/workspaces.ts";
import { readDeferralsConfig, readNudgeTimingConfig, readPromptsConfig, readSessionsConfig, type FactoryPluginConfig } from "./config.ts";
import { buildPromptPluginContext } from "./prompt-plugin-context.ts";
import type { FactoryPluginHost } from "./host.ts";
import { registerFactoryLifecycle, type FactoryPluginLifecycle } from "./lifecycle.ts";
import { composePrObservationStore, composeReconcilerConfirmations, createSchedulerControl, readAgentIds } from "./scheduler-composition.ts";
import { createTicketPhaseDispatcher } from "../sessions/ticket-phase-dispatcher.ts";
import { blockedAnswerDispatchDeps } from "../sessions/blocked-answer-ingestion.ts";
import { createSchedulerRuntimeClient } from "../scheduler/scheduler-runtime-client.ts";
import { inspectWorktree, preflightManagedWorktree, resolveWorktreeSourceRoot } from "../scheduler/worktree.ts";
import type { composeFactoryTransport, FactoryTransportOverrides } from "./transport-composition.ts";
import { resolveFactoryPluginRoot } from "./artifact-revision.ts";
import { createPromptBoardReader, createPromptPlanReader } from "./prompt-board-composition.ts";
import { composeHumanReviewHost, humanReviewPrimaryRunState } from "./human-review-composition.ts";
import { composeFactoryNativeSessionArchiveGuard } from "./native-session-archive-composition.ts";
import { composeFactoryNativePullRequestMergeGuard } from "./native-pull-request-merge-composition.ts";
import { composeFactoryStoreBootstrap } from "./bootstrap-composition.ts";
import { readRecoveryDispatchReadiness } from "./recovery-readiness.ts";
export interface FactoryServiceOverrides extends FactoryTransportOverrides {
  readonly repository?: FactoryRepository;
  readonly authorizer?: FactoryViewerAuthorizer;
  readonly repair?: FactoryViewerGatewayOptions["repair"];
}
function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }
export function composeFactoryServices(input: {
  readonly api: FactoryPluginHost;
  readonly config: FactoryPluginConfig;
  readonly registry: WorkspaceRegistry;
  readonly stateRoot: string;
  readonly ticketClaim: ReturnType<typeof createTicketClaim>;
  readonly storeAdoptions: StoreAdoptionRegistry;
  readonly repositoryService: (workspaceId: string) => RepositoryDiscoveryService;
  readonly transport: ReturnType<typeof composeFactoryTransport>;
  readonly overrides: FactoryServiceOverrides;
  readonly isCurrent: () => boolean;
  readonly isActive: () => boolean;
  readonly retire: () => void;
  readonly activate: () => void;
}): FactoryPluginLifecycle {
  const {
    api, config, registry, stateRoot, ticketClaim, storeAdoptions,
    repositoryService, transport, overrides,
  } = input;
  const {
    cliClient, client, transportMode, httpConfig, httpBaseUrls, httpReadClient,
    doltConfig, doltServers, serveServers, allocator, endpointIdentities,
    provisionServe, endpointSources, endpointPorts, endpointErrors,
  } = transport;
  const deliveryEvidenceHost = new GitDeliveryEvidenceHost();
  // Gateway, snapshots and repair share this repository and its body cache (ob-nbd.1/2).
  const baseRepository: FactoryRepository =
    overrides.repository ??
    createCachedFactoryRepository(
      createFactoryRepository({
        client,
        deliveryEvidenceHost,
      }),
    );
  // The outbox is opt-in and wraps the composed repository. An explicit
  // repository override keeps full control and is not wrapped.
  const outbox =
    !overrides.repository && config.writes?.enabled === true && config.writes.outboxFile
      ? new FactoryOutboxRepository(baseRepository, {
          file: config.writes.outboxFile,
          log: (message) => api.logger.warn(message),
        })
      : undefined;
  const repository: FactoryRepository = outbox ?? baseRepository;
  const stores = createStoreMetadataService({
    repository,
    root: (workspaceId) => registry.resolve(workspaceId).root,
    defaults: {
      hideEmpty: config.columns?.hidePinnedAndHookedWhenEmpty,
      autoCollapseEmpty: config.columns?.autoCollapseEmpty,
    },
  });
  const dashboardSettings = createDashboardSettingsService({
    repository, promptPlugin: buildPromptPluginContext(config),
    plugin: {
      ...(config.prompts ? { prompts: config.prompts } : {}),
      ...(config.sessions ? { sessions: config.sessions } : {}),
      ...(config.scheduler?.capacity !== undefined
        ? { schedulerCapacity: config.scheduler.capacity }
        : {}),
      ...(config.scheduler?.nudge
        ? {
            nudge: {
              idleMinutes: config.scheduler.nudge.idleMinutes,
              inProgressMinutes: config.scheduler.nudge.inProgressMinutes,
            },
          }
        : {}),
      ...(config.deferrals ? { deferrals: { autoWake: config.deferrals.autoWake } } : {}),
    },
    // Reuse the plugin config rules rather than copying them here.
    validators: {
      prompts: (raw) => readPromptsConfig(raw),
      sessions: (raw) => readSessionsConfig(raw),
      nudge: (raw) => readNudgeTimingConfig(raw),
      deferrals: (raw) => readDeferralsConfig(raw),
    },
  });
  composeFactoryNativeSessionArchiveGuard({
    api, config, repository, dashboardSettings, isCurrent: input.isActive,
  });
  const integrationCoordinator = new DeliveryIntegrationCoordinator(
    new GitDeliveryIntegrationHost(),
    { pullRequestPublication: "broker" },
  );
  const snapshots = new FactorySnapshotService({
    registry,
    reader: repository,
    ...(config.store?.readiness ? { readiness: config.store.readiness } : {}),
    ...(config.pollIntervalMs ? { budgets: { pollIntervalMs: config.pollIntervalMs } } : {}),
  });
  /**
   * One process-local coordinator per ticket: identical reads share a flight,
   * writes run FIFO and a queued write re-reads before it applies. The store
   * guard remains authoritative; agents writing through `bd` bypass this.
   */
  const ticketOperations = createTicketOperations({
    observe: async (workspaceId, issueId) => {
      const show = await repository.readFresh(workspaceId, { command: "show", id: issueId });
      const row = show.ok && Array.isArray(show.value) ? show.value[0] : undefined;
      if (!row || typeof row !== "object") return undefined;
      const record = row as Record<string, unknown>;
      const updatedAt = typeof record.updated_at === "string" ? Date.parse(record.updated_at) : NaN;
      return {
        ...(typeof record.status === "string" ? { status: record.status } : {}),
        ...(Number.isFinite(updatedAt) ? { updatedAt } : {}),
      };
    },
    // The repository already drops its cached parts on every write; the board
    // only needs to know that the change landed.
    notified: (workspaceId) => snapshots.invalidate(workspaceId),
  });
  // Snapshot persistence is retired. The records the
  // old code left in the runtime keyed store are removed once, and nothing opens
  // that namespace again.
  void (async () => {
    try {
      const openStore = api.runtime?.state?.openKeyedStoreV2;
      if (!api.runtime || typeof openStore !== "function") return;
      const store = openStore.call(api.runtime.state, {
        namespace: RETIRED_SNAPSHOT_NAMESPACE,
        retention: "retained",
      });
      if (typeof store.delete !== "function" || typeof store.entries !== "function") return;
      const purged = await purgeRetiredSnapshots({
        entries: store.entries.bind(store),
        delete: store.delete.bind(store),
      });
      if (purged.deleted > 0 || purged.failed > 0) {
        api.logger.info(
          "factory: removed " +
            purged.deleted +
            " retired snapshot record(s)" +
            (purged.failed > 0 ? "; " + purged.failed + " could not be removed" : ""),
        );
      }
    } catch {
      api.logger.warn("factory: retired snapshot records could not be removed");
    }
  })();
  // Snapshots feed one change signal. The body cache follows that seam, so a
  // change source can be replaced without touching the repository or the
  // gateway (ob-nbd.6).
  const changes = new SnapshotStoreChangeSignal(snapshots);
  let stopChanges = repository.observeChanges(changes, registry.ids());
  const discovery = new FactoryStoreDiscovery({
    registry,
    reader: repository,
    roots: [...registry.configuredRoots().values()],
    config: config.store?.discovery ?? DISCOVERY_DEFAULTS,
    adoptions: storeAdoptions,
    ...(client.replaceWorkspaces
      ? { replaceReaderRoots: (roots) => client.replaceWorkspaces!(roots) }
      : {}),
  });
  let discoveryRefresh: Promise<void> | undefined;
  const refreshDiscovery = async (): Promise<void> => {
    if (discoveryRefresh) return discoveryRefresh;
    discoveryRefresh = discovery.refresh().then(() => {
      stopChanges();
      stopChanges = repository.observeChanges(changes, registry.ids());
    }).finally(() => {
      discoveryRefresh = undefined;
    });
    return discoveryRefresh;
  };
  if (config.store?.discovery?.enabled) {
    void refreshDiscovery().catch((error) => {
      const message = error instanceof Error ? error.message : "Discovery failed";
      api.logger.warn(`factory: discovery failed: ${message}`);
    });
  }
  // Store changes come from the durable events journal over SSE from
  // `bd serve` (ob-3i5.203.5): a write invalidates that workspace's snapshot
  // and, while a viewer is watching, refreshes it through the same seam a poll
  // uses, so no client protocol changes. Without a journal the 30 s snapshot
  // poll is the safety net.
  const watchingEnabled = config.watch?.enabled !== false;
  const journalWatch =
    watchingEnabled && transportMode !== "cli" && httpConfig
      ? new FactoryJournalWatchService({
          resolve: async (workspaceId) => {
            const verified = await registry.verify(workspaceId, repository);
            const baseUrl = httpBaseUrls.get(workspaceId);
            if (!baseUrl) return undefined;
            const { ticketsDir, databaseName, projectId } = verified.identity;
            // The journal's seq space belongs to one replica; the checkpoint is
            // keyed by what identifies that replica, never by workspace alone.
            return {
              workspaceId,
              baseUrl,
              replica: `${ticketsDir}|${databaseName ?? projectId}`,
            };
          },
          checkpoints: new JournalCheckpointStore(
            join(stateRoot, "plugins", "factory", "journal-checkpoints.json"),
          ),
          onRefresh: createSnapshotRefresh(snapshots),
          log: (message) => api.logger.info(message),
        })
      : undefined;
  if (journalWatch) {
    api.logger.info("factory: store change source is the events journal over SSE");
  } else {
    api.logger.info("factory: store change source is the snapshot poll only");
  }
  const stopJournalWatch = journalWatch
    ? snapshots.observe((view) => void journalWatch.ensure(view.workspaceId))
    : () => undefined;
  // One Gateway-owned scheduler. It is created even when the host cannot launch
  // sessions: the durable intent, captured scope and waiting state are useful to
  // every client, and the status names the exact missing capability instead of
  // hiding it (ob-3i5.90).
  const runCustodyCommand = promisify(execFile);
  const readInventory = async (): Promise<readonly CustodyInventoryEntry[]> => {
    const { stdout } = await runCustodyCommand("openclaw", ["worktrees", "list", "--json"], {
      timeout: 10_000, maxBuffer: 8 * 1024 * 1024,
    });
    const value: unknown = JSON.parse(stdout);
    if (!isRecord(value) || !Array.isArray(value.worktrees)) throw new Error("Unreadable worktree registry");
    return value.worktrees.filter((row): row is CustodyInventoryEntry =>
      isRecord(row) && ["id", "name", "path", "repoRoot", "branch", "ownerKind"].every(
        (field) => typeof row[field] === "string" && row[field] !== "",
      ) && (row.removedAt === undefined ||
        (typeof row.removedAt === "number" && Number.isFinite(new Date(row.removedAt).valueOf()))));
  };
  const custodyFlights = new Map<string, Promise<Awaited<ReturnType<typeof reconcileTicketCustody>>>>();
  const reconcileCustody = (workspaceId: string, issueId: string, repositoryRoot: string, restore: boolean) => {
    const key = JSON.stringify([workspaceId, issueId, repositoryRoot, restore]);
    const existing = custodyFlights.get(key);
    if (existing) return existing;
    const run = (async (): ReturnType<typeof reconcileTicketCustody> => {
      const observe = async () => {
        const [show, policy] = await Promise.all([
          repository.readFresh(workspaceId, { command: "show", id: issueId }),
          readDeliveryPolicy({ read: repository.readFresh.bind(repository) }, workspaceId),
        ]);
        const row = show.ok && Array.isArray(show.value) ? show.value.find(
          (value: unknown) => isRecord(value) && value.id === issueId,
        ) : undefined;
        if (!isRecord(row) || typeof row.status !== "string" || !isRecord(row.metadata) ||
            row.metadata["factory.repo"] !== repositoryRoot || !policy.ok || policy.state.status !== "initialized") {
          throw new Error("The ticket, its repository, or delivery policy could not be verified");
        }
        const resolved = await resolvePrimarySessionLinkWithRunState(api.runtime, api.runtime ? readAgentIds(api.runtime) : null, {
          workspaceId, ticketId: issueId, repositoryRoot, includeArchived: true,
        });
        return {
          ticket: { id: issueId, status: row.status, assignee: typeof row.assignee === "string" ? row.assignee : undefined, metadata: row.metadata },
          revision: JSON.stringify([row.revision, row.status, row.assignee, row.metadata, policy.state.revision, resolved]),
          targetBranch: policy.state.policy.targetBranch,
          session: resolved && {
            sessionKey: resolved.sessionKey, agentId: resolved.agentId, linkedAt: resolved.linkedAt,
            worktreePath: resolved.verifiedWorktree, worktreeBranch: resolved.verifiedWorktreeBranch,
          },
        };
      };
      const initial = await observe();
      const repositoryIdentity = async (root: string) => normalizeRepositoryIdentity((await runCustodyCommand(
        "git", ["-C", root, "remote", "get-url", "origin"], { timeout: 5_000 },
      )).stdout.trim());
      const assertCurrent = async () => {
        if ((await observe()).revision !== initial.revision) throw new Error("Ticket custody changed; retry with fresh state");
      };
      const canWrite = config.writes?.enabled &&
        (config.writes.workspaces.includes(workspaceId) ||
          (config.writes.workspaces.includes("*") && registry.configuredIds().includes(workspaceId)));
      return reconcileTicketCustody({
        ticket: initial.ticket, session: initial.session, repositoryRoot,
        restore: restore && canWrite === true,
        ports: {
          readInventory,
          restoreWorktree: async (entry) => {
            const identity = await repositoryIdentity(repositoryRoot);
            const evidence = readDeliveryEvidenceMetadata(initial.ticket.metadata);
            if (!identity || !initial.ticket.assignee ||
                (evidence.status !== "absent" && (evidence.status !== "valid" ||
                  evidence.evidence.repository.id !== identity ||
                  (evidence.evidence.repository.root && evidence.evidence.repository.root !== repositoryRoot)))) {
              throw new Error("The repository identity or ticket owner could not be verified");
            }
            await assertCurrent();
            const latest = (await readInventory()).find((row) => row.id === entry.id);
            if (JSON.stringify(latest) !== JSON.stringify(entry)) throw new Error("The registered worktree changed");
            await runCustodyCommand("openclaw", ["worktrees", "restore", entry.id, "--json"], { timeout: 60_000 });
            return { restored: true };
          },
          verifyWorktree: async (entry) => {
            await deliveryEvidenceHost.inspect({
              repositoryRoot, worktreePath: entry.path, targetBranch: initial.targetBranch, expectedSourceBranch: entry.branch,
            });
          },
          repositoryIdentity,
          resolveTargetBranch: () => initial.targetBranch,
          writeCustody: async ({ evidence, expectedStatus, expectedAssignee }) => {
            if (!canWrite) return { ok: false, message: "The workspace does not allow custody writes" };
            await assertCurrent();
            const result = await repository.write(workspaceId, {
              kind: "delivery", id: issueId, evidence, expectedStatus: expectedStatus as never, expectedAssignee,
            });
            if (!result.ok) return { ok: false, message: result.error.message };
            snapshots.invalidate(workspaceId);
            return { ok: true };
          },
        },
      });
    })().catch((error): Awaited<ReturnType<typeof reconcileTicketCustody>> => ({
      state: "unverified", message: error instanceof Error ? error.message : String(error), restorable: false,
    })).finally(() => custodyFlights.delete(key));
    custodyFlights.set(key, run);
    return run;
  };
  let viewerDeliveryState: GatewayDeliveryState | undefined;
  let applyDeliveryReconciliation: Parameters<typeof createSchedulerControl>[1]["applyDeliveryReconciliation"];
  const runtimeClient = api.runtime?.agent?.session && api.runtime?.subagent && api.runtime?.worktrees
    ? createSchedulerRuntimeClient({
        runtime: api.runtime as Parameters<typeof createSchedulerRuntimeClient>[0]["runtime"],
        repository,
        workspaceRoot: (workspaceId) => registry.resolve(workspaceId).root, readWorktreeInventory: readInventory,
        invalidate: (workspaceId) => snapshots.invalidate(workspaceId),
      })
    : undefined;
  const promptBoardFor = createPromptBoardReader({ config, repository, registry, snapshots, dashboard: dashboardSettings }); const promptPlanFor = createPromptPlanReader({ config, dashboard: dashboardSettings, board: promptBoardFor });
  const reconcilerConfirmations = composeReconcilerConfirmations(api); const prObservations = composePrObservationStore(api);
  const phaseDispatcher = runtimeClient ? createTicketPhaseDispatcher({
    client: () => runtimeClient,
    claim: ticketClaim,
    groupFor: (workspaceId) => config.sessions?.group ?? undefined,
    knownAgentIds: () => api.runtime ? readAgentIds(api.runtime) : null,
    workspaceRoot: (workspaceId) => registry.resolve(workspaceId).root,
    promptPlanFor,
    workspacePolicyFor: () => ({
      mode: config.sessions?.worktree ?? "off",
      ...(config.sessions?.worktreeBaseRef ? { baseRef: config.sessions.worktreeBaseRef } : {}),
      ...(config.sessions?.worktreeName ? { name: config.sessions.worktreeName } : {}),
    }),
    sourceRoot: async (workspaceId) => resolveWorktreeSourceRoot(registry.resolve(workspaceId).root),
    preflight: async (workspaceId, request) => preflightManagedWorktree({
      root: await resolveWorktreeSourceRoot(registry.resolve(workspaceId).root),
      ...request,
    }),
    inspect: (workspaceId, path, branch, baseRef) => inspectWorktree({
      root: registry.resolve(workspaceId).root, path,
      ...(branch ? { branch } : {}),
      ...(baseRef ? { baseRef } : {}),
    }),
    readPolicy: async (workspaceId) => {
      const result = await readDeliveryPolicy(repository, workspaceId);
      return result.ok ? result.state : {
        status: "invalid" as const, code: "incomplete" as const,
        diagnostics: [{ code: "missing_key" as const, message: result.message }],
        deliveryKeys: [],
      };
    },
    ...blockedAnswerDispatchDeps({ client: runtimeClient, repository, invalidate: (workspaceId) => snapshots.invalidate(workspaceId) }),
    readTicket: async (workspaceId, ticketId) => {
      const result = await repository.readFresh(workspaceId, { command: "show", id: ticketId });
      if (!result.ok) throw new Error(`Ticket ${ticketId} could not be read: ${result.error.message}`);
      const row = decodeShowPayload(result.value).issues.find((candidate) => candidate.id === ticketId);
      if (!row) throw new Error(`Ticket ${ticketId} could not be read`);
      return {
        id: row.id, title: row.title, status: row.status,
        ...(row.assignee ? { agentId: row.assignee } : {}),
        ...(row.issueType ? { issueType: row.issueType } : {}),
        ...(typeof row.priority === "number" ? { priority: row.priority } : {}),
        ...(row.labels ? { labels: row.labels } : {}),
        ...(row.repository ? { repository: row.repository } : {}),
        ...(row.workdir ? { workdir: row.workdir } : {}),
        ...(row.worktree ? { worktree: row.worktree } : {}),
        ...(row.worktreeBranch ? { worktreeBranch: row.worktreeBranch } : {}),
        ...(row.worktreeMode ? { worktreeMode: row.worktreeMode } : {}),
        ...(row.worktreeBaseRef ? { worktreeBaseRef: row.worktreeBaseRef } : {}),
        ...(row.worktreeName ? { worktreeName: row.worktreeName } : {}),
        ...(row.integrationOverride ? { integrationOverride: row.integrationOverride } : {}),
        ...(row.integrationChoiceError ? { integrationChoiceError: row.integrationChoiceError } : {}),
        ...(row.requireVerification !== undefined ? { requireVerification: row.requireVerification } : {}),
        ...(row.requireIntegration !== undefined ? { requireIntegration: row.requireIntegration } : {}),
        ...(row.requirementError ? { requirementError: row.requirementError } : {}),
        ...(row.delivery ? { delivery: row.delivery } : {}),
        ...(row.revision ? { revision: row.revision } : {}),
      };
    },
    readDeliverySha: (workspaceId, ticketId) => viewerDeliveryState
      ? readRecoveryDispatchReadiness({
          delivery: viewerDeliveryState, observations: prObservations, workspaceId, ticketId,
        })
      : Promise.resolve({}),
  }) : undefined;
  const schedulerControl = createSchedulerControl(api, {
    sessionClaim: ticketClaim,
    deliveryState: () => viewerDeliveryState,
    applyDeliveryReconciliation: async (request) => applyDeliveryReconciliation
      ? applyDeliveryReconciliation(request) : Promise.reject(new Error("Guarded delivery reconciliation is unavailable")),
    reconcileCustody,
    config: config.scheduler,
    sessions: config.sessions,
    ...(config.prompts ? { prompts: config.prompts } : {}),
    deliveryDefaults: config.deliveryDefaults, deliveryReconciler: config.deliveryReconciler, deliveryGithub: config.deliveryGithub, ...(reconcilerConfirmations ? { reconcilerConfirmations } : {}),
    registry,
    canWriteWorkspace: (workspaceId) => Boolean(
      config.writes?.enabled &&
      ((config.writes.workspaces.includes("*") && registry.configuredIds().includes(workspaceId)) ||
        config.writes.workspaces.includes(workspaceId)),
    ),
    workspaceIds: () => [
      ...registry.configuredIds(),
      ...registry.ids().filter((id) => config.scheduler?.workspaces.includes(id)),
    ],
    snapshots,
    repository,
    dashboard: dashboardSettings,
    workspaceRoot: (workspaceId) => registry.resolve(workspaceId).root,
    pluginRoot: resolveFactoryPluginRoot(api),
    promptBoardFor, promptPlugin: buildPromptPluginContext(config), isCurrent: input.isCurrent,
    ...(phaseDispatcher ? { phaseDispatcher } : {}),
  });
  const authorizer = resolveFactoryViewerAuthorizer(registry, overrides.authorizer); const storeBootstrap = composeFactoryStoreBootstrap({ api, config, registry, repository, stateRoot, doltExecutable: doltConfig.executable }); let recoverManagedTransport = async (_workspaceId: string): Promise<void> => undefined;
  const startupPreflight = new FactoryStartupPreflight({
    registry, reader: cliClient,
    doltExecutable: doltConfig.executable,
    checkDoltReachable: async (workspaceId) => {
      const server = doltServers.get(workspaceId);
      await recoverManagedTransport(workspaceId);
      return (await server?.checkHealth(true))?.healthy === true;
    },
    log: (message) => api.logger.warn(message),
  });
  const readPathMetrics = new ReadPathMetrics({
    readQueueDepth: () => client.stats?.() ?? { active: 0, queued: 0 },
    log: (message) => api.logger.info(message),
  });
  let recoveryStore;
  if (config.writes?.enabled && api.registerService) {
    try {
      recoveryStore = api.runtime?.state?.openKeyedStoreV2?.({ namespace: "factory-recovery", retention: "retained" });
    } catch {
      api.logger.warn("factory: recovery completion persistence could not be opened");
    }
  }
  registerFactoryViewerGateway({
    api, ...(reconcilerConfirmations ? { reconcilerConfirmations } : {}),
    sessionClaim: ticketClaim,
    onDeliveryState: (delivery) => { viewerDeliveryState = delivery; },
    onDeliveryStatusTransition: (transition) => { applyDeliveryReconciliation = transition; },
    recoveryCompletionIntervalMs: 5_000,
    ...(typeof api.runtime?.subagent?.waitForRun === "function" ? {
      observeRecoveryRun: async (runId: string) => {
        const runtime = api.runtime!.subagent!;
        const wait = runtime.waitForRun as (input: {
          runId: string; timeoutMs: number;
        }) => Promise<{ status?: string; runId?: string }>;
        try {
          const result = await wait.call(runtime, { runId, timeoutMs: 1 });
          return result.runId === runId && result.status === "ok";
        } catch {
          // Missing or unreadable status is not proof that a send failed.
          return false;
        }
      },
    } : {}),
    ...(recoveryStore?.entries && recoveryStore.delete ? {
      recoveryCompletionStore: {
        register: recoveryStore.register.bind(recoveryStore),
        delete: recoveryStore.delete.bind(recoveryStore),
        entries: recoveryStore.entries.bind(recoveryStore),
      },
      registerRecoveryCompletion: (start, stop) =>
        api.registerService?.({ id: "factory-recovery", apiVersion: 2, start, stop }),
    } : {}),
    registry,
    ...(storeBootstrap ? { storeBootstrap } : {}),
    startupPreflight,
    snapshots,
    repository,
    ticketOperations,
    deliveryDefaults: config.deliveryDefaults,
    authorizer,
    log: { warn: (message) => api.logger.warn(message) },
    readQueueDepth: () => client.stats?.() ?? { active: 0, queued: 0 },
    readPathMetrics,
    ...composeHumanReviewHost(api, config.writes?.enabled === true),
    storeTransport: () => client.transport,
    readDoltServerState: (workspaceId: string): DoltServerState | undefined =>
      doltServers.get(workspaceId)?.state(),
    readServeServerState: (workspaceId: string): unknown => {
      const state = serveServers.get(workspaceId)?.state();
      const endpointSource = endpointSources.get(workspaceId);
      const port = endpointPorts.get(workspaceId);
      const lastError = endpointErrors.get(workspaceId);
      if (state) return {
        ...state,
        ...(endpointSource ? { endpointSource } : {}),
        ...(port ? { port } : {}),
      };
      if (!endpointSource) return undefined;
      return {
        workspaceId,
        phase: endpointSource === "fallback" ? "failed" : "stopped",
        endpointSource,
        ...(port ? { port } : {}),
        ...(lastError ? { lastError } : {}),
      };
    },
    ...(config.writes
      ? { writes: config.writes, writer: repository }
      : { writes: { enabled: false, allowDelete: false, workspaces: [] } }),
    ...(config.writes?.repairAssignees ? {
      repair: overrides.repair ?? {
        request: async (method, params) => {
          const { callGatewayFromCli } = await import("openclaw/plugin-sdk/gateway-runtime");
          return callGatewayFromCli(method, { timeout: "10000" }, params);
        },
        log: (message) => api.logger.info(message),
      },
    } : {}),
    ...(config.sessions ? { sessions: config.sessions } : {}),
    ...(config.scheduler ? { scheduler: config.scheduler } : {}),
    ...(schedulerControl ? { schedulerControl } : {}),
    ...(phaseDispatcher ? { phaseDispatcher } : {}),
    ...(config.columns ? { columns: config.columns } : {}),
    ...(config.prompts ? { prompts: config.prompts } : {}),
    // The recovery dialog and the delivery reads must inspect the same
    // worktrees; without this the gateway cannot list candidate sources at all.
    deliveryEvidenceHost,
    ...(prObservations ? { readPullRequestObservation: ({ workspaceId, ticketId }) => prObservations.read({ workspaceId, ticketId }), deliveryGithubBotAllowlist: config.deliveryGithub?.botAllowlist ?? [] } : {}),
    integrationCoordinator,
    ...(api.runtime?.gateway?.request
      ? {
          cleanupRequest: async (
            method: string,
            params?: Record<string, unknown>,
            options?: { readonly scopes?: readonly string[] },
          ) => await api.runtime!.gateway!.request!(
            method,
            params,
            options ? { scopes: [...options.scopes ?? []] } : undefined,
          ),
        }
      : {}),
    reconcileCustody: async ({ workspaceId, issueId, repositoryRoot, restore }) => {
      const result = await reconcileCustody(workspaceId, issueId, repositoryRoot, restore);
      return result.state === "verified" ? { state: result.state, primary: result.record } : result;
    },
    resolvePrimarySession: async (input) => {
      if (!api.runtime) return undefined;
      const agentIds = readAgentIds(api.runtime);
      const resolved = await resolvePrimarySessionLinkWithRunState(api.runtime, agentIds, {
        workspaceId: input.workspaceId,
        ticketId: input.issueId,
        ...(input.repositoryRoot ? { repositoryRoot: input.repositoryRoot } : {}),
      });
      if (!resolved) return undefined;
      return {
        session: {
          sessionKey: resolved.sessionKey,
          ...(resolved.agentId ? { agentId: resolved.agentId } : {}),
        }, ...(resolved.actor ? { actor: resolved.actor } : {}), ...(resolved.runId ? { runId: resolved.runId } : {}),
        ...humanReviewPrimaryRunState(resolved),
        ...(resolved.reviewer ? { reviewer: resolved.reviewer } : {}), ...(resolved.reviewerAmbiguous ? { reviewerAmbiguous: true } : {}), linkedAt: resolved.linkedAt,
        ...(resolved.verifiedWorktree ? { verifiedWorktree: resolved.verifiedWorktree } : {}),
        ...(resolved.verifiedWorktreeBranch
          ? { verifiedWorktreeBranch: resolved.verifiedWorktreeBranch }
          : {}),
      };
    },
    stores,
    dashboard: dashboardSettings,
    reviewAgentCapability: async () => {
      const probe = await probeGatewayRequest(api.runtime);
      return probe.outcome === "allowed";
    },
    listRepositories: ({ workspaceId, refresh }) =>
      repositoryService(workspaceId).list(refresh),
    refreshDiscovery,
    discovery: () => discovery.current(),
    storeAdoption: {
      list: () => discovery.candidates(),
      adopt: ({ workspaceId, fingerprint }) => discovery.adopt(workspaceId, fingerprint, "operator"),
      ignore: ({ workspaceId, fingerprint }) => discovery.ignore(workspaceId, fingerprint, "operator"),
      forget: ({ workspaceId }) => discovery.forget(workspaceId),
    },
  }); composeFactoryNativePullRequestMergeGuard({ api, registry, snapshots, deliveryState: () => viewerDeliveryState, isCurrent: input.isActive });
  const lifecycle = registerFactoryLifecycle({ api, config, registry, doltServers, serveServers, provisionServe, allocator,
    endpointIdentities, httpReadClient, snapshots, authorizer, schedulerControl, repository,
    getDiscoveryRefresh: () => discoveryRefresh, stopJournalWatch, journalWatch, stopChanges: () => stopChanges(),
    changes, outbox, client, endpointErrors, isCurrent: input.isActive, retire: input.retire, activate: input.activate,
  });
  recoverManagedTransport = (workspaceId) => lifecycle.start(workspaceId); return lifecycle;
}
