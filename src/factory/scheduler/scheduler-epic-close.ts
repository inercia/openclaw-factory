import { decodeListPayload, parseBoardMarker } from "../store/decode.ts";
import { readDeliveryEvidenceMetadata } from "../delivery/delivery-evidence.ts";
import { readDeliveryPolicy } from "../delivery/delivery-policy.ts";
import { decideDeliveryTransition } from "../delivery/delivery-transitions.ts";
import { projectBoards } from "../store/project.ts";
import type { FactoryRepository } from "../store/repository.ts";
import type { SchedulerScope } from "../../shared/scheduler.ts";
import type { SessionLinkIndex } from "../../shared/scheduler-discovery.ts";
import { assertWritableStatus } from "../store/write-commands.ts";

const MAX_CLOSE_ATTEMPTS = 8;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function eligibleEpics(payload: unknown, scope: SchedulerScope) {
  const decoded = decodeListPayload(payload);
  if (decoded.diagnostics.some(({ code }) => code === "invalid_row" || code === "invalid_dependency")) {
    throw new Error("the issue list is incomplete");
  }
  const projection = projectBoards(decoded.issues);
  const scoped = [
    ...(scope.allBoards ? projection.unfiled : []),
    ...projection.boards
      .filter((board) => scope.allBoards || board.key === scope.boardFilter)
      .flatMap((board) => board.issues),
  ];
  const scopedIds = new Set(scoped.map((row) => row.id));
  const children = new Map<string, typeof scoped>();
  for (const row of decoded.issues) {
    const parents = new Set([
      row.parentId,
      ...(row.dependencies ?? []).filter((edge) => edge.type === "parent-child")
        .map((edge) => edge.dependsOnId),
    ]);
    parents.delete(undefined);
    for (const parent of parents) {
      if (!parent) continue;
      const siblings = children.get(parent) ?? [];
      siblings.push(row);
      children.set(parent, siblings);
    }
  }
  return new Map(scoped.flatMap((row) => {
    const direct = children.get(row.id);
    if (row.issueType !== "epic" || row.status === "closed" || !direct?.length ||
        !direct.every((child) => scopedIds.has(child.id) && child.status === "closed")) return [];
    return [[row.id, { status: row.status, children: direct.map((child) => child.id).sort() }] as const];
  }));
}

export async function closeCompletedEpics(input: {
  readonly repository: Pick<FactoryRepository, "readFresh" | "write">;
  readonly workspaceId: string;
  readonly scope: SchedulerScope;
  readonly enabled: () => Promise<boolean>;
  readonly supportsGuardedClose: () => Promise<boolean>;
  readonly isCurrent: () => boolean;
  readonly readLinks: () => Promise<SessionLinkIndex>;
  readonly log: (message: string) => void;
  readonly invalidate: () => void;
}): Promise<void> {
  const { repository, workspaceId, scope, log } = input;
  const prefix = `scheduled epic closure (${workspaceId})`;
  if (!input.isCurrent() || !(await input.enabled())) return;
  const readCandidates = async () => {
    const list = await repository.readFresh(workspaceId, { command: "list" });
    if (!list.ok) throw list.error;
    return eligibleEpics(list.value, scope);
  };
  const planned = [...await readCandidates()].slice(0, MAX_CLOSE_ATTEMPTS);
  if (!planned.length) return;
  if (!(await input.supportsGuardedClose())) {
    log(`${prefix} skipped: guarded status capability could not be verified`);
    return;
  }
  log(`${prefix}: planned=${planned.length}`);
  const counts = { closed: 0, skipped: 0, conflicted: 0, failed: 0 };

  for (const [id, original] of planned) {
    try {
      const policy = await readDeliveryPolicy({ read: repository.readFresh }, workspaceId);
      const links = await input.readLinks();
      const busy = [...links.values()].some((session) =>
        session.link.workspaceId === workspaceId && session.link.ticketId === id &&
        (session.hasActiveRun === true || session.status === "queued" || session.status === "running" ||
          (session.archived !== true && session.hasActiveRun !== false)));
      const fresh = (await readCandidates()).get(id);
      if (!fresh || fresh.status !== original.status ||
          fresh.children.join("\0") !== original.children.join("\0")) {
        counts.conflicted++;
        continue;
      }
      const show = await repository.readFresh(workspaceId, { command: "show", id });
      const row = show.ok && Array.isArray(show.value) && show.value.length === 1 ? show.value[0] : undefined;
      const children = await repository.readFresh(workspaceId, { command: "children", id });
      if (!isRecord(row) || row.id !== id || row.issue_type !== "epic" || row.status !== fresh.status ||
          !children.ok || !Array.isArray(children.value) ||
          !children.value.every((child) => isRecord(child) && typeof child.id === "string" && child.status === "closed") ||
          children.value.map((child) => child.id).sort().join("\0") !== fresh.children.join("\0")) {
        counts.conflicted++;
        continue;
      }
      const marker = parseBoardMarker(row.metadata);
      const reserved = isRecord(row.metadata) && Boolean(row.metadata["factory.scheduler"]);
      if (marker.marker || marker.problem || reserved || !policy.ok || busy || !decideDeliveryTransition({
        policyState: policy.state,
        evidenceState: readDeliveryEvidenceMetadata(row.metadata),
        from: fresh.status,
        to: "closed",
        isContainer: true,
        openChildren: 0,
      }).allowed || !(await input.enabled()) || !input.isCurrent()) {
        counts.skipped++;
        continue;
      }
      // Beads guards the epic status, not the exact child membership. The fresh
      // reads above narrow that window; never retry a conflicting write here.
      const result = await repository.write(workspaceId, {
        kind: "status",
        id,
        expectedStatus: assertWritableStatus(fresh.status),
        status: "closed",
        reason: "Factory scheduler: all direct children were closed.",
      });
      input.invalidate();
      if (result.ok) counts.closed++;
      else if (result.error.code === "conflict") counts.conflicted++;
      else {
        counts.failed++;
        log(`${prefix}: ${id}: ${result.error.message}`);
      }
    } catch (error) {
      counts.failed++;
      log(`${prefix}: ${id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  log(`${prefix}: closed=${counts.closed} skipped=${counts.skipped} conflicted=${counts.conflicted} failed=${counts.failed}`);
}
