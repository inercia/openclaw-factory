/**
 * Applies a confirmed scope plan one record at a time.
 *
 * A batch is not a transaction. The plan is frozen when the dialog opens, the
 * whole scope is re-read once before any write, and every record carries a
 * supported guard: status writes use the observed status (`--if-status`), which
 * is the atomic guard bd offers. `bd delete` has no guard of its own, so a
 * cascade delete re-asserts each record's status with a same-status guarded
 * write immediately before deleting it and reports what changed instead of
 * overwriting it.
 *
 * The same engine serves one card and a multi-selection. A selected card that
 * is also below another selected card is one record in the hierarchy, so the
 * delete still removes it before its parent.
 *
 * Deletion walks leaves first and stops at any record whose descendant stayed
 * behind: an ancestor is never removed while a descendant survives.
 */

import { fetchTicketChildren } from "../factory/body.ts";
import { ticketLinkOfRow } from "../factory/session-link.ts";
import { loadFactory } from "./loading.ts";
import { archiveFactoryCard, deleteFactoryCard, moveFactoryCard } from "./mutations.ts";
import { getFactoryState, type FactoryClientContext } from "./runtime.ts";
import type { FactoryCascadeReport, FactoryCascadeSkipReason, FactoryStatus } from "./types.ts";
import { scopePlanOf, type DescendantPlan, type ScopeNode, type ScopePlan } from "./descendants.ts";

export type CascadeContext = FactoryClientContext & {
  /** Every session row the page knows; used to leave active work alone. */
  sessions: readonly unknown[];
  workspaceId?: string | undefined;
};

export function emptyCascadeReport(): FactoryCascadeReport {
  return {
    moved: [],
    archived: [],
    deleted: [],
    unchanged: [],
    skipped: [],
    conflicts: [],
    failed: [],
  };
}

function messageOf(context: CascadeContext): string | undefined {
  return getFactoryState(context.host).error ?? undefined;
}

/** Work this cascade must not touch: an active session, an archive, a write. */
function protectedReason(context: CascadeContext, id: string): FactoryCascadeSkipReason | null {
  const state = getFactoryState(context.host);
  if (state.busyCardIds.has(id)) return "busy";
  const card = state.cards.find((candidate) => candidate.id === id);
  if (card?.metadata?.archivedAt) return "archived";
  // A start that never settled is active even before the listing catches up.
  if (
    card?.status === "in_progress" &&
    (card.sessionKey ?? card.execution?.sessionKey) &&
    (card.runId ?? card.execution?.runId)
  ) {
    return "active";
  }
  const workspaceId = context.workspaceId ?? state.workspaceId;
  for (const row of context.sessions) {
    const link = ticketLinkOfRow(row);
    if (!link || link.ticketId !== id) continue;
    if (workspaceId !== undefined && link.workspaceId !== workspaceId) continue;
    const status = (row as { status?: unknown }).status;
    if (
      (row as { hasActiveRun?: unknown }).hasActiveRun === true ||
      status === "running" ||
      status === "queued"
    ) {
      return "active";
    }
  }
  return null;
}

function nodesOf(plan: ScopePlan): Map<string, ScopeNode> {
  return new Map([...plan.roots, ...plan.records].map((node) => [node.id, node]));
}

/** Every record below `rootId`, directly or through another record. */
function subtreeOf(rootId: string, byId: Map<string, ScopeNode>): Set<string> {
  const result = new Set<string>();
  const stack = [...(byId.get(rootId)?.childIds ?? [])];
  while (stack.length) {
    const id = stack.pop();
    if (!id || result.has(id)) continue;
    result.add(id);
    const node = byId.get(id);
    if (node) stack.push(...node.childIds);
  }
  return result;
}

/**
 * Re-reads every direct-children set in the frozen plan before any write.
 *
 * A new or vanished descendant would make the preview a lie: a delete would
 * leave a child behind, and a move would silently miss it. Nothing is written
 * when this check fails.
 */
