import { asRecord } from "./helpers.ts";
import type { OrderKind, PromptDescriptor } from "../order-record.ts";
import type { DispatchOrderContext, TicketSessionGuard } from "../session-launch.ts";
import type { TransportContext } from "./snapshot-coordinator.ts";

export const UNHANDLED_MUTATION = Symbol("unhandled mutation");

export type MutationControllerScope = TransportContext & {
  readonly launchAttempts: Map<string, string>;
  readonly startsInFlight: Map<string, Promise<unknown>>;
  readonly recoveriesInFlight: Map<string, Promise<unknown>>;
  readonly recoveryReceipts: Map<string, string>;
  readonly resumesInFlight: Map<string, Promise<unknown>>;
  readonly discussionsInFlight: Map<string, Promise<unknown>>;
  readonly discussionAttempts: Map<string, string>;
  readonly ticketSessionGuard: TicketSessionGuard;
  readonly startClaim: { run<T>(identity: string, work: () => Promise<T>): Promise<T> };
  dispatchFacts(
    workspaceId: string,
    issueId: string,
    live: Awaited<ReturnType<TransportContext["liveRowOf"]>>,
    kind: OrderKind,
    prompt: PromptDescriptor,
    actionIdentity?: string,
  ): Promise<DispatchOrderContext>;
};

export function integrationAgentOf(policy: { readonly integration?: unknown }, assignee: string): string {
  const agent = asRecord(policy.integration)?.agent;
  const configured = typeof agent === "string" ? agent.trim() : "";
  return configured && configured !== "inherit" ? configured : assignee;
}
