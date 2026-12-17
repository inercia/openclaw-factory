/**
 * Who else a move, close or delete would touch.
 *
 * Descendants come from the authoritative native children read
 * (`factory.cards.children`, backed by `bd children`), never from the visible
 * board snapshot: the snapshot is filtered by board and agent scope, so a
 * column count proves nothing about a subtree. The traversal is bounded by
 * depth and record count and remembers what it has seen, so a corrupt cycle
 * cannot hang the page.
 *
 * A plan that could not be proven complete is reported as incomplete. Callers
 * must not offer an apparently complete recursive action on one: an unread
 * descendant left behind by a delete is exactly the silent loss this module
 * exists to prevent.
 */

import { fetchTicketChildren } from "../factory/body.ts";
import { FACTORY_STATUSES, type FactoryDescendantRecord, type FactoryStatus } from "./types.ts";

const KNOWN_STATUSES: readonly FactoryStatus[] = [
  ...FACTORY_STATUSES,
  "in_review",
  "ready_to_integrate",
];

export interface DescendantClient {
  request(method: string, params?: unknown): Promise<unknown>;
}

/** Levels below the confirmed root; beyond this a subtree is not a dialog. */
export const DESCENDANT_DEPTH_LIMIT = 8;
/** Records a single confirmation may cover, so a review stays a review. */
export const DESCENDANT_RECORD_LIMIT = 200;
/**
 * The gateway decoder keeps at most this many children per read and does not
 * flag the cut. A full page is therefore treated as an incomplete read.
 */
export const CHILD_READ_CAP = 200;

export type DescendantPlanReason = "depth" | "limit" | "truncated" | "unreadable" | "cycle" | "status";

export interface DescendantPlan {
  readonly root: { readonly id: string; readonly title: string; readonly status: FactoryStatus };
  readonly records: readonly FactoryDescendantRecord[];
  /** Why the traversal cannot claim to have seen the whole subtree. */
  readonly incomplete?: DescendantPlanReason;
}

interface PendingNode {
  readonly id: string;
  readonly depth: number;
}

/**
 * Walks the subtree below `root` breadth-first. Sibling order follows the
 * store's own listing, which is what the preview shows.
 */
export async function loadDescendantPlan(
  client: DescendantClient,
  root: { id: string; title: string; status: FactoryStatus },
): Promise<DescendantPlan> {
  const records: FactoryDescendantRecord[] = [];
  const byId = new Map<string, { id: string; title: string; status: FactoryStatus; depth: number; parentId: string; childIds: string[] }>();
  const seen = new Set<string>([root.id]);
  let incomplete: DescendantPlanReason | undefined;
  let frontier: PendingNode[] = [{ id: root.id, depth: 0 }];
  while (frontier.length && !incomplete) {
    const next: PendingNode[] = [];
    for (const node of frontier) {
      const { children, childrenError } = await fetchTicketChildren(client, node.id);
      if (childrenError) {
        incomplete = "unreadable";
        break;
      }
      if (children.length > 0 && node.depth >= DESCENDANT_DEPTH_LIMIT) {
        incomplete = "depth";
        break;
      }
      if (children.length >= CHILD_READ_CAP) {
        incomplete = "truncated";
        break;
      }
      for (const child of children) {
        if (seen.has(child.id)) {
          // A repeated id means the hierarchy is corrupt; nothing below it can
          // be enumerated safely.
          incomplete = "cycle";
          break;
        }
        if (records.length >= DESCENDANT_RECORD_LIMIT) {
          incomplete = "limit";
          break;
        }
        seen.add(child.id);
        const record = {
          id: child.id,
          title: child.title,
          status: child.status as FactoryStatus,
          depth: node.depth + 1,
          parentId: node.id,
          childIds: [] as string[],
        };
        byId.set(child.id, record);
        records.push(record);
        next.push({ id: child.id, depth: node.depth + 1 });
      }
      if (incomplete) break;
    }
    frontier = next;
  }
  // Direct children as the store returned them, for the delete re-check.
  for (const record of records) {
    byId.get(record.parentId)?.childIds.push(record.id);
  }
  return {
    root: { id: root.id, title: root.title, status: root.status },
    records: records.map((record) => ({ ...record, childIds: [...record.childIds] })),
    ...(incomplete ? { incomplete } : {}),
  };
}

/** Deepest first: a delete may not remove a parent before its children. */
export function deepestFirst(plan: DescendantPlan): FactoryDescendantRecord[] {
  return [...plan.records].sort((left, right) => right.depth - left.depth);
}

/** One selected card a scope plan starts from. */
export interface ScopeRoot {
  readonly id: string;
  readonly title: string;
  readonly status: FactoryStatus;
  /** The visible card's version, when the action started from the board. */
  readonly observedUpdatedAt?: number;
}

/** A card inside a scope plan: selected, or reached through the hierarchy. */
export interface ScopeNode {
  readonly id: string;
  readonly title: string;
  readonly status: FactoryStatus;
  /** 0 for a top-level selected card. */
  readonly depth: number;
  /** Absent for a top-level selected card. */
  readonly parentId?: string;
  readonly childIds: readonly string[];
  /** True when the person also selected this record. */
  readonly selected: boolean;
  /** The selected card's version; absent for an unselected descendant. */
  readonly observedUpdatedAt?: number;
}

/**
 * One plan for a multi-selection: every selected card plus every descendant
 * below any of them. A card that is both selected and a descendant appears
 * once, as a selected record at its place in the hierarchy, so a delete can
 * still order it below its parent.
 */