async function verifyPlanScope(
  context: CascadeContext,
  plan: Pick<ScopePlan, "roots" | "records">,
): Promise<{ ok: true } | { ok: false; conflicts: string[]; unreadable: string[] }> {
  const conflicts: string[] = [];
  const unreadable: string[] = [];
  if (!context.client) {
    const ids = [...plan.roots, ...plan.records].map((node) => node.id);
    return { ok: false, conflicts: [], unreadable: ids };
  }
  for (const node of [...plan.roots, ...plan.records]) {
    const { children, childrenError } = await fetchTicketChildren(context.client, node.id);
    if (childrenError) {
      unreadable.push(node.id);
      continue;
    }
    const expected = new Set(node.childIds);
    const actual = new Set(children.map((child) => child.id));
    if (expected.size !== actual.size || [...expected].some((childId) => !actual.has(childId))) {
      conflicts.push(node.id);
    }
  }
  return conflicts.length || unreadable.length
    ? { ok: false, conflicts, unreadable }
    : { ok: true };
}

function recordScopeFailure(
  report: FactoryCascadeReport,
  scope: { conflicts: string[]; unreadable: string[] },
): void {
  for (const id of scope.conflicts) report.conflicts.push({ id, message: "children-changed" });
  for (const id of scope.unreadable) report.failed.push({ id, message: "unreadable" });
}

function recordMoveOutcome(
  report: FactoryCascadeReport,
  context: CascadeContext,
  id: string,
  outcome: Awaited<ReturnType<typeof moveFactoryCard>>,
): boolean {
  if (outcome === "moved") {
    report.moved.push(id);
    return true;
  }
  if (outcome === "conflict") {
    report.conflicts.push({ id, message: messageOf(context) ?? "changed" });
  } else if (outcome === "skipped") {
    report.skipped.push({ id, reason: "busy" });
  } else {
    report.failed.push({ id, message: messageOf(context) ?? "move-failed" });
  }
  return false;
}

export interface MovePlanOptions {
  includeDescendants: boolean;
  /** Re-read every child set before writing; a bulk scope asks for this. */
  revalidate?: boolean;
  /** Drop position for one root only; a multi-selection has no manual order. */
  beforeCardId?: string | null;
  boardFilter?: string;
}

export async function applyMovePlan(
  context: CascadeContext,
  plan: ScopePlan,
  target: FactoryStatus,
  options: MovePlanOptions,
): Promise<FactoryCascadeReport> {
  const report = emptyCascadeReport();
  const byId = nodesOf(plan);
  const retained = new Set<string>();
  if (options.includeDescendants && options.revalidate) {
    const scope = await verifyPlanScope(context, plan);
    if (!scope.ok) {
      recordScopeFailure(report, scope);
      return report;
    }
  }
  // With descendants included every record moves; otherwise only the records
  // the person selected, including a selected card below another selected one.
  const records = options.includeDescendants
    ? [...plan.records]
    : plan.records.filter((node) => node.selected);
  if (records.length) {
    // Closing is refused while children are open, so a close walks leaves
    // first. Every other status has no ordering requirement.
    const ordered =
      target === "closed"
        ? records.sort((left, right) => right.depth - left.depth)
        : records.sort((left, right) => left.depth - right.depth);
    for (const node of ordered) {
      if (node.status === target) {
        report.unchanged.push(node.id);
        continue;
      }
      if (target === "closed" && node.status === "blocked") {
        // A blocked record is never force-closed as a side effect.
        report.skipped.push({ id: node.id, reason: "blocked" });
        retained.add(node.id);
        continue;
      }
      // A selected card below another selected card is still a card the person
      // pointed at; an unselected descendant keeps the protected-work guard.
      if (!node.selected) {
        const reason = protectedReason(context, node.id);
        if (reason) {
          report.skipped.push({ id: node.id, reason });
          retained.add(node.id);
          continue;
        }
      }
      const outcome = await moveFactoryCard({
        ...context,
        cardId: node.id,
        status: target,
        expectedStatus: node.status,
        // The batch report owns this record's outcome; no global error.
        quiet: true,
        ...(node.observedUpdatedAt !== undefined
          ? { expectedUpdatedAt: node.observedUpdatedAt }
          : {}),
        position: 0,
      });
      if (!recordMoveOutcome(report, context, node.id, outcome)) retained.add(node.id);
    }
  }
  for (const root of plan.roots) {
    // A close cannot land while a descendant stays open; bd would refuse it
    // anyway, so the root is reported instead of attempted.
    if (target === "closed" && [...subtreeOf(root.id, byId)].some((id) => retained.has(id))) {
      report.skipped.push({ id: root.id, reason: "descendant-left-behind" });
      continue;
    }
    if (root.status === target) {
      report.unchanged.push(root.id);
      continue;
    }
    const outcome = await moveFactoryCard({
      ...context,
      cardId: root.id,
      status: target,
      expectedStatus: root.status,
      quiet: true,
      ...(root.observedUpdatedAt !== undefined
        ? { expectedUpdatedAt: root.observedUpdatedAt }
        : {}),
      ...(options.beforeCardId !== undefined && plan.roots.length === 1
        ? {
            beforeCardId: options.beforeCardId,
            boardFilter: options.boardFilter ?? getFactoryState(context.host).boardFilter,
          }
        : { position: 0 }),
    });
    recordMoveOutcome(report, context, root.id, outcome);
  }
  return report;
}

