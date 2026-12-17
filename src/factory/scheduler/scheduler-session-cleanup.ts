import {
  readLinkedSessionScan,
  type SessionLinkClient,
} from "../../shared/session-link.ts";
import {
  decideSessionCleanup,
  planSessionCleanup,
  type PlanSessionCleanupInput,
} from "../../shared/session-cleanup.ts";
import {
  guardedSessionDelete,
  probeGuardedSessionDelete,
  sessionDeleteFence as fence,
  sessionDeleteMessage as messageOf,
  type GuardedSessionDeleteClient,
} from "../sessions/guarded-session-delete.ts";
import type { SchedulerGatewayRuntime } from "./scheduler-host.ts";

const BATCH_SIZE = 20;

/** One bounded pass. The cursor rotates past retained sessions between ticks. */
export async function cleanupSchedulerSessions(input: {
  readonly workspaceId: string;
  readonly gateway?: SchedulerGatewayRuntime;
  readonly cursor?: string;
  readonly isCurrent: () => boolean;
  readonly resolveTicket: PlanSessionCleanupInput["resolveTicket"];
  readonly log: (message: string) => void;
}): Promise<string | undefined> {
  const { workspaceId, gateway, resolveTicket, log } = input;
  const report = (message: string) => log(`scheduled session cleanup (${workspaceId}): ${message}`);
  if (!gateway?.request) {
    report("skipped: Gateway request capability unavailable");
    return input.cursor;
  }
  const client: SessionLinkClient & GuardedSessionDeleteClient = {
    request: async <T = unknown>(method: string, params?: unknown, options?: { scopes?: string[] }) =>
      await gateway.request!(method, params as Record<string, unknown>, options) as T,
  };
  const remove = (key: string, guards: NonNullable<ReturnType<typeof fence>>) =>
    guardedSessionDelete(client, key, guards);

  // A blank key cannot identify a session. The handler's exact rejection
  // proves authorization and schema acceptance of all guards, without a write.
  const unavailable = await probeGuardedSessionDelete(client);
  if (unavailable) {
    report(`skipped: ${unavailable}`);
    return input.cursor;
  }

  const scan = await readLinkedSessionScan(client);
  const scoped = scan.linked.filter((row) => row.link.workspaceId === workspaceId);
  const keys = [...new Set(scoped.map((row) => row.key))].sort();
  const cursor = input.cursor;
  const start = cursor === undefined ? 0 : keys.findIndex((key) => key > cursor);
  const batchKeys = new Set(keys.slice(Math.max(0, start), Math.max(0, start) + BATCH_SIZE));
  const batch = scoped.filter((row) => batchKeys.has(row.key));
  const plan = await planSessionCleanup({ workspaceId, sessions: batch, resolveTicket });
  const candidates = plan.items.flatMap((item, index) => {
    const guards = fence(batch[index]!);
    return item.action === "delete" && guards ? [{ item, guards }] : [];
  });
  let skipped = plan.items.length - candidates.length + scan.unknownRows.length;
  let conflicts = 0;
  let failed = 0;
  let deleted = 0;
  report(`planned: delete=${candidates.length}, skipped=${skipped}`);
  try {
    for (const { item, guards } of candidates) {
      if (!input.isCurrent()) {
        skipped += 1;
        continue;
      }
      try {
        const ticket = await resolveTicket(workspaceId, item.ticketId);
        const live = await readLinkedSessionScan(client);
        const matches = live.linked.filter((row) => row.key === item.key);
        const [row] = matches;
        if (!row || matches.length !== 1 || batch.filter((entry) => entry.key === item.key).length !== 1 ||
            live.unknownRows.some((unknown) => unknown.key === item.key) ||
            row.link.workspaceId !== workspaceId || row.link.ticketId !== item.ticketId ||
            row.sessionId !== guards.expectedSessionId || row.lifecycleRevision !== guards.expectedLifecycleRevision ||
            row.updatedAt !== guards.expectedSessionUpdatedAt ||
            decideSessionCleanup({ session: row, ticket }).action !== "delete") {
          conflicts += 1;
          continue;
        }
        if (!input.isCurrent()) {
          skipped += 1;
          continue;
        }
        const result = await remove(row.key, guards) as { deleted?: boolean } | undefined;
        if (result?.deleted === true) deleted += 1;
        else if (result?.deleted === false) conflicts += 1;
        else failed += 1;
      } catch (error) {
        if (/changed before deletion|is still active/.test(messageOf(error))) conflicts += 1;
        else failed += 1;
      }
    }
  } finally {
    report(`outcome: deleted=${deleted}, skipped=${skipped}, failed=${failed}, conflicts=${conflicts}`);
  }
  return [...batchKeys].at(-1);
}
