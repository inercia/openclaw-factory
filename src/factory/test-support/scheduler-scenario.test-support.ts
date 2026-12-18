import { promises as fs } from "node:fs";
import path from "node:path";

import {
  buildSyntheticSessionTarget,
  createSyntheticBeadsFixture,
  startDeterministicAgentProvider,
  type DeterministicAgentProvider,
  type DeterministicAgentStep,
  type DeterministicProviderRequest,
  type SyntheticBeadsFixture,
  type SyntheticIssueRow,
  type SyntheticScenarioSpec,
} from "./integration-fixtures.test-support.ts";
import {
  startOpenClawFactoryBootstrap,
  type OpenClawFactoryFixture,
} from "./openclaw-bootstrap.test-support.ts";
import { retainIntegrationFailure } from "./integration-artifacts.test-support.ts";

const DEFAULT_TIMEOUT_MS = 30_000;
// Avoid flooding the synthetic Dolt server while the agent's guarded `bd`
// transition is waiting for the same store. State remains authoritative;
// this interval only bounds observation frequency.
const DEFAULT_POLL_INTERVAL_MS = 250;
const DEFAULT_AGENT_ID = "fixture-agent";
const DEFAULT_WORKSPACE_ID = "fixture";

export interface GatewaySchedulerState {
  readonly state: string;
  readonly capacity: number;
  readonly tracked: number;
  readonly pending: number;
  readonly availableSlots: number;
  readonly launches: number;
  readonly failures: number;
  readonly lastPassAt?: string;
  readonly [key: string]: unknown;
}

export interface SchedulerScenarioState {
  readonly tickets: Readonly<Record<string, SyntheticIssueRow>>;
  readonly scheduler: GatewaySchedulerState;
  readonly sessionRows: readonly Record<string, unknown>[];
}

export interface SchedulerScenarioRunner {
  readonly workspaceId: string;
  readonly fixture: SyntheticBeadsFixture;
  readonly gateway: OpenClawFactoryFixture;
  readonly provider: DeterministicAgentProvider;
  readonly agentId: string;
  triggerPass(): Promise<GatewaySchedulerState>;
  state(): Promise<SchedulerScenarioState>;
  waitFor<T>(
    description: string,
    read: () => Promise<T | undefined>,
    timeoutMs?: number,
  ): Promise<T>;
  selectedTicket(state?: SchedulerScenarioState): Promise<string | undefined>;
  close(input?: { readonly failure?: unknown }): Promise<void>;
}