export interface ArchivePlanOptions {
  includeDescendants: boolean;
  /** Re-read every child set before writing; a bulk scope asks for this. */
  revalidate?: boolean;
}

/**
 * Archive is the store's deferred status. The selected cards keep the same
 * per-record guard as every other write; a descendant already deferred is
 * reported as unchanged instead of being written again.
 */
export async function applyArchivePlan(
  context: CascadeContext,
  plan: ScopePlan,
  options: ArchivePlanOptions,
): Promise<FactoryCascadeReport> {
  const report = emptyCascadeReport();
  if (options.includeDescendants && options.revalidate) {
    const scope = await verifyPlanScope(context, plan);
    if (!scope.ok) {
      recordScopeFailure(report, scope);
      return report;
    }
  }
  const archiveNode = async (node: ScopeNode): Promise<void> => {
    if (node.status === "deferred") {
      report.unchanged.push(node.id);
      return;
    }
    if (!node.selected) {
      const reason = protectedReason(context, node.id);
      if (reason) {
        report.skipped.push({ id: node.id, reason });
        return;
      }
    }
    const applied = await archiveFactoryCard({
      ...context,
      cardId: node.id,
      archived: true,
      expectedStatus: node.status,
      quiet: true,
      ...(node.observedUpdatedAt !== undefined
        ? { expectedUpdatedAt: node.observedUpdatedAt }
        : {}),
    });
    if (applied) {
      report.archived.push(node.id);
      return;
    }
    report.failed.push({ id: node.id, message: messageOf(context) ?? "archive-failed" });
  };
  const records = options.includeDescendants
    ? [...plan.records]
    : plan.records.filter((node) => node.selected);
  for (const node of records.sort((left, right) => left.depth - right.depth)) {
    await archiveNode(node);
  }
  for (const root of plan.roots) await archiveNode(root);
  return report;
}

async function deleteRecord(
  context: CascadeContext,
  record: Pick<ScopeNode, "id" | "status" | "observedUpdatedAt">,
): Promise<{ deleted: true } | { deleted: false; kind: "conflict" | "skipped" | "failed"; message?: string }> {
  // A same-status guarded write is the only atomic revalidation bd offers:
  // `bd update --status X --if-status X` fails when the record moved.
  const guard = await moveFactoryCard({
    ...context,
    cardId: record.id,
    status: record.status,
    expectedStatus: record.status,
    quiet: true,
    ...(record.observedUpdatedAt !== undefined
      ? { expectedUpdatedAt: record.observedUpdatedAt }
      : {}),
    position: 0,
  });
  if (guard === "conflict") {
    return { deleted: false, kind: "conflict", message: messageOf(context) ?? "changed" };
  }
  if (guard === "skipped") return { deleted: false, kind: "skipped" };
  if (guard === "failed") {
    return { deleted: false, kind: "failed", message: messageOf(context) ?? "delete-guard" };
  }
  const result = await deleteFactoryCard({ ...context, cardId: record.id, quiet: true });
  if (result) return { deleted: true };
  return { deleted: false, kind: "failed", message: messageOf(context) ?? "delete-failed" };
}

