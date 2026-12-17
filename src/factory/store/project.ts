/**
 * Board membership and hierarchy projection.
 *
 * Membership comes from the parent graph (the `parent` field plus
 * `parent-child` edges), never from ID prefixes or inherited labels. A board is
 * an epic with a validated marker; every other issue belongs to the nearest
 * board ancestor. Ambiguous rows are quarantined with diagnostics: they are
 * never silently dropped and never silently placed in Unfiled.
 */

import { FACTORY_STATUSES, type FactoryIssueDto } from "../../shared/contracts.ts";

export type ProjectionDiagnosticCode =
  | "ambiguous_ancestor"
  | "conflicting_parent"
  | "cycle"
  | "duplicate_board_key"
  | "invalid_board_marker"
  | "missing_parent"
  | "nested_board";

export interface ProjectionDiagnostic {
  readonly code: ProjectionDiagnosticCode;
  readonly issueId?: string;
  readonly boardKey?: string;
  readonly detail: string;
}

/**
 * Board-level delivery defaults carried by the board epic. The projection
 * exposes them so a bulk requirements read resolves every card without one
 * `bd show` per card; the single-ticket read derives the same facts from the
 * epic row.
 */
export interface ProjectedDeliveryDefaults {
  readonly requireVerification?: boolean;
  readonly requireIntegration?: boolean;
  /** Invalid requirement override on the board epic, kept as a diagnostic. */
  readonly diagnostic?: string;
}

export interface ProjectedColumn {
  readonly status: string;
  readonly issues: readonly FactoryIssueDto[];
}

export interface ProjectedBoard {
  readonly key: string;
  readonly epicId: string;
  readonly name: string;
  readonly icon?: string;
  readonly color?: string;
  readonly markerNamespace: "openclawFactory" | "openclawBeads";
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly issues: readonly FactoryIssueDto[];
  readonly columns: readonly ProjectedColumn[];
  readonly deliveryDefaults: ProjectedDeliveryDefaults;
}

export interface BoardProjection {
  readonly boards: readonly ProjectedBoard[];
  readonly unfiled: readonly FactoryIssueDto[];
  /** Rows the projection refuses to place, each with a diagnostic. */
  readonly quarantined: readonly FactoryIssueDto[];
  readonly diagnostics: readonly ProjectionDiagnostic[];
}

const STATUS_RANK: ReadonlyMap<string, number> = new Map(
  FACTORY_STATUSES.map((status, index) => [status, index]),
);

export function projectBoards(issues: readonly FactoryIssueDto[]): BoardProjection {
  const diagnostics: ProjectionDiagnostic[] = [];
  const byId = new Map<string, FactoryIssueDto>();
  for (const issue of issues) {
    if (!byId.has(issue.id)) byId.set(issue.id, issue);
  }

  const parents = resolveParents(issues, diagnostics);
  const { candidates: boardCandidates, rejected } = findBoardCandidates(issues, diagnostics);
  const boards = acceptUniqueBoards(boardCandidates, parents, diagnostics, rejected);

  const members = new Map<string, FactoryIssueDto[]>();
  for (const key of boards.keys()) members.set(key, []);
  const unfiled: FactoryIssueDto[] = [];
  const quarantined: FactoryIssueDto[] = [];

  for (const issue of issues) {
    const board = boards.get(issue.id);
    if (board) continue; // the board epic is a container, not a card
    if (rejected.has(issue.id)) {
      quarantined.push(issue); // rejected marker: invalid, duplicate key or nested board
      continue;
    }

    const membership = resolveMembership(issue.id, parents, boards, byId, rejected, diagnostics);
    if (membership.kind === "board") {
      members.get(membership.epicId)!.push(issue);
    } else if (membership.kind === "unfiled") {
      unfiled.push(issue);
    } else {
      quarantined.push(issue);
    }
  }

  const projected: ProjectedBoard[] = [...boards.values()]
    .map((board) => {
      const rows = members.get(board.issueId) ?? [];
      const epic = byId.get(board.issueId);
      const deliveryDefaults: ProjectedDeliveryDefaults = {
        ...(epic?.requireVerification !== undefined
          ? { requireVerification: epic.requireVerification }
          : {}),
        ...(epic?.requireIntegration !== undefined
          ? { requireIntegration: epic.requireIntegration }
          : {}),
        ...(epic?.requirementError ? { diagnostic: epic.requirementError } : {}),
      };
      return {
        key: board.boardKey,
        epicId: board.issueId,
        name: board.name,
        ...(board.icon ? { icon: board.icon } : {}),
        ...(board.color ? { color: board.color } : {}),
        markerNamespace: board.markerNamespace,
        createdAt: board.createdAt,
        updatedAt: board.updatedAt,
        issues: sortIssues(rows),
        columns: buildColumns(rows),
        deliveryDefaults,
      };
    })
    .sort((left, right) => compareText(left.key, right.key) || compareText(left.epicId, right.epicId));

  // Every quarantined row must be explainable; a diagnostic-free quarantine is a bug.
  const explained = new Set(diagnostics.map((entry) => entry.issueId));
  for (const issue of quarantined) {
    if (!explained.has(issue.id)) {
      diagnostics.push({
        code: "ambiguous_ancestor",
        issueId: issue.id,
        detail: "quarantined without a resolved membership",
      });
    }
  }

  return {
    boards: projected,
    unfiled: sortIssues(unfiled),
    quarantined: sortIssues(quarantined),
    diagnostics: sortDiagnostics(diagnostics),
  };
}

