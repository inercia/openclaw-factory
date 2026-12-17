import { requestsManagedWorktree } from "./worktree-intent.js";
import {
  classifyTicketExecution,
  type TicketExecutionRejection,
} from "./ticket-execution-mode.js";

/**
 * The one leaf-first ranking for scheduler candidates.
 *
 * The automatic pass (browser/lib/factory/scheduler-pass.ts) and the backend
 * `factory.viewer.scheduler.orders` read both call this module; Next calls the
 * same pass with one slot, so there is no second opinion about "next".
 *
 * It is dependency-free on purpose: no Node, no DOM, no store. Both bundles can
 * import it, and every rule below is testable with plain rows.
 *
 * A ticket's containment tree is a decision input, not a dependency:
 *
 * - A leaf is a node with no children, or whose children are all closed.
 * - A node with any non-closed child is a container even when its own status is
 *   open, so a parent is never started while its children are still being
 *   worked. Once its children close, the parent becomes a leaf again and can be
 *   selected — that is the unblocking case.
 * - Readiness is blocker-aware and supplied by the caller from `bd ready`, never
 *   inferred from a status or a dependency count. When that set is unavailable
 *   the result is explicitly "unavailable" and no candidate is offered.
 *
 * Dependency edges are deliberately not a second readiness signal: `bd ready`
 * already accounts for them, and two interpretations would be able to disagree.
 */

export interface RankingScope {
  readonly boardFilter: string;
  readonly allBoards: boolean;
}

/** A row of the workspace tree. Closed rows participate even when not candidates. */
export interface RankingRow {
  readonly id: string;
  readonly parentId?: string;
  readonly status: string;
  readonly type?: string;
  readonly priority: number;
  readonly createdAt: number;
  readonly closedAt?: number;
  readonly assignee?: string;
  readonly boardId?: string;
  readonly dependencies?: readonly RankingDependency[];
  /** Exact `factory.manualOnly=true`; other values do not block selection. */
  readonly manualOnly?: boolean;
  /** Ticket repository and checkout intent used before a launch is attempted. */
  readonly repository?: string;
  readonly worktreeMode?: "managed" | "none";
  readonly worktree?: string;
  readonly worktreeBranch?: string;
  readonly integrationOverride?: string;
  readonly integrationChoiceError?: string;
  readonly requirementError?: string;
  /** Decoded by the row builder; missing is not treated as proof of no evidence. */
  readonly hasCodeEvidence?: boolean;
}

export type RankingWorktreePolicy = "off" | "auto" | "required";

export interface RankingDependency {
  readonly type: string;
  readonly issueId: string;
  readonly dependsOnId: string;
}

/**
 * Blocker-aware readiness from `bd ready`. `unavailable` is a failure to read,
 * not an empty store: it must stop selection and be reported.
 */
export type RankingReadiness =
  | { readonly kind: "available"; readonly ids: ReadonlySet<string> }
  | { readonly kind: "unavailable"; readonly reason?: string };

export interface RankingInput {
  /** Every known row, not only the candidates: the tree needs closed children. */
  readonly rows: readonly RankingRow[];
  readonly scope: RankingScope;
  /** Factory already owned by this scheduler: tracked, reserved or session-linked. */
  readonly excluded?: readonly string[];
  /** null/undefined means the roster could not be read; do not gate on it. */
  readonly knownAgentIds?: readonly string[] | null;
  /** Effective workspace isolation policy; absent preserves the off default. */
  readonly worktreePolicy?: RankingWorktreePolicy;
  /** Configured capacity capped by the current call's launch limit. */
  readonly concurrency?: number;
  /** Normal ranking uses managed checkouts; direct is an explicit, exclusive fallback. */
  readonly selectionMode?: "isolated" | "exclusive-direct";
  /** Stable containment for stale managed-worktree reservations. */
  readonly parked?: ReadonlyMap<string, ParkedWorktreeReservation>;
  readonly readiness: RankingReadiness;
  /** No-checkout launches already active or reserved across scheduler instances. */
  readonly activeNoCheckout?: number;
  /** Dedicated no-checkout cap; absent preserves the default of one. */
  readonly noCheckoutMaxConcurrent?: number;
  /** Current epoch milliseconds, supplied by the caller so ranking stays pure. */
  readonly now: number;
}