export interface ScopePlan {
  readonly roots: readonly ScopeNode[];
  /** Descendants, deduplicated; a selected descendant appears once here. */
  readonly records: readonly ScopeNode[];
  readonly incomplete?: DescendantPlanReason;
}

interface MutableScopeNode {
  id: string;
  title: string;
  status: FactoryStatus;
  depth: number;
  parentId?: string;
  childIds: string[];
  selected: boolean;
  observedUpdatedAt?: number;
  order: number;
}

function publicNode(node: MutableScopeNode): ScopeNode {
  return {
    id: node.id,
    title: node.title,
    status: node.status,
    depth: node.depth,
    ...(node.parentId !== undefined ? { parentId: node.parentId } : {}),
    childIds: [...node.childIds],
    selected: node.selected,
    ...(node.observedUpdatedAt !== undefined
      ? { observedUpdatedAt: node.observedUpdatedAt }
      : {}),
  };
}

/**
 * Walks every subtree below the selected cards as one bounded traversal.
 *
 * Selected cards are known before the walk, so a selected card reached below
 * another selected card is not a second record and not a cycle: it keeps its
 * place in the hierarchy as the same record. The record budget and the depth
 * limit are shared by the whole union, because the confirmation the person
 * reads covers the union.
 */
export async function loadScopePlan(
  client: DescendantClient,
  roots: readonly ScopeRoot[],
): Promise<ScopePlan> {
  const nodes = new Map<string, MutableScopeNode>();
  let order = 0;
  for (const root of roots) {
    if (nodes.has(root.id)) continue;
    nodes.set(root.id, {
      id: root.id,
      title: root.title,
      status: root.status,
      depth: 0,
      childIds: [],
      selected: true,
      ...(root.observedUpdatedAt !== undefined
        ? { observedUpdatedAt: root.observedUpdatedAt }
        : {}),
      order: order++,
    });
  }
  const visited = new Set<string>();
  let incomplete: DescendantPlanReason | undefined;
  let discovered = 0;
  let frontier = [...nodes.keys()];
  while (frontier.length && !incomplete) {
    const next: string[] = [];
    for (const id of frontier) {
      if (visited.has(id)) continue;
      visited.add(id);
      const node = nodes.get(id);
      if (!node) continue;
      const { children, childrenError } = await fetchTicketChildren(client, id);
      if (childrenError) {
        incomplete = "unreadable";
        break;
      }
      if (children.length > 0 && node.depth >= DESCENDANT_DEPTH_LIMIT) {
        incomplete = "depth";
        break;
      }
      if (children.length >= CHILD_READ_CAP) {
        incomplete = "truncated";
        break;
      }
      for (const child of children) {
        const known = nodes.get(child.id);
        if (known) {
          if (known.parentId === undefined) {
            // A selected card below another selected card is the same record.
            known.parentId = id;
            if (!node.childIds.includes(child.id)) node.childIds.push(child.id);
            continue;
          }
          if (known.parentId === id) continue;
          // Two parents, or a repeated id below itself: nothing below it can
          // be enumerated safely.
          incomplete = "cycle";
          break;
        }
        if (discovered >= DESCENDANT_RECORD_LIMIT) {
          incomplete = "limit";
          break;
        }
        discovered += 1;
        const record: MutableScopeNode = {
          id: child.id,
          title: child.title,
          status: child.status as FactoryStatus,
          depth: node.depth + 1,
          parentId: id,
          childIds: [],
          selected: false,
          order: order++,
        };
        nodes.set(child.id, record);
        node.childIds.push(child.id);
        next.push(child.id);
      }
      if (incomplete) break;
    }
    frontier = next;
  }
  // A selected card can be expanded as a root before another selected card
  // reaches it. Depth is therefore derived from the final parent chain, not
  // from the traversal step that happened to see the node first.
  for (const node of nodes.values()) {
    let depth = 0;
    let current: MutableScopeNode | undefined = node;
    const trail = new Set<string>();
    while (current && current.parentId !== undefined) {
      if (trail.has(current.id)) {
        incomplete ??= "cycle";
        break;
      }
      trail.add(current.id);
      depth += 1;
      current = nodes.get(current.parentId);
    }
    node.depth = depth;
    if (depth > DESCENDANT_DEPTH_LIMIT) incomplete ??= "depth";
  }
  const ordered = [...nodes.values()].sort((left, right) => left.order - right.order);
  return {
    roots: ordered.filter((node) => node.parentId === undefined).map(publicNode),
    records: ordered.filter((node) => node.parentId !== undefined).map(publicNode),
    ...(incomplete ? { incomplete } : {}),
  };
}

/** The single-root plan as the union shape the batch apply shares. */
export function scopePlanOf(plan: DescendantPlan): ScopePlan {
  return {
    roots: [
      {
        id: plan.root.id,
        title: plan.root.title,
        status: plan.root.status,
        depth: 0,
        childIds: plan.records
          .filter((record) => record.parentId === plan.root.id)
          .map((record) => record.id),
        selected: true,
      },
    ],
    records: plan.records.map((record) => ({
      id: record.id,
      title: record.title,
      status: record.status,
      depth: record.depth,
      parentId: record.parentId,
      childIds: [...record.childIds],
      selected: false,
    })),
    ...(plan.incomplete ? { incomplete: plan.incomplete } : {}),
  };
}