interface AcceptedBoard {
  readonly issueId: string;
  readonly boardKey: string;
  readonly name: string;
  readonly icon?: string;
  readonly color?: string;
  readonly markerNamespace: "openclawFactory" | "openclawBeads";
  readonly createdAt: string;
  readonly updatedAt: string;
}

/**
 * Parent resolution: `parent` and any `parent-child` edge must agree. A
 * disagreement is a conflicting parent; the issue keeps no reliable parent and
 * is quarantined when its membership is resolved.
 */
function resolveParents(
  issues: readonly FactoryIssueDto[],
  diagnostics: ProjectionDiagnostic[],
): Map<string, string | undefined> {
  const parents = new Map<string, string | undefined>();
  for (const issue of issues) {
    const declared = issue.parentId;
    const edges = (issue.dependencies ?? [])
      .filter((edge) => edge.type === "parent-child")
      .map((edge) => edge.dependsOnId);
    const distinct = new Set<string>();
    if (declared) distinct.add(declared);
    for (const edge of edges) distinct.add(edge);

    if (distinct.size > 1) {
      diagnostics.push({
        code: "conflicting_parent",
        issueId: issue.id,
        detail: `parent field and parent-child edges disagree: ${[...distinct].sort().join(", ")}`,
      });
      parents.set(issue.id, undefined);
      continue;
    }
    parents.set(issue.id, distinct.size === 1 ? [...distinct][0] : undefined);
  }
  return parents;
}

type BoardCandidate = {
  readonly boardKey: string;
  readonly name: string;
  readonly icon?: string;
  readonly color?: string;
  readonly markerNamespace: "openclawFactory" | "openclawBeads";
  readonly createdAt: string;
  readonly updatedAt: string;
};

function findBoardCandidates(
  issues: readonly FactoryIssueDto[],
  diagnostics: ProjectionDiagnostic[],
): {
  candidates: Map<string, BoardCandidate>;
  rejected: Set<string>;
} {
  const candidates = new Map<string, BoardCandidate>();
  const rejected = new Set<string>();
  for (const issue of issues) {
    if (!issue.board) {
      if (issue.boardError) {
        diagnostics.push({
          code: "invalid_board_marker",
          issueId: issue.id,
          detail: issue.boardError,
        });
        rejected.add(issue.id);
      }
      continue;
    }
    if (issue.issueType !== "epic") {
      diagnostics.push({
        code: "invalid_board_marker",
        issueId: issue.id,
        detail: `board marker on non-epic issue type "${issue.issueType}"`,
      });
      rejected.add(issue.id);
      continue;
    }
    candidates.set(issue.id, {
      boardKey: issue.board.key,
      name: issue.title,
      ...(issue.board.icon ? { icon: issue.board.icon } : {}),
      ...(issue.board.color ? { color: issue.board.color } : {}),
      markerNamespace: issue.board.namespace,
      createdAt: issue.createdAt,
      updatedAt: issue.updatedAt,
    });
  }
  return { candidates, rejected };
}

/**
 * Accepts one board per key (lowest epic ID wins) and rejects boards nested
 * under another board. Rejections are diagnosed; acceptance is deterministic.
 */
function acceptUniqueBoards(
  candidates: Map<string, BoardCandidate>,
  parents: Map<string, string | undefined>,
  diagnostics: ProjectionDiagnostic[],
  rejected: Set<string>,
): Map<string, AcceptedBoard> {
  const byKey = new Map<string, string[]>();
  for (const [issueId, candidate] of candidates) {
    const ids = byKey.get(candidate.boardKey) ?? [];
    ids.push(issueId);
    byKey.set(candidate.boardKey, ids);
  }

  const accepted = new Map<string, AcceptedBoard>();
  for (const [boardKey, ids] of byKey) {
    ids.sort(compareText);
    const [winner, ...duplicates] = ids;
    for (const duplicate of duplicates) {
      diagnostics.push({
        code: "duplicate_board_key",
        issueId: duplicate,
        boardKey,
        detail: `board key "${boardKey}" is already used by ${winner}`,
      });
      rejected.add(duplicate);
    }
    const candidate = candidates.get(winner!)!;
    accepted.set(winner!, {
      issueId: winner!,
      boardKey,
      name: candidate.name,
      ...(candidate.icon ? { icon: candidate.icon } : {}),
      ...(candidate.color ? { color: candidate.color } : {}),
      markerNamespace: candidate.markerNamespace,
      createdAt: candidate.createdAt,
      updatedAt: candidate.updatedAt,
    });
  }

  // A board whose ancestor chain reaches another accepted board is nested.
  for (const [issueId] of [...accepted]) {
    let cursor = parents.get(issueId);
    const visited = new Set<string>([issueId]);
    while (cursor) {
      if (visited.has(cursor)) break;
      visited.add(cursor);
      if (accepted.has(cursor)) {
        diagnostics.push({
          code: "nested_board",
          issueId,
          boardKey: accepted.get(issueId)!.boardKey,
          detail: `board epic is nested under board ${cursor}; treated as a card`,
        });
        accepted.delete(issueId);
        rejected.add(issueId);
        break;
      }
      cursor = parents.get(cursor);
    }
  }
  return accepted;
}