export async function startSchedulerScenario(options: {
  readonly scenario: SyntheticScenarioSpec;
  readonly capacity?: number;
  readonly agentId?: string;
  readonly workspaceId?: string;
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly packageRoot?: string;
  readonly providerSteps?: readonly DeterministicAgentStep[];
  readonly unblockWhenDependenciesClosed?: boolean;
  readonly gatewayEnvironment?: Readonly<Record<string, string>>;
}): Promise<SchedulerScenarioRunner> {
  const agentId = options.agentId ?? DEFAULT_AGENT_ID;
  const workspaceId = options.workspaceId ?? DEFAULT_WORKSPACE_ID;
  const fixture = await createSyntheticBeadsFixture({ scenario: options.scenario });
  if (options.unblockWhenDependenciesClosed !== undefined) {
    await fixture.runBd([
      "config", "set",
      "custom.openclaw.dashboard.scheduler.unblockWhenDependenciesClosed",
      String(options.unblockWhenDependenciesClosed),
    ]);
  }
  const claimCommand = `bd --actor 'openclaw-primary:${agentId}:fixture' update {{ticketId}} --if-assignee ${agentId} --if-status open --status in_progress --json`;
  const provider = await startDeterministicAgentProvider({
    steps: options.providerSteps ?? [
      { action: { name: "exec", command: claimCommand } },
      { text: "The deterministic scheduler fixture completed its bounded response." },
      { action: { name: "exec", command: claimCommand } },
      { text: "The deterministic scheduler fixture completed its bounded response." },
    ],
    maxRequests: options.providerSteps ? Math.max(64, options.providerSteps.length + 32) : 8,
  });
  let gateway: OpenClawFactoryFixture | undefined;
  let closed = false;

  const cleanup = async (input: { readonly failure?: unknown } = {}): Promise<void> => {
    if (closed) return;
    closed = true;
    const errors: unknown[] = [];
    if (input.failure !== undefined) {
      let state: unknown;
      try {
        state = gateway ? await readStateForDiagnostics() : undefined;
      } catch (error) {
        state = { stateReadError: error instanceof Error ? error.message : String(error) };
      }
      try {
        await retainIntegrationFailure({
          artifactName: `scheduler-${options.scenario.board.key}`,
          failure: input.failure,
          diagnostics: { state, gatewayLog: gateway?.logs() },
        });
      } catch (error) {
        errors.push(error);
      }
    }
    for (const step of [
      async () => await gateway?.close(),
      async () => await provider.close(),
      async () => await fixture.cleanup(),
    ]) {
      try {
        await step();
      } catch (error) {
        errors.push(error);
      }
    }
    if (await fs.stat(fixture.root).then(() => true, () => false)) {
      errors.push(new Error(`Scheduler fixture leaked its temporary root: ${fixture.root}`));
    }
    if (errors.length > 0) throw new AggregateError(errors, "Scheduler scenario cleanup failed");
  };

  try {
    gateway = await startOpenClawFactoryBootstrap({
      ...(options.packageRoot ? { packageRoot: options.packageRoot } : {}),
      rootDir: fixture.root,
      workspaceRoots: { [workspaceId]: fixture.storeRoot },
      modelsConfig: provider.config.models,
      agentsConfig: {
        defaults: {
          ...provider.config.agents.defaults,
          workspace: fixture.repository.root,
        },
        list: [{ id: agentId }],
      },
      factoryConfig: {
        scheduler: {
          enabled: true,
          capacity: options.capacity ?? 1,
          pollIntervalMs: 3_600_000,
          workspaces: [workspaceId],
          agentId,
          nudge: { enabled: false },
          recovery: { autoBlockOnExhaustion: false },
        },
        sessions: {
          worktree: "auto",
          worktreeBaseRef: "main",
          openAfterStart: false,
          wakeUpEnabled: false,
        },
        writes: {
          enabled: true,
          allowDelete: false,
          workspaces: [workspaceId],
        },
      },
      ...(options.gatewayEnvironment ? { gatewayEnvironment: options.gatewayEnvironment } : {}),
    });
  } catch (error) {
    await cleanup();
    throw error;
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const readScheduler = async (): Promise<GatewaySchedulerState> => {
    const response = await gateway!.call("factory.scheduler.status", { workspaceId }) as {
      scheduler: GatewaySchedulerState;
    };
    return response.scheduler;
  };
  const readSessionRows = async (): Promise<readonly Record<string, unknown>[]> => {
    const response = await gateway!.call("sessions.list", {
      rowMode: "compact",
      limit: 100,
    }) as { rows?: readonly Record<string, unknown>[]; sessions?: readonly Record<string, unknown>[] };
    return response.rows ?? response.sessions ?? [];
  };
  const waitFor = async <T>(
    description: string,
    read: () => Promise<T | undefined>,
    waitTimeoutMs = timeoutMs,
  ): Promise<T> => {
    const deadline = Date.now() + waitTimeoutMs;
    let lastError: unknown;
    let lastValue: unknown;
    while (Date.now() < deadline) {
      try {
        const value = await read();
        lastValue = value;
        if (value !== undefined) return value;
      } catch (error) {
        lastError = error;
      }
      await delay(pollIntervalMs);
    }
    const suffix = lastError instanceof Error
      ? ` Last read failed: ${lastError.message}`
      : lastValue !== undefined ? ` Last value: ${JSON.stringify(lastValue)}` : "";
    throw new Error(`Timed out waiting for ${description} within ${waitTimeoutMs} ms.${suffix}`);
  };
  const readState = async (): Promise<SchedulerScenarioState> => {
    const keys = Object.keys(fixture.ticketIds);
    const [tickets, scheduler, sessionRows] = await Promise.all([
      Promise.all(keys.map(async (key) => [key, await fixture.show(key)] as const))
        .then((entries) => Object.fromEntries(entries)),
      readScheduler(),
      readSessionRows(),
    ]);
    return { tickets, scheduler, sessionRows };
  };
  const readStateForDiagnostics = async (): Promise<Record<string, unknown>> => {
    const [state, issues] = await Promise.all([readState(), fixture.list()]);
    return {
      ...state,
      bdIssues: issues,
      providerRequestCount: provider.requests.length,
      providerRequests: provider.requests.map(summarizeProviderRequest),
    };
  };
  const selectedTicket = async (state?: SchedulerScenarioState): Promise<string | undefined> => {
    const current = state ?? await readState();
    const selected = Object.entries(current.tickets)
      .filter(([, ticket]) => ticket.status === "in_progress")
      .map(([key]) => key);
    return selected.length === 1 ? selected[0] : undefined;
  };

  return {
    workspaceId,
    fixture,
    gateway,
    provider,
    agentId,
    async triggerPass() {
      const before = (await waitFor("the scheduler control plane to become ready", async () => {
        try {
          return await readScheduler();
        } catch {
          return undefined;
        }
      })).lastPassAt;
      await waitFor("the scheduler start to be admitted", async () => {
        try {
          await gateway!.call("factory.scheduler.start", {
            workspaceId,
            boardFilter: options.scenario.board.key,
          });
          return true;
        } catch (error) {
          if (error instanceof Error && /not ready/i.test(error.message)) return undefined;
          throw error;
        }
      });
      return waitFor("a new bounded scheduler pass", async () => {
        const current = await readScheduler();
        if (current.lastPassAt && current.lastPassAt !== before) return current;
        return undefined;
      }).catch(async (error) => {
        const status = await readScheduler();
        throw new Error(`${error instanceof Error ? error.message : String(error)} Scheduler status: ${JSON.stringify(status)}`);
      });
    },
    state: readState,
    waitFor,
    selectedTicket,
    close: cleanup,
  };
}

export async function assertSchedulerSessionOwnership(input: {
  readonly runner: SchedulerScenarioRunner;
  readonly selected: string;
  readonly state: SchedulerScenarioState;
}): Promise<void> {
  const ticketId = input.runner.fixture.ticketIds[input.selected];
  if (!ticketId) throw new Error(`Unknown selected scheduler ticket: ${input.selected}`);
  const target = buildSyntheticSessionTarget({
    workspaceId: input.runner.workspaceId,
    ticketId,
    agentId: input.runner.agentId,
  });
  const matchingSessions = input.state.sessionRows.filter((row) => {
    const key = typeof row.key === "string" ? row.key : typeof row.sessionKey === "string" ? row.sessionKey : undefined;
    return key === target.sessionKey;
  });
  if (matchingSessions.length !== 1) {
    throw new Error(`Expected exactly one Gateway session ${target.sessionKey}; observed ${JSON.stringify(input.state.sessionRows)}`);
  }
  const session = matchingSessions[0]!;
  const sessionWorktree = session.worktree && typeof session.worktree === "object"
    ? session.worktree as Record<string, unknown>
    : undefined;
  const worktree = typeof session.workspaceDir === "string"
    ? session.workspaceDir
    : typeof session.spawnedCwd === "string" ? session.spawnedCwd : undefined;
  const worktreeBranch = typeof sessionWorktree?.branch === "string" ? sessionWorktree.branch : undefined;
  if (!worktree || !worktreeBranch) {
    throw new Error(`Ticket ${ticketId} did not report retained worktree ownership: ${JSON.stringify(session)}`);
  }
  const relative = path.relative(input.runner.fixture.root, worktree);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Scheduler worktree escaped the synthetic fixture root: ${worktree}`);
  }
  await fs.stat(worktree);
  const status = input.state.tickets[input.selected]?.status;
  if (status !== "in_progress") throw new Error(`Selected ticket ${ticketId} is ${status}, not in_progress`);
}

function summarizeProviderRequest(request: DeterministicProviderRequest): Record<string, unknown> {
  const body = request.body && typeof request.body === "object"
    ? request.body as Record<string, unknown>
    : undefined;
  const messages = Array.isArray(body?.messages)
    ? body.messages.filter((value): value is Record<string, unknown> => Boolean(value) && typeof value === "object")
    : [];
  const system = messages.find((message) => message.role === "system")?.content;
  return {
    ordinal: request.ordinal,
    method: request.method,
    path: request.path,
    requestBytes: Buffer.byteLength(JSON.stringify(request.body)),
    messageRoles: messages.map((message) => message.role).filter((role) => typeof role === "string"),
    systemPreview: typeof system === "string" ? system.slice(0, 160) : undefined,
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