export interface RankedChoice {
  readonly id: string;
  /** Why this ticket won, including every ranking signal that contributed. */
  readonly reason: string;
  readonly depth: number;
  readonly lastChild: boolean;
  /** Closed share of the other children of the same parent; 0 with no siblings. */
  readonly siblingCompletion: number;
  /** Average closed share across the ancestors' child sets; 0 at the roots. */
  readonly ancestorCompletion: number;
}

export interface RankingRejection {
  readonly id: string;
  readonly reason: string;
}

export interface ClosableContainer {
  readonly id: string;
  readonly reason: string;
}

export interface RankingResult {
  readonly choices: readonly RankedChoice[];
  /** Why otherwise plausible rows were not offered; presentation only. */
  readonly rejections: readonly RankingRejection[];
  /** Open epics whose children are all closed: close them, do not launch them. */
  readonly closable: readonly ClosableContainer[];
  readonly readiness: "available" | "unavailable";
  readonly readinessReason?: string;
}

/** Beyond this a parent chain is treated as broken instead of walked forever. */
export const MAX_TREE_DEPTH = 64;

// Integer weights keep the score stable in every runtime. A priority level is
// deliberately larger than any single non-priority signal or the capped age
// contribution. Priority is a strict tier for P0, and a score input otherwise.
/** One whole priority step; no single bounded non-priority signal outweighs it. */
export const PRIORITY_LEVEL_WEIGHT = 1_000;
/** Finishing the final child of a parent gets a modest tree-progress bonus. */
export const LAST_CHILD_WEIGHT = 120;
/** Deeper leaf work gets a small continuation bonus. */
export const DEPTH_WEIGHT = 20;
/** Prevents pathological trees from accumulating an arbitrary depth score. */
export const MAX_DEPTH_SCORE = 10;
/** Shared scale for fully completed sibling and ancestor child sets. */
export const COMPLETION_WEIGHT = 100;
/** Critical-path bonus for each distinct non-closed ticket transitively unblocked. */
export const UNBLOCK_WEIGHT = 100;
/** Caps hub influence below one priority step. */
export const MAX_UNBLOCK_COUNT = 4;
/** Rewards continuing work related to a recent or active ticket. */
export const RECENT_AFFINITY_WEIGHT = 300;
/** A completed relation is recent for this long. */
export const RECENT_WORK_WINDOW_MS = 48 * 60 * 60 * 1_000;
/** Age accrues in weekly steps instead of growing continuously. */
export const AGE_STEP_MS = 7 * 24 * 60 * 60 * 1_000;
/** Small starvation-prevention increment for each complete age step. */
export const AGE_STEP_WEIGHT = 10;
/** Hard age cap, intentionally far below a priority level. */
export const MAX_AGE_BONUS = 100;
/** Active statuses qualify for the recent-work relation regardless of timestamps. */
export const RECENT_WORK_STATUSES: ReadonlySet<string> = new Set([
  "in_progress",
  "in_review",
  "ready_to_integrate",
]);

export const NO_ISOLATED_CHECKOUT_REASON =
  "no isolated checkout (required for concurrent scheduling)" as const;
export const NO_CHECKOUT_CAPACITY_REASON = "no-checkout capacity reached" as const;

export function effectiveSchedulerConcurrency(
  capacity: number,
  launchLimit?: number,
): number {
  const normalizedCapacity = Number.isFinite(capacity)
    ? Math.max(0, Math.floor(capacity))
    : 0;
  if (launchLimit === undefined || !Number.isFinite(launchLimit)) return normalizedCapacity;
  return Math.min(normalizedCapacity, Math.max(0, Math.floor(launchLimit)));
}

export type SchedulerRejectionReason =
  | "not open"
  | "epic container"
  | "unassigned"
  | "outside the captured scope"
  | "assignee is not a Gateway agent"
  | "already managed"
  | "marked manual-only"
  | "container with open children"
  | "repository missing"
  | "managed worktree requires repository"
  | "legacy checkout metadata"
  | "delivery requirement conflict"
  | "code evidence present"
  | "no-checkout capacity reached"
  | typeof NO_ISOLATED_CHECKOUT_REASON
  | "managed worktree reservation is parked"
  | "not ready";

export interface ParkedWorktreeReservation {
  readonly ticketId: string;
  readonly worktreeName: string;
  readonly ownerKind: string;
  readonly ownerId: string;
  readonly reason: string;
  readonly parkedAt: string;
  readonly repair?: WorktreeRetirementAssistance;
}

