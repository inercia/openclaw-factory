/**
 * Backend-computed readiness (ob-3i5.203.12).
 *
 * `bd ready` is a small SQL query over the issues table, not an opaque
 * heuristic. Pinned to bd 1.3.4, the predicate (`BuildReadyWorkWhere` with the
 * `StatusOpen` filter that `bd ready` sets) is:
 *
 *   status = 'open'                                  (plus active custom statuses)
 *   AND (pinned = 0 OR pinned IS NULL)
 *   AND is_blocked = 0
 *   AND (ephemeral = 0 OR ephemeral IS NULL)
 *   AND issue_type NOT IN ('merge-request', 'gate', 'molecule', 'rig',
 *                          'agent', 'role', 'message')
 *   AND (defer_until IS NULL OR defer_until <= UTC_TIMESTAMP())
 *   AND id NOT IN (direct children of a future-deferred parent)
 *
 * `is_blocked` is derived state that bd recomputes to a fixpoint:
 *
 *   blocked(i) = status(i) NOT IN ('closed', 'pinned')
 *     AND ( a 'blocks' or 'conditional-blocks' edge i -> t whose target is not
 *           closed and not pinned
 *        OR a 'parent-child' edge i -> p whose parent is blocked
 *        OR a 'waits-for' edge i -> s whose gate is not satisfied )
 *
 * This module reproduces that computation from the rows the list read already
 * returns, so a snapshot refresh no longer spawns a second `bd` process. It
 * reads only: eligibility is decided here, the claim RPC or `bd` still
 * arbitrates the claim.
 *
 * Deliberate deviations, all fail-closed (they can only shrink the ready set):
 *
 * - Custom statuses in the `active` category are not part of the list payload.
 *   Only `open` is eligible here; an active custom status is treated as not
 *   ready instead of being guessed.
 * - A `waits-for` edge is treated as blocking. bd evaluates the gate from the
 *   dependency metadata, which the list decoder does not keep; treating the
 *   edge as opaque can only leave work unready, never launch it early.
 * - A dependency target missing from the row set is ignored, exactly like the
 *   inner join in bd's query does (it may be a wisp), and reported as a
 *   diagnostic instead of being guessed.
 * - Leases are not a readiness input: bd's ready predicate has no lease clause,
 *   and the claim path is what arbitrates contention.
 */

import type { FactoryDependencyEdge } from "../../shared/contracts.ts";

/** Which source the snapshot service uses for the ready set. */
export type ReadySource = "computed" | "bd";

/**
 * The default. `bd` is the temporary rollout fallback: it keeps the previous
 * per-refresh `bd ready` subprocess until parity and the rehearsal pass.
 */
export const DEFAULT_READY_SOURCE: ReadySource = "computed";

/**
 * Issue types `bd ready` never returns. Infra types (`agent`, `role`,
 * `message`) and system types are coordination metadata, not work.
 */
export const READY_EXCLUDED_ISSUE_TYPES: readonly string[] = [
  "merge-request",
  "gate",
  "molecule",
  "rig",
  "agent",
  "role",
  "message",
];

const EXCLUDED_TYPES = new Set<string>(READY_EXCLUDED_ISSUE_TYPES);

/** Dependency types that make their source blocked while the target is open. */
const BLOCKING_EDGE_TYPES = new Set(["blocks", "conditional-blocks"]);

export type ReadyExclusionCode =
  | "blocked"
  | "deferred"
  | "deferred_parent"
  | "ephemeral"
  | "issue_type"
  | "pinned"
  | "status"
  | "waits_for";

/** Why one row is or is not in the ready set. Diagnostics only. */
export interface ReadyExplanation {
  readonly issueId: string;
  readonly ready: boolean;
  readonly code?: ReadyExclusionCode;
  readonly detail: string;
  /** Targets that block this row; present for `blocked` and `waits_for`. */
  readonly blockers?: readonly string[];
}

export type ReadyDiagnosticCode =
  | "invalid_defer_until"
  | "missing_dependency_target"
  | "opaque_gate";

