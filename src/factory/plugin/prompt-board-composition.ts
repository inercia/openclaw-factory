import type { PromptBoardContext } from "../../shared/prompt-context.ts";
import { unavailableBoardContext } from "../../shared/prompt-context.ts";
import type { DeliveryPolicyState } from "../delivery/delivery-policy.ts";
import { readDeliveryPolicy } from "../delivery/delivery-policy.ts";
import type { DashboardSettingsService } from "../store/dashboard-settings.ts";
import { buildPromptBoardContext } from "../store/prompt-board-context.ts";
import type { FactoryRepository } from "../store/repository.ts";
import type { FactorySnapshotService } from "../store/snapshots.ts";
import type { WorkspaceRegistry } from "../store/workspaces.ts";
import {
  readSessionsConfig,
  type FactoryPluginConfig,
} from "./config.ts";
import type { PromptTemplates } from "../../shared/prompts.ts";
import { buildPromptPluginContext } from "./prompt-plugin-context.ts";

export interface PromptBoardReaderInput {
  readonly config: FactoryPluginConfig;
  readonly repository: FactoryRepository;
  readonly registry: WorkspaceRegistry;
  readonly snapshots: FactorySnapshotService;
  readonly dashboard: DashboardSettingsService;
}

export type PromptBoardReader = (
  workspaceId: string,
  ticketId: string,
  policy?: DeliveryPolicyState,
  settings?: Awaited<ReturnType<DashboardSettingsService["read"]>>,
) => Promise<PromptBoardContext>;

/** Composes the one host-owned board snapshot used by every prompt dispatch. */
export function createPromptBoardReader(input: PromptBoardReaderInput): PromptBoardReader {
  const pendingReads = new Map<string, Promise<{
    readonly snapshot: Awaited<ReturnType<FactorySnapshotService["refresh"]>>;
    readonly settings: Awaited<ReturnType<DashboardSettingsService["read"]>>;
  }>>();
  const readInputs = (workspaceId: string) => {
    const existing = pendingReads.get(workspaceId);
    if (existing) return existing;
    const pending = Promise.all([
      input.snapshots.refresh(workspaceId),
      input.dashboard.read(workspaceId, { fresh: true }),
    ]).then(([snapshot, settings]) => ({ snapshot, settings })).finally(() => {
      if (pendingReads.get(workspaceId) === pending) pendingReads.delete(workspaceId);
    });
    pendingReads.set(workspaceId, pending);
    return pending;
  };

  return async (workspaceId, ticketId, observedPolicy, observedSettings) => {
    let policy = observedPolicy;
    const fresh = await readDeliveryPolicy({
      read: async (_workspaceId, request) => input.repository.readFresh(_workspaceId, request),
    }, workspaceId).catch(() => undefined);
    if (!fresh?.ok) {
      return unavailableBoardContext(workspaceId, "Board delivery policy could not be revalidated");
    }
    if (observedPolicy) {
      const observed = observedPolicy.status === "initialized"
        ? observedPolicy.revision
        : observedPolicy.status;
      const current = fresh.state.status === "initialized"
        ? fresh.state.revision
        : fresh.state.status;
      if (observed !== current) {
        return unavailableBoardContext(workspaceId, "Board delivery policy changed after dispatch was planned");
      }
    }
    policy = fresh.state;
    try {
      const resolved = observedSettings
        ? { snapshot: await input.snapshots.refresh(workspaceId), settings: observedSettings }
        : await readInputs(workspaceId);
      const display = input.registry.resolve(workspaceId).display;
      return buildPromptBoardContext({
        workspaceId,
        ticketId,
        snapshot: resolved.snapshot,
        settings: resolved.settings,
        policy,
        ...(display ? { workspaceDisplay: display } : {}),
        ...(input.config.columns ? { pluginColumns: input.config.columns } : {}),
        ...(input.config.scheduler ? { pluginScheduler: input.config.scheduler } : {}),
        pluginSessions: input.config.sessions ?? readSessionsConfig({}).config!,
        pluginDeferrals: input.config.deferrals,
      });
    } catch {
      return unavailableBoardContext(workspaceId, "Board context could not be read");
    }
  };
}

/** Resolves template overrides and board context in the same host operation. */
export function createPromptPlanReader(input: {
  readonly config: FactoryPluginConfig;
  readonly dashboard: DashboardSettingsService;
  readonly board: PromptBoardReader;
}): (
  workspaceId: string,
  ticket: { readonly id: string },
  policy: DeliveryPolicyState,
) => Promise<{
  readonly prompts: Partial<PromptTemplates> & {
    readonly actions?: readonly {
      readonly title: string;
      readonly text: string;
      readonly confirm: boolean;
      readonly icon?: string;
    }[];
  };
  readonly context: {
    readonly board: PromptBoardContext;
    readonly plugin: ReturnType<typeof buildPromptPluginContext>;
  };
}> {
  return async (workspaceId, ticket, policy) => {
    const plugin = buildPromptPluginContext(input.config);
    try {
      const settings = await input.dashboard.read(workspaceId, { fresh: true });
      return {
        prompts: { ...(input.config.prompts ?? {}), ...(settings.prompts ?? {}) },
        context: {
          board: await input.board(workspaceId, ticket.id, policy, settings),
          plugin,
        },
      };
    } catch {
      return {
        prompts: { ...(input.config.prompts ?? {}) },
        context: {
          board: unavailableBoardContext(workspaceId, "Board settings could not be read"),
          plugin,
        },
      };
    }
  };
}