export interface WorktreeRetirementAssistance {
  readonly redundant: boolean;
  readonly reason: string;
  readonly snapshotId?: string;
  readonly snapshotRef?: string;
  readonly snapshotOid?: string;
  readonly removedAt?: number;
  readonly retainedRef?: string;
  readonly retainedOid?: string;
  readonly command?: string;
}

export interface UnselectableContext {
  readonly scope: RankingScope;
  readonly knownAgentIds?: readonly string[] | null;
  readonly excluded?: ReadonlySet<string>;
  readonly hasOpenChildren?: boolean;
  readonly ready?: boolean;
  readonly worktreePolicy?: RankingWorktreePolicy;
  readonly concurrency?: number;
  readonly selectionMode?: "isolated" | "exclusive-direct";
  readonly parked?: ReadonlyMap<string, ParkedWorktreeReservation>;
}

/** One scheduler rejection predicate shared by ranking and card diagnostics. */
export function unselectableReason(
  row: RankingRow,
  context: UnselectableContext,
): SchedulerRejectionReason | undefined {
  if (row.status !== "open") return "not open";
  if (row.type === "epic") return "epic container";
  if (!row.assignee) return "unassigned";
  if (!context.scope.allBoards && row.boardId !== context.scope.boardFilter) {
    return "outside the captured scope";
  }
  if (context.knownAgentIds != null && !context.knownAgentIds.includes(row.assignee)) {
    return "assignee is not a Gateway agent";
  }
  if (context.excluded?.has(row.id)) return "already managed";
  if (row.manualOnly === true) return "marked manual-only";
  if (context.hasOpenChildren) return "container with open children";
  const managedRequested = requestsManagedWorktree(row.worktreeMode, context.worktreePolicy);
  if (context.selectionMode === "isolated" || context.selectionMode === "exclusive-direct") {
    if (context.selectionMode === "exclusive-direct" && row.worktreeMode !== "none") {
      return NO_ISOLATED_CHECKOUT_REASON;
    }
    if (context.selectionMode === "isolated" && row.integrationOverride === "none" &&
        !row.repository?.trim() && row.hasCodeEvidence === undefined) {
      return "code evidence present";
    }
    const classification = classifyTicketExecution(row, {
      worktreePolicy: context.worktreePolicy,
    });
    if (!classification.ok) {
      if (classification.reason === "repository_missing" &&
          context.selectionMode === "isolated" && !managedRequested) {
        return NO_ISOLATED_CHECKOUT_REASON;
      }
      return rejectionReasonOf(classification.reason);
    }
    if (context.selectionMode === "exclusive-direct") {
      if (classification.mode !== "direct") return NO_ISOLATED_CHECKOUT_REASON;
    } else if (classification.mode === "direct") {
      return NO_ISOLATED_CHECKOUT_REASON;
    }
  } else {
    if (managedRequested && !row.repository?.trim()) return "repository missing";
    const concurrency = Number.isFinite(context.concurrency)
      ? Math.max(0, Math.floor(context.concurrency!))
      : 0;
    if (concurrency > 1 && !managedRequested) return NO_ISOLATED_CHECKOUT_REASON;
  }
  if (context.parked?.has(row.id)) return "managed worktree reservation is parked";
  if (context.ready === false) return "not ready";
  return undefined;
}

function rejectionReasonOf(reason: TicketExecutionRejection): SchedulerRejectionReason {
  switch (reason) {
    case "managed_without_repository": return "managed worktree requires repository";
    case "legacy_checkout_metadata": return "legacy checkout metadata";
    case "integration_requirement_conflict": return "delivery requirement conflict";
    case "code_evidence_present": return "code evidence present";
    case "repository_missing": return "repository missing";
  }
}

interface RankedCandidate extends RankedChoice {
  readonly score: number;
  readonly priority: number;
  readonly createdAt: number;
}

/** Rows that share a parent are siblings; roots have no parent and no siblings. */
interface Tree {
  readonly parentOf: ReadonlyMap<string, string | undefined>;
  readonly childrenOf: ReadonlyMap<string, readonly RankingRow[]>;
}