/** A value the row set cannot evaluate; the row is still handled fail-closed. */
export interface ReadyDiagnostic {
  readonly code: ReadyDiagnosticCode;
  readonly issueId?: string;
  readonly detail: string;
}

export interface ReadyWorkComputation {
  /** Ids in the order their rows were supplied. */
  readonly readyIds: readonly string[];
  /** One entry per supplied row, including ready ones. */
  readonly explanations: ReadonlyMap<string, ReadyExplanation>;
  readonly diagnostics: readonly ReadyDiagnostic[];
}

export interface ReadyWorkOptions {
  /** Injectable clock for deferral arithmetic; defaults to `Date.now()`. */
  readonly now?: number;
}

/** The row shape readiness needs; `FactoryIssueDto` satisfies it structurally. */
export interface ReadyWorkIssue {
  readonly id: string;
  readonly title?: string;
  readonly status: string;
  readonly issueType: string;
  readonly pinned?: boolean;
  readonly ephemeral?: boolean;
  readonly deferUntil?: string;
  readonly parentId?: string;
  readonly dependencies?: readonly FactoryDependencyEdge[];
}

type Rows = readonly ReadyWorkIssue[];

/** True when `deferUntil` is still in the future (or cannot be parsed). */
function isFutureDeferral(deferUntil: string | undefined, now: number): boolean | "invalid" {
  if (deferUntil === undefined) return false;
  const at = Date.parse(deferUntil);
  if (!Number.isFinite(at)) return "invalid";
  return at > now;
}

/**
 * Computes the ready set and a per-row explanation.
 *
 * Cycles are safe: the fixpoint only adds rows, so a parent-child cycle with no
 * external blocker stays ready, exactly like bd's own fixpoint.
 */
export function computeReadyWork(
  issues: Rows,
  options: ReadyWorkOptions = {},
): ReadyWorkComputation {
  const now = options.now ?? Date.now();
  const diagnostics: ReadyDiagnostic[] = [];
  const byId = new Map<string, ReadyWorkIssue>();
  for (const issue of issues) byId.set(issue.id, issue);

  // Future-deferred parents exclude their direct children (bd checks one hop).
  const deferredParents = new Set<string>();
  for (const issue of issues) {
    const deferred = isFutureDeferral(issue.deferUntil, now);
    if (deferred === "invalid") {
      diagnostics.push({
        code: "invalid_defer_until",
        issueId: issue.id,
        detail: `defer_until "${issue.deferUntil}" is not a valid timestamp; treated as deferred`,
      });
      deferredParents.add(issue.id);
    } else if (deferred) {
      deferredParents.add(issue.id);
    }
  }

  // Least fixpoint of the is_blocked derivation. Only additions, so it
  // terminates on cycles and matches bd's monotone recompute.
  const blocked = new Set<string>();
  for (;;) {
    let changed = false;
    for (const issue of issues) {
      if (blocked.has(issue.id)) continue;
      if (issue.status === "closed" || issue.status === "pinned") continue;
      if (blockingTargets(issue, blocked, byId).length === 0) continue;
      blocked.add(issue.id);
      changed = true;
    }
    if (!changed) break;
  }

  // Diagnostics are collected once, after the fixpoint, so the iteration cost
  // stays O(rows + edges) instead of appending on every pass.
  for (const issue of issues) {
    for (const edge of issue.dependencies ?? []) {
      const target = byId.get(edge.dependsOnId);
      if (target === undefined) {
        diagnostics.push({
          code: "missing_dependency_target",
          issueId: issue.id,
          detail: `${edge.type} target ${edge.dependsOnId} is not in the row set; ignored like bd's inner join`,
        });
      } else if (edge.type === "waits-for") {
        diagnostics.push({
          code: "opaque_gate",
          issueId: issue.id,
          detail: `waits-for gate on ${edge.dependsOnId} is not evaluated; treated as blocking`,
        });
      }
    }
  }

  const readyIds: string[] = [];
  const explanations = new Map<string, ReadyExplanation>();
  for (const issue of issues) {
    const explanation = explain(issue, blocked, byId, deferredParents, now);
    explanations.set(issue.id, explanation);
    if (explanation.ready) readyIds.push(issue.id);
  }
  return { readyIds, explanations, diagnostics: dedupeDiagnostics(diagnostics) };
}