type Membership =
  | { kind: "board"; epicId: string }
  | { kind: "unfiled" }
  | { kind: "quarantined" };

function resolveMembership(
  issueId: string,
  parents: Map<string, string | undefined>,
  boards: Map<string, AcceptedBoard>,
  byId: Map<string, FactoryIssueDto>,
  rejected: Set<string>,
  diagnostics: ProjectionDiagnostic[],
): Membership {
  const visited = new Set<string>();
  let cursor = issueId;
  let ambiguous = false;

  while (true) {
    const parent = parents.get(cursor);
    if (parent === undefined) {
      // Either a genuine root or a row whose parent was rejected as conflicting.
      const issue = byId.get(cursor);
      if (issue && hasConflictingParent(issue, parents)) ambiguous = true;
      break;
    }
    if (visited.has(parent)) {
      diagnostics.push({
        code: "cycle",
        issueId,
        detail: `parent chain revisits ${parent}`,
      });
      return { kind: "quarantined" };
    }
    visited.add(parent);

    if (boards.has(parent)) return { kind: "board", epicId: parent };
    if (rejected.has(parent)) {
      diagnostics.push({
        code: "ambiguous_ancestor",
        issueId,
        detail: `parent chain reaches rejected board container ${parent}`,
      });
      return { kind: "quarantined" };
    }
    if (!byId.has(parent)) {
      diagnostics.push({
        code: "missing_parent",
        issueId,
        detail: `parent ${parent} is not in the snapshot`,
      });
      return { kind: "quarantined" };
    }
    if (hasConflictingParent(byId.get(parent)!, parents) && parents.get(parent) === undefined) {
      ambiguous = true;
    }
    cursor = parent;
  }

  if (ambiguous) {
    diagnostics.push({
      code: "ambiguous_ancestor",
      issueId,
      detail: "parent chain passes through an issue with a conflicting parent",
    });
    return { kind: "quarantined" };
  }
  return { kind: "unfiled" };
}

function hasConflictingParent(issue: FactoryIssueDto, parents: Map<string, string | undefined>): boolean {
  const declared = issue.parentId;
  const edges = (issue.dependencies ?? [])
    .filter((edge) => edge.type === "parent-child")
    .map((edge) => edge.dependsOnId);
  const distinct = new Set<string>();
  if (declared) distinct.add(declared);
  for (const edge of edges) distinct.add(edge);
  return distinct.size > 1 && parents.get(issue.id) === undefined;
}

function buildColumns(issues: readonly FactoryIssueDto[]): ProjectedColumn[] {
  const byStatus = new Map<string, FactoryIssueDto[]>();
  for (const status of FACTORY_STATUSES) byStatus.set(status, []);
  for (const issue of issues) {
    const rows = byStatus.get(issue.status) ?? [];
    rows.push(issue);
    byStatus.set(issue.status, rows);
  }
  return [...byStatus.entries()]
    .sort((left, right) => statusRank(left[0]) - statusRank(right[0]) || compareText(left[0], right[0]))
    .map(([status, rows]) => ({ status, issues: sortIssues(rows) }));
}

export function sortIssues(issues: readonly FactoryIssueDto[]): FactoryIssueDto[] {
  return [...issues].sort(
    (left, right) =>
      statusRank(left.status) - statusRank(right.status) ||
      left.priority - right.priority ||
      left.createdAt.localeCompare(right.createdAt) ||
      compareText(left.id, right.id),
  );
}

function statusRank(status: string): number {
  return STATUS_RANK.get(status) ?? FACTORY_STATUSES.length;
}

function sortDiagnostics(diagnostics: ProjectionDiagnostic[]): ProjectionDiagnostic[] {
  return [...diagnostics].sort(
    (left, right) =>
      compareText(left.code, right.code) || compareText(left.issueId ?? "", right.issueId ?? ""),
  );
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