function buildTree(rows: readonly RankingRow[]): Tree {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const parentOf = new Map<string, string | undefined>();

  const safeParent = (row: RankingRow): string | undefined => {
    const parent = row.parentId;
    if (!parent || parent === row.id || !byId.has(parent)) return undefined;
    // Walk the raw chain: a cycle or an absurd depth detaches this row instead
    // of hanging the scheduler. A missing ancestor simply ends the chain.
    const seen = new Set<string>([row.id]);
    let current: string | undefined = parent;
    let depth = 0;
    while (current !== undefined) {
      if (seen.has(current)) return undefined;
      seen.add(current);
      depth += 1;
      if (depth > MAX_TREE_DEPTH) return undefined;
      const next: string | undefined = byId.get(current)?.parentId;
      current = next && byId.has(next) ? next : undefined;
    }
    return parent;
  };

  for (const row of rows) parentOf.set(row.id, safeParent(row));

  const children = new Map<string, RankingRow[]>();
  for (const row of rows) {
    const parent = parentOf.get(row.id);
    if (!parent) continue;
    const list = children.get(parent);
    if (list) list.push(row);
    else children.set(parent, [row]);
  }
  return { parentOf, childrenOf: children };
}

function isClosed(row: RankingRow): boolean {
  return row.status === "closed";
}

function closedShare(rows: readonly RankingRow[]): number {
  if (!rows.length) return 0;
  return rows.filter(isClosed).length / rows.length;
}

function depthOf(id: string, tree: Tree): number {
  let depth = 0;
  let current = tree.parentOf.get(id);
  while (current !== undefined && depth <= MAX_TREE_DEPTH) {
    depth += 1;
    current = tree.parentOf.get(current);
  }
  return depth;
}

function ancestorsOf(id: string, tree: Tree): string[] {
  const ancestors: string[] = [];
  let current = tree.parentOf.get(id);
  while (current !== undefined && ancestors.length <= MAX_TREE_DEPTH) {
    ancestors.push(current);
    current = tree.parentOf.get(current);
  }
  return ancestors;
}

function hasOpenChildren(id: string, tree: Tree): boolean {
  return (tree.childrenOf.get(id) ?? []).some((child) => !isClosed(child));
}

function describeChoice(input: {
  readonly priority: number;
  readonly depth: number;
  readonly parentId: string | undefined;
  readonly lastChild: boolean;
  readonly siblingCompletion: number;
  readonly siblings: number;
  readonly ancestorCompletion: number;
  readonly unblocks: number;
  readonly recentRelation?: string;
  readonly ageBonus: number;
}): string {
  const parts = [`P${input.priority}`, `leaf at depth ${input.depth}`];
  if (input.unblocks > 0) parts.push(`unblocks ${input.unblocks}`);
  if (input.lastChild && input.parentId) parts.push(`last open child of ${input.parentId}`);
  // siblings includes the candidate; the share names the other children only.
  if (input.parentId && input.siblings > 1 && input.siblingCompletion > 0) {
    const closedOthers = Math.round(input.siblingCompletion * (input.siblings - 1));
    parts.push(`${closedOthers}/${input.siblings - 1} siblings closed`);
  }
  if (input.ancestorCompletion > 0) {
    parts.push(`ancestors ${Math.round(input.ancestorCompletion * 100)}% closed`);
  }
  if (input.recentRelation) parts.push(input.recentRelation);
  if (input.ageBonus > 0) parts.push(`age bonus ${input.ageBonus}`);
  return parts.join("; ");
}

function buildGraphIndexes(rows: readonly RankingRow[]): {
  readonly blocks: ReadonlyMap<string, readonly string[]>;
  readonly related: ReadonlyMap<string, readonly string[]>;
} {
  const blocks = new Map<string, string[]>();
  const related = new Map<string, Set<string>>();
  const add = (map: Map<string, string[]>, id: string, other: string) => {
    if (!id || !other || id === other) return;
    const values = map.get(id);
    if (values) {
      if (!values.includes(other)) values.push(other);
    } else map.set(id, [other]);
  };
  const relate = (left: string, right: string) => {
    if (!left || !right || left === right) return;
    const leftValues = related.get(left) ?? new Set<string>();
    const rightValues = related.get(right) ?? new Set<string>();
    leftValues.add(right);
    rightValues.add(left);
    related.set(left, leftValues);
    related.set(right, rightValues);
  };
  for (const row of rows) {
    if (!Array.isArray(row.dependencies)) continue;
    for (const edge of row.dependencies) {
      if (!edge || typeof edge !== "object") continue;
      const type = typeof edge.type === "string" ? edge.type : "";
      const dependent = typeof edge.issueId === "string" ? edge.issueId : "";
      const blocker = typeof edge.dependsOnId === "string" ? edge.dependsOnId : "";
      if (!dependent || !blocker) continue;
      if (type === "blocks") add(blocks, blocker, dependent);
      else if (type === "related" || type === "relates-to") relate(dependent, blocker);
    }
  }
  for (const values of blocks.values()) values.sort();
  const relatedArrays = new Map<string, readonly string[]>();
  for (const [id, values] of related) relatedArrays.set(id, [...values].sort());
  return { blocks, related: relatedArrays };
}