function explain(
  issue: ReadyWorkIssue,
  blocked: ReadonlySet<string>,
  byId: ReadonlyMap<string, ReadyWorkIssue>,
  deferredParents: ReadonlySet<string>,
  now: number,
): ReadyExplanation {
  if (issue.pinned === true) {
    return { issueId: issue.id, ready: false, code: "pinned", detail: "pinned marker" };
  }
  if (issue.ephemeral === true) {
    return { issueId: issue.id, ready: false, code: "ephemeral", detail: "ephemeral row" };
  }
  if (issue.status !== "open") {
    return {
      issueId: issue.id,
      ready: false,
      code: "status",
      detail: `status "${issue.status}" is not open`,
    };
  }
  if (EXCLUDED_TYPES.has(issue.issueType)) {
    return {
      issueId: issue.id,
      ready: false,
      code: "issue_type",
      detail: `issue type "${issue.issueType}" is excluded from ready work`,
    };
  }
  const deferred = isFutureDeferral(issue.deferUntil, now);
  if (deferred === "invalid" || deferred === true) {
    return {
      issueId: issue.id,
      ready: false,
      code: "deferred",
      detail: issue.deferUntil ? `deferred until ${issue.deferUntil}` : "deferred",
    };
  }
  if (issue.parentId && deferredParents.has(issue.parentId)) {
    return {
      issueId: issue.id,
      ready: false,
      code: "deferred_parent",
      detail: `parent ${issue.parentId} is deferred`,
    };
  }
  if (blocked.has(issue.id)) {
    const waits = waitsForTargets(issue);
    if (waits.length > 0 && blockingTargets(issue, blocked, byId).length === waits.length) {
      return {
        issueId: issue.id,
        ready: false,
        code: "waits_for",
        detail: "waits-for gate is not evaluated by the backend",
        blockers: waits,
      };
    }
    const blockers = blockingTargets(issue, blocked, byId);
    return {
      issueId: issue.id,
      ready: false,
      code: "blocked",
      detail: blockers.length ? `blocked by ${blockers.join(", ")}` : "has an active blocker",
      blockers,
    };
  }
  return { issueId: issue.id, ready: true, detail: "open with no active blockers" };
}

function waitsForTargets(issue: ReadyWorkIssue): string[] {
  return (issue.dependencies ?? [])
    .filter((edge) => edge.type === "waits-for")
    .map((edge) => edge.dependsOnId);
}

/** Targets that currently block `issue`, derived exactly as described above. */
function blockingTargets(
  issue: ReadyWorkIssue,
  blocked: ReadonlySet<string>,
  byId: ReadonlyMap<string, ReadyWorkIssue>,
): string[] {
  const targets: string[] = [];
  for (const edge of issue.dependencies ?? []) {
    const target = byId.get(edge.dependsOnId);
    if (target === undefined) continue;
    if (BLOCKING_EDGE_TYPES.has(edge.type)) {
      if (target.status !== "closed" && target.status !== "pinned") targets.push(target.id);
      continue;
    }
    if (edge.type === "parent-child" && blocked.has(target.id)) {
      targets.push(target.id);
      continue;
    }
    if (edge.type === "waits-for") targets.push(target.id);
  }
  return targets;
}

function dedupeDiagnostics(diagnostics: readonly ReadyDiagnostic[]): ReadyDiagnostic[] {
  const seen = new Set<string>();
  const out: ReadyDiagnostic[] = [];
  for (const entry of diagnostics) {
    const key = `${entry.code}|${entry.issueId ?? ""}|${entry.detail}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out;
}

/**
 * Reads `store.readiness`. The value is temporary: it exists so rollout can
 * fall back to the previous `bd ready` read without a code change.
 */
export function readReadySourceConfig(raw: unknown): {
  source?: ReadySource;
  error?: string;
} {
  if (raw === undefined) return {};
  if (raw !== "computed" && raw !== "bd") {
    return { error: 'store.readiness must be "computed" or "bd"' };
  }
  return { source: raw };
}
