import {
  NativePrAutomationCoordinator,
  type NativePrAutomationTarget,
} from "../delivery/native-pr-automations.ts";
import type { PrObservationStore } from "../scheduler/pr-observation-store.ts";
import type { FactorySchedulerCronService } from "../scheduler/scheduler-automation-declare.ts";

interface NativeAutomationCard {
  readonly id: string;
  readonly status: string;
  readonly agentId?: string;
  readonly delivery?: {
    readonly revision?: string;
    readonly primarySession?: { readonly sessionKey: string; readonly agentId?: string };
    readonly publication?: {
      readonly publishingSessionKey: string;
      readonly pullRequestUrl: string;
      readonly repositoryId: string;
      readonly workspacePath: string;
      readonly branch?: string;
    };
  };
}

function composeNativePrAutomations(input: {
  readonly workspaceIds: () => readonly string[];
  readonly readCards: (workspaceId: string) => Promise<readonly NativeAutomationCard[]>;
  readonly prObservations: PrObservationStore;
  readonly requestPass: () => Promise<unknown>;
  readonly isCurrent: () => boolean;
}): NativePrAutomationCoordinator {
  return new NativePrAutomationCoordinator({
    readTickets: async (): Promise<readonly NativePrAutomationTarget[]> => {
      const tickets: NativePrAutomationTarget[] = [];
      for (const workspaceId of input.workspaceIds()) {
        for (const card of await input.readCards(workspaceId)) {
          const delivery = card.delivery;
          const primary = delivery?.primarySession;
          const publication = delivery?.publication;
          if (!primary?.sessionKey || !primary.agentId || !card.agentId ||
              !publication?.pullRequestUrl || !publication.workspacePath ||
              publication.publishingSessionKey !== primary.sessionKey || card.status === "closed") continue;
          tickets.push({
            workspaceId,
            ticketId: card.id,
            status: card.status,
            assignee: card.agentId,
            agentId: primary.agentId,
            sessionKey: primary.sessionKey,
            pullRequestUrl: publication.pullRequestUrl,
            repositoryId: publication.repositoryId,
            workspacePath: publication.workspacePath,
            ...(publication.branch ? { branch: publication.branch } : {}),
            ...(delivery?.revision ? { evidenceRevision: delivery.revision } : {}),
          });
        }
      }
      return tickets;
    },
    markDue: async ({ workspaceId, ticketId, pullRequestUrl, now }) => {
      await input.prObservations.markDue({ workspaceId, ticketId, pullRequestUrl, now });
    },
    requestPass: input.requestPass,
    isCurrent: input.isCurrent,
  });
}

export function attachNativePrAutomations<R, T extends {
  tick(): Promise<unknown>;
  startService(ctx: any): Promise<boolean>;
}>(service: T, input: {
  readonly workspaceIds: () => readonly string[];
  readonly readCards: (workspaceId: string) => Promise<readonly NativeAutomationCard[]>;
  readonly prObservations?: PrObservationStore;
  readonly isCurrent: () => boolean;
  readonly resolveCron: (ctx: unknown) => FactorySchedulerCronService | null;
  readonly reconcilerConfirmations: R;
}): T & {
  readonly reconcilerConfirmations: R;
  readonly nativePrAutomations?: NativePrAutomationCoordinator;
} {
  const nativePrAutomations = input.prObservations
    ? composeNativePrAutomations({
        workspaceIds: input.workspaceIds,
        readCards: input.readCards,
        prObservations: input.prObservations,
        requestPass: () => service.tick(),
        isCurrent: input.isCurrent,
      })
    : undefined;
  const startService = service.startService.bind(service);
  return Object.assign(service, {
    reconcilerConfirmations: input.reconcilerConfirmations,
    ...(nativePrAutomations ? { nativePrAutomations } : {}),
    startService: async (ctx: any) => {
      nativePrAutomations?.setCron(input.resolveCron(ctx));
      return startService(ctx);
    },
  });
}