function transitiveUnblocks(
  id: string,
  blocks: ReadonlyMap<string, readonly string[]>,
  byId: ReadonlyMap<string, RankingRow>,
): number {
  const visited = new Set<string>([id]);
  const pending = [...(blocks.get(id) ?? [])].map((entry) => ({ id: entry, depth: 1 }));
  let count = 0;
  while (pending.length) {
    const current = pending.pop()!;
    if (visited.has(current.id) || current.depth > MAX_TREE_DEPTH) continue;
    visited.add(current.id);
    const row = byId.get(current.id);
    if (row && !isClosed(row)) count += 1;
    if (current.depth < MAX_TREE_DEPTH) {
      for (const child of blocks.get(current.id) ?? []) {
        pending.push({ id: child, depth: current.depth + 1 });
      }
    }
  }
  return count;
}

function recentRelationOf(
  row: RankingRow,
  byId: ReadonlyMap<string, RankingRow>,
  related: ReadonlyMap<string, readonly string[]>,
  tree: Tree,
  now: number,
): string | undefined {
  const candidates = new Map<string, "sibling" | "related">();
  const parent = tree.parentOf.get(row.id);
  if (parent) {
    for (const sibling of tree.childrenOf.get(parent) ?? []) {
      if (sibling.id !== row.id) candidates.set(sibling.id, "sibling");
    }
  }
  for (const id of related.get(row.id) ?? []) candidates.set(id, "related");
  const matches = [...candidates].flatMap(([id, relation]) => {
    const other = byId.get(id);
    if (!other) return [];
    if (RECENT_WORK_STATUSES.has(other.status)) return [{
      id,
      reason: `${relation} of ${id} is ${other.status}`,
      order: 0,
    }];
    if (
      other.status === "closed" &&
      Number.isFinite(other.closedAt) &&
      Number.isFinite(now) &&
      now >= other.closedAt! &&
      now - other.closedAt! <= RECENT_WORK_WINDOW_MS
    ) return [{
      id,
      reason: `${relation} of ${id} closed ${Math.max(0, Math.floor((now - other.closedAt!) / 3_600_000))}h ago`,
      order: 1,
    }];
    return [];
  });
  matches.sort((left, right) => left.order - right.order || left.id.localeCompare(right.id));
  return matches[0]?.reason;
}

/**
 * Ranks every selectable row with a strict P0 tier and an explainable integer
 * score. Creation time and id are the deterministic final fallback.
 */