function recordDeleteOutcome(
  report: FactoryCascadeReport,
  id: string,
  result: Awaited<ReturnType<typeof deleteRecord>>,
): boolean {
  if (result.deleted) {
    report.deleted.push(id);
    return true;
  }
  if (result.kind === "conflict") report.conflicts.push({ id, message: result.message ?? "changed" });
  else if (result.kind === "skipped") report.skipped.push({ id, reason: "busy" });
  else report.failed.push({ id, message: result.message ?? "delete-failed" });
  return false;
}

export interface DeletePlanOptions {
  includeDescendants: boolean;
}

export async function applyDeletePlan(
  context: CascadeContext,
  plan: ScopePlan,
  options: DeletePlanOptions,
): Promise<FactoryCascadeReport> {
  const report = emptyCascadeReport();
  if (!options.includeDescendants) {
    // Only the selected cards: the existing per-record delete, including the
    // relationship cleanup, which bd reports as orphaned dependents. Selected
    // cards that sit below another selected card still go first.
    const selected = [...plan.roots, ...plan.records.filter((node) => node.selected)].sort(
      (left, right) => right.depth - left.depth,
    );
    const scopeIds = new Set(selected.map((node) => node.id));
    const retained = new Set<string>();
    for (const node of selected) {
      if (node.childIds.some((id) => scopeIds.has(id) && retained.has(id))) {
        report.skipped.push({ id: node.id, reason: "descendant-left-behind" });
        retained.add(node.id);
        continue;
      }
      const result = await deleteFactoryCard({
        ...context,
        cardId: node.id,
        quiet: true,
        ...(node.observedUpdatedAt !== undefined
          ? { expectedUpdatedAt: node.observedUpdatedAt }
          : {}),
      });
      if (result) {
        report.deleted.push(node.id);
      } else {
        report.failed.push({ id: node.id, message: messageOf(context) ?? "delete-failed" });
        retained.add(node.id);
      }
    }
    return report;
  }
  const scope = await verifyPlanScope(context, plan);
  if (!scope.ok) {
    recordScopeFailure(report, scope);
    return report;
  }
  const nodes = [...plan.roots, ...plan.records].sort((left, right) => right.depth - left.depth);
  const scopeIds = new Set(nodes.map((node) => node.id));
  const retained = new Set<string>();
  for (const node of nodes) {
    if (!node.selected) {
      const reason = protectedReason(context, node.id);
      if (reason) {
        report.skipped.push({ id: node.id, reason });
        retained.add(node.id);
        continue;
      }
    }
    if (node.childIds.some((id) => scopeIds.has(id) && retained.has(id))) {
      // A descendant stayed behind: deleting this record would orphan it.
      report.skipped.push({ id: node.id, reason: "descendant-left-behind" });
      retained.add(node.id);
      continue;
    }
    if (!recordDeleteOutcome(report, node.id, await deleteRecord(context, node))) {
      retained.add(node.id);
    }
  }
  return report;
}

/** The single-card move flow keeps its old entry point. */
export async function applyMoveScope(
  context: CascadeContext,
  plan: DescendantPlan,
  target: FactoryStatus,
  options: MovePlanOptions,
): Promise<FactoryCascadeReport> {
  return applyMovePlan(context, scopePlanOf(plan), target, options);
}

/** The single-card delete flow keeps its old entry point. */
export async function applyDeleteScope(
  context: CascadeContext,
  plan: DescendantPlan,
  options: DeletePlanOptions,
): Promise<FactoryCascadeReport> {
  return applyDeletePlan(context, scopePlanOf(plan), options);
}

/** Reads the store again so the board shows what actually persisted. */
export async function refreshAfterCascade(context: CascadeContext): Promise<void> {
  if (!context.client) return;
  await loadFactory({ host: context.host, client: context.client, force: true });
}