export function rankCandidates(input: RankingInput): RankingResult {
  const tree = buildTree(input.rows);
  const byId = rowOfMap(input.rows);
  const graph = buildGraphIndexes(input.rows);
  const excluded = new Set(input.excluded ?? []);
  const scope = input.scope;

  // Closable epics are worth reporting even when readiness is unavailable: they
  // are a close action, not a launch decision.
  const closable: ClosableContainer[] = input.rows
    .filter(
      (row) =>
        row.status === "open" &&
        row.type === "epic" &&
        (tree.childrenOf.get(row.id)?.length ?? 0) > 0 &&
        !hasOpenChildren(row.id, tree),
    )
    .map((row) => ({
      id: row.id,
      reason: `all children of ${row.id} are closed; close the epic instead of launching it`,
    }));

  if (input.readiness.kind === "unavailable") {
    return {
      choices: [],
      rejections: [],
      closable,
      readiness: "unavailable",
      ...(input.readiness.reason ? { readinessReason: input.readiness.reason } : {}),
    };
  }

  const ready = input.readiness.ids;
  const rejections: RankingRejection[] = [];
  const reject = (id: string, reason: string) => rejections.push({ id, reason });

  const candidates: RankedCandidate[] = [];
  for (const row of input.rows) {
    const rejection = unselectableReason(row, {
      scope,
      knownAgentIds: input.knownAgentIds,
      excluded,
      hasOpenChildren: hasOpenChildren(row.id, tree),
      ready: ready.has(row.id),
      worktreePolicy: input.worktreePolicy,
      concurrency: input.concurrency,
      selectionMode: input.selectionMode,
      parked: input.parked,
    });
    if (rejection) {
      reject(row.id, rejection);
      continue;
    }

    const parentId = tree.parentOf.get(row.id);
    const siblings = parentId ? (tree.childrenOf.get(parentId) ?? []) : [];
    const closedSiblings = siblings.filter((sibling) => isClosed(sibling)).length;
    const siblingCompletion =
      siblings.length > 1 ? closedSiblings / (siblings.length - 1) : 0;
    const lastChild =
      parentId !== undefined &&
      siblings.every((sibling) => sibling.id === row.id || isClosed(sibling));
    const ancestors = ancestorsOf(row.id, tree);
    const depth = depthOf(row.id, tree);
    const ancestorCompletion = ancestors.length
      ? ancestors
          .map((ancestor) => closedShare(tree.childrenOf.get(ancestor) ?? []))
          .reduce((total, value) => total + value, 0) / ancestors.length
      : 0;
    const unblocks = transitiveUnblocks(row.id, graph.blocks, byId);
    const recentRelation = recentRelationOf(row, byId, graph.related, tree, input.now);
    const ageBonus = Number.isFinite(row.createdAt) && row.createdAt > 0 && Number.isFinite(input.now)
      ? Math.min(MAX_AGE_BONUS, Math.max(0, Math.floor((input.now - row.createdAt) / AGE_STEP_MS) * AGE_STEP_WEIGHT))
      : 0;
    const priority = Math.min(4, Math.max(0, Math.trunc(Number.isFinite(row.priority) ? row.priority : 2)));
    const score =
      (4 - priority) * PRIORITY_LEVEL_WEIGHT +
      Math.min(unblocks, MAX_UNBLOCK_COUNT) * UNBLOCK_WEIGHT +
      Number(lastChild) * LAST_CHILD_WEIGHT +
      Math.min(depth, MAX_DEPTH_SCORE) * DEPTH_WEIGHT +
      Math.round(siblingCompletion * COMPLETION_WEIGHT) +
      Math.round(ancestorCompletion * COMPLETION_WEIGHT) +
      (recentRelation ? RECENT_AFFINITY_WEIGHT : 0) +
      ageBonus;

    candidates.push({
      id: row.id,
      depth,
      lastChild,
      siblingCompletion,
      ancestorCompletion,
      score,
      priority,
      createdAt: row.createdAt,
      reason: describeChoice({
        priority,
        depth,
        parentId,
        lastChild,
        siblingCompletion,
        siblings: siblings.length,
        ancestorCompletion,
        unblocks,
        recentRelation,
        ageBonus,
      }),
    });
  }

  candidates.sort(
    (left, right) =>
      Number(right.priority === 0) - Number(left.priority === 0) ||
      right.score - left.score ||
      left.createdAt - right.createdAt ||
      left.id.localeCompare(right.id),
  );
  const cap = input.noCheckoutMaxConcurrent === undefined
    ? 1
    : Number.isFinite(input.noCheckoutMaxConcurrent)
      ? Math.max(0, Math.floor(input.noCheckoutMaxConcurrent))
      : 0;
  const active = Number.isFinite(input.activeNoCheckout)
    ? Math.max(0, Math.floor(input.activeNoCheckout!))
    : 0;
  let noCheckoutRemaining = Math.max(0, cap - active);
  const choices = candidates.filter((candidate) => {
    if (input.selectionMode !== "isolated") return true;
    const row = byId.get(candidate.id)!;
    const classification = classifyTicketExecution(row, {
      worktreePolicy: input.worktreePolicy,
    });
    if (!classification.ok || classification.mode !== "no-checkout") return true;
    if (noCheckoutRemaining > 0) {
      noCheckoutRemaining -= 1;
      return true;
    }
    reject(candidate.id, NO_CHECKOUT_CAPACITY_REASON);
    return false;
  });

  return { choices, rejections, closable, readiness: "available" };
}

function rowOfMap(rows: readonly RankingRow[]): ReadonlyMap<string, RankingRow> {
  return new Map(rows.map((row) => [row.id, row]));
}
