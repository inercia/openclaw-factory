/**
 * Independent decoders for the `bd` read envelopes.
 *
 * `list` and `show` do not share a shape: list rows carry edge records and no
 * revision/lease fields, show rows carry enriched dependency issues. Decoding
 * them separately keeps additive CLI fields from breaking the read path and
 * prevents a `show` payload from being mistaken for a board snapshot.
 *
 * These decoders validate required fields, drop the values the viewer must not
 * render, and quarantine malformed rows with diagnostics instead of guessing.
 * Hierarchy and board membership are a different concern: see `project.ts`.
 */

import {
  FACTORY_WORK_ISSUE_TYPES,
  type FactoryBoardMarker,
  type FactoryChildDto,
  type FactoryDependencyEdge,
  type FactoryIssueDetailDto,
  type FactoryIssueDto,
  type FactoryIssueRef,
  type FactoryPriority,
} from "../../shared/contracts.ts";
import { readDeliveryEvidenceMetadata } from "../delivery/delivery-evidence.ts";
import {
  readDeliveryIntegrationChoice,
  readDeliveryRequirementOverrides,
} from "../delivery/delivery-policy.ts";
import { deliveryEvidenceRevision } from "../delivery/delivery-transitions.ts";

/** Issue types created by coordination commands; never rendered as work. */
export const FILTERED_ISSUE_TYPES = ["message", "molecule", "gate", "event"] as const;

export type DecodeDiagnosticCode =
  | "invalid_board_marker"
  | "invalid_workdir"
  | "invalid_repository"
  | "invalid_worktree"
  | "invalid_worktree_intent"
  | "filtered_type"
  | "invalid_dependency"
  | "invalid_row"
  | "unsupported_issue_type";

export interface DecodeDiagnostic {
  readonly code: DecodeDiagnosticCode;
  readonly issueId?: string;
  readonly detail: string;
}

export interface DecodedIssues<T> {
  readonly issues: readonly T[];
  readonly diagnostics: readonly DecodeDiagnostic[];
}

type RawRow = Record<string, unknown>;

const WORK_TYPES = new Set<string>(FACTORY_WORK_ISSUE_TYPES);
const FILTERED_TYPES = new Set<string>(FILTERED_ISSUE_TYPES);

export function decodeListPayload(payload: unknown): DecodedIssues<FactoryIssueDto> {
  return decodeRows(payload, "list", (row) => {
    const dependencies: FactoryDependencyEdge[] = [];
    const diagnostics: DecodeDiagnostic[] = [];
    const id = row.id as string;

    if (row.dependencies !== undefined) {
      if (!Array.isArray(row.dependencies)) {
        diagnostics.push({
          code: "invalid_dependency",
          issueId: id,
          detail: "dependencies is not an array; edges dropped",
        });
      } else {
        for (const edge of row.dependencies) {
          const parsed = decodeEdge(edge);
          if (!parsed) {
            diagnostics.push({
              code: "invalid_dependency",
              issueId: id,
              detail: "dependency edge lacks issue_id/depends_on_id/type",
            });
            continue;
          }
          dependencies.push(parsed);
        }
      }
    }

    const marker = parseBoardMarker(row.metadata);
    const delivery = deliverySummaryOf(row.metadata);
    const integrationChoice = integrationChoiceOf(row);
    if (marker.problem) {
      diagnostics.push({
        code: "invalid_board_marker",
        issueId: id,
        detail: marker.problem,
      });
    }
    const workdir = workdirOf(row);
    if (workdir.problem) {
      diagnostics.push({ code: "invalid_workdir", issueId: id, detail: workdir.problem });
    }
    const repository = repositoryOf(row);
    if (repository.problem) {
      diagnostics.push({ code: "invalid_repository", issueId: id, detail: repository.problem });
    }
    const worktree = worktreeOf(row);
    if (worktree.problem) {
      diagnostics.push({ code: "invalid_worktree", issueId: id, detail: worktree.problem });
    }
    if (worktree.intentProblem) {
      diagnostics.push({
        code: "invalid_worktree_intent",
        issueId: id,
        detail: worktree.intentProblem,
      });
    }

    const issue: FactoryIssueDto = {
      id,
      title: row.title as string,
      issueType: row.issue_type as FactoryIssueDto["issueType"],
      status: row.status as FactoryIssueDto["status"],
      priority: row.priority as FactoryPriority,
      labels: stringArray(row.labels),
      dependencyCount: numberOrZero(row.dependency_count),
      dependentCount: numberOrZero(row.dependent_count),
      commentCount: numberOrZero(row.comment_count),
      createdAt: row.created_at as string,
      updatedAt: row.updated_at as string,
      ...(typeof row.closed_at === "string" && row.closed_at && Number.isFinite(Date.parse(row.closed_at))
        ? { closedAt: row.closed_at }
        : {}),
      ...(typeof row.defer_until === "string" && row.defer_until
        ? { deferUntil: row.defer_until }
        : {}),
      ...(row.pinned === true ? { pinned: true } : {}),
      ...(row.ephemeral === true ? { ephemeral: true } : {}),
      ...(typeof row.parent === "string" && row.parent ? { parentId: row.parent } : {}),
      ...(typeof row.assignee === "string" && row.assignee ? { assignee: row.assignee } : {}),
      ...(workdirOf(row).path ? { workdir: workdirOf(row).path! } : {}),
      ...(repository.path ? { repository: repository.path } : {}),
      ...(worktree.path ? { worktree: worktree.path } : {}),
      ...(worktree.path && worktree.branch ? { worktreeBranch: worktree.branch } : {}),
      ...(worktree.mode ? { worktreeMode: worktree.mode } : {}),
      ...(integrationChoice.value ? { integrationChoice: integrationChoice.value } : {}),
      ...(integrationChoice.diagnostic ? { integrationChoiceError: integrationChoice.diagnostic } : {}),
      ...requirementOverrides(row),
      ...(worktree.baseRef ? { worktreeBaseRef: worktree.baseRef } : {}),
      ...(worktree.name ? { worktreeName: worktree.name } : {}),
      ...(manualOnlyOf(row) ? { manualOnly: true } : {}),
      ...(integrationOverrideOf(row) ? { integrationOverride: integrationOverrideOf(row)! } : {}),
      ...(dependencies.length > 0 ? { dependencies } : {}),
      ...(delivery ? { delivery } : {}),
      ...(dispatchLedgerOf(row.metadata) ? { dispatchLedger: dispatchLedgerOf(row.metadata) } : {}),
      ...(marker.marker ? { board: marker.marker } : {}),
      ...(marker.problem ? { boardError: marker.problem } : {}),
    };
    return { value: issue, diagnostics };
  });
}

/**
 * Validates `metadata.openclawFactory`. The legacy `openclawBeads` namespace is
 * accepted for existing stores. Labels are inherited by children and survive a
 * reparent, so an explicit marker remains the only board signal we trust.
 */
export function parseBoardMarker(metadata: unknown): {
  marker?: FactoryBoardMarker;
  problem?: string;
} {
  if (metadata === undefined || metadata === null) return {};
  if (typeof metadata !== "object" || Array.isArray(metadata)) {
    return { problem: "metadata is not an object; board marker ignored" };
  }
  const value = metadata as Record<string, unknown>;
  const factory = value.openclawFactory;
  const legacy = value.openclawBeads;
  if (factory !== undefined && legacy !== undefined) {
    return { problem: "both Factory and legacy board markers are present" };
  }
  const namespace = factory !== undefined
    ? "openclawFactory"
    : legacy !== undefined
      ? "openclawBeads"
      : undefined;
  if (!namespace) return {};
  const marker = namespace === "openclawFactory" ? factory : legacy;
  if (typeof marker !== "object" || marker === null || Array.isArray(marker)) {
    return { problem: `${namespace} marker is not an object` };
  }
  const record = marker as Record<string, unknown>;
  if (record.kind !== "board") {
    return { problem: `unsupported marker kind "${String(record.kind)}"` };
  }
  if (record.schemaVersion !== 1) {
    return { problem: `unsupported marker schemaVersion "${String(record.schemaVersion)}"` };
  }
  const board = record.board;
  if (typeof board !== "object" || board === null || Array.isArray(board)) {
    return { problem: "board marker lacks a board object" };
  }
  const boardRecord = board as Record<string, unknown>;
  if (typeof boardRecord.key !== "string" || !boardRecord.key.trim()) {
    return { problem: "board key must be a nonempty string" };
  }
  if (boardRecord.icon !== undefined && typeof boardRecord.icon !== "string") {
    return { problem: "board icon must be a string" };
  }
  if (boardRecord.color !== undefined && typeof boardRecord.color !== "string") {
    return { problem: "board color must be a string" };
  }
  return {
    marker: {
      key: boardRecord.key,
      schemaVersion: 1,
      namespace,
      ...(typeof boardRecord.icon === "string" ? { icon: boardRecord.icon } : {}),
      ...(typeof boardRecord.color === "string" ? { color: boardRecord.color } : {}),
    },
  };
}

export function decodeShowPayload(payload: unknown): DecodedIssues<FactoryIssueDetailDto> {
  return decodeRows(payload, "show", (row) => {
    const related: FactoryIssueRef[] = [];
    const diagnostics: DecodeDiagnostic[] = [];
    const id = row.id as string;
    const repository = repositoryOf(row);
    const integrationChoice = integrationChoiceOf(row);
    if (repository.problem) {
      diagnostics.push({ code: "invalid_repository", issueId: id, detail: repository.problem });
    }
    const worktree = worktreeOf(row);
    if (worktree.problem) {
      diagnostics.push({ code: "invalid_worktree", issueId: id, detail: worktree.problem });
    }
    if (worktree.intentProblem) {
      diagnostics.push({
        code: "invalid_worktree_intent",
        issueId: id,
        detail: worktree.intentProblem,
      });
    }

    if (row.dependencies !== undefined) {
      if (!Array.isArray(row.dependencies)) {
        diagnostics.push({
          code: "invalid_dependency",
          issueId: id,
          detail: "show dependencies is not an array; related issues dropped",
        });
      } else {
        for (const entry of row.dependencies) {
          const ref = decodeRelated(entry);
          if (!ref) {
            diagnostics.push({
              code: "invalid_dependency",
              issueId: id,
              detail: "enriched dependency lacks id/title",
            });
            continue;
          }
          related.push(ref);
        }
      }
    }

    const issue: FactoryIssueDetailDto = {
      id,
      title: row.title as string,
      issueType: row.issue_type as FactoryIssueDetailDto["issueType"],
      status: row.status as FactoryIssueDetailDto["status"],
      priority: row.priority as FactoryPriority,
      labels: stringArray(row.labels),
      dependencyCount: numberOrZero(row.dependency_count),
      dependentCount: numberOrZero(row.dependent_count),
      commentCount: numberOrZero(row.comment_count),
      createdAt: row.created_at as string,
      updatedAt: row.updated_at as string,
      ...(typeof row.closed_at === "string" && row.closed_at && Number.isFinite(Date.parse(row.closed_at))
        ? { closedAt: row.closed_at }
        : {}),
      ...(typeof row.defer_until === "string" && row.defer_until
        ? { deferUntil: row.defer_until }
        : {}),
      related,
      ...(typeof row.parent === "string" && row.parent ? { parentId: row.parent } : {}),
      ...(typeof row.assignee === "string" && row.assignee ? { assignee: row.assignee } : {}),
      ...(workdirOf(row).path ? { workdir: workdirOf(row).path! } : {}),
      ...(repository.path ? { repository: repository.path } : {}),
      ...(worktree.path ? { worktree: worktree.path } : {}),
      ...(worktree.path && worktree.branch ? { worktreeBranch: worktree.branch } : {}),
      ...(worktree.mode ? { worktreeMode: worktree.mode } : {}),
      ...(integrationChoice.value ? { integrationChoice: integrationChoice.value } : {}),
      ...(integrationChoice.diagnostic ? { integrationChoiceError: integrationChoice.diagnostic } : {}),
      ...requirementOverrides(row),
      ...(worktree.baseRef ? { worktreeBaseRef: worktree.baseRef } : {}),
      ...(worktree.name ? { worktreeName: worktree.name } : {}),
      ...(manualOnlyOf(row) ? { manualOnly: true } : {}),
      ...(integrationOverrideOf(row) ? { integrationOverride: integrationOverrideOf(row)! } : {}),
      ...(schedulerTokenOf(row) ? { schedulerToken: schedulerTokenOf(row)! } : {}),
      ...(typeof row.revision === "string" && row.revision ? { revision: row.revision } : {}),
      ...(typeof row.description === "string" ? { description: row.description } : {}),
      ...(typeof row.acceptance_criteria === "string"
        ? { acceptanceCriteria: row.acceptance_criteria }
        : {}),
      ...(typeof row.notes === "string" ? { notes: row.notes } : {}),
      ...(deliverySummaryOf(row.metadata) ? { delivery: deliverySummaryOf(row.metadata)! } : {}),
      ...(dispatchLedgerOf(row.metadata) ? { dispatchLedger: dispatchLedgerOf(row.metadata) } : {}),
    };
    return { value: issue, diagnostics };
  });
}

function dispatchLedgerOf(metadata: unknown): string | undefined {
  if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) return undefined;
  const value = (metadata as Record<string, unknown>)["beads.delivery.order"];
  return typeof value === "string" && value.length > 0 && value.length <= 16_384
    ? value
    : undefined;
}

function deliverySummaryOf(metadata: unknown) {
  const state = readDeliveryEvidenceMetadata(metadata);
  if (state.status === "absent") return { status: state.status } as const;
  if (state.status !== "valid") {
    return {
      status: state.status,
      revision: deliveryEvidenceRevision(state),
      ...(state.diagnostics.length
        ? { diagnostics: state.diagnostics.map((entry) => entry.message) }
        : {}),
    } as const;
  }
  const evidence = state.evidence;
  const worktreePath = evidence.worktree?.path ?? evidence.primarySession?.verifiedWorktree;
  return {
    status: state.status,
    revision: deliveryEvidenceRevision(state),
    repositoryId: evidence.repository.id,
    ...(evidence.repository.root ? { repositoryRoot: evidence.repository.root } : {}),
    targetBranch: evidence.target.branch,
    ...(worktreePath ? { worktreePath } : {}),
    ...(evidence.integrationMode ? { integrationMode: evidence.integrationMode } : {}),
    ...(evidence.integrationOverride ? { integrationOverride: evidence.integrationOverride } : {}),
    ...(evidence.implementation
      ? {
          implementationSha: evidence.implementation.headSha,
          checks: evidence.implementation.checks.map((check) => ({
            name: check.name,
            status: check.status,
            ...(check.command ? { command: check.command } : {}),
          })),
          limitations: [...evidence.implementation.limitations],
        }
      : {}),
    ...(evidence.primarySession
      ? { primarySession: evidence.primarySession.session }
      : {}),
    ...(evidence.publication
      ? {
          publication: {
            publishingSessionKey: evidence.publication.publishingSession.sessionKey,
            requestId: evidence.publication.requestId,
            pullRequestUrl: evidence.publication.pullRequestUrl,
            repositoryId: evidence.publication.repositoryId,
            sourceSha: evidence.publication.sourceSha,
            branch: evidence.publication.workspace.branch,
            workspacePath: evidence.publication.workspace.path,
            boundAt: evidence.publication.boundAt,
          },
        }
      : {}),
    ...(evidence.roleSessions.length
      ? {
          roleSessions: evidence.roleSessions.map((entry) => ({
            role: entry.role,
            sessionKey: entry.session.sessionKey,
            ...(entry.session.agentId ? { agentId: entry.session.agentId } : {}),
          })),
        }
      : {}),
    ...(evidence.review
      ? {
          review: {
            status: evidence.review.status,
            reviewerKind: evidence.review.reviewerKind,
            independent: evidence.review.independent,
            ...(evidence.review.reviewedSha
              ? { reviewedSha: evidence.review.reviewedSha }
              : {}),
            ...(evidence.review.reviewerIdentity
              ? { reviewerIdentity: evidence.review.reviewerIdentity }
              : {}),
            ...(evidence.review.reviewedAt ? { reviewedAt: evidence.review.reviewedAt } : {}),
          },
        }
      : {}),
    ...(evidence.integration
      ? {
          integration: {
            mode: evidence.integration.mode,
            state: evidence.integration.state,
            targetBranch: evidence.integration.targetBranch,
            sourceSha: evidence.integration.sourceSha,
            ...(evidence.integration.resultingSha
              ? { resultingSha: evidence.integration.resultingSha }
              : {}),
            ...(evidence.integration.pullRequest?.url
              ? { pullRequestUrl: evidence.integration.pullRequest.url }
              : {}),
            ...(evidence.integration.failure ? { failure: evidence.integration.failure } : {}),
            ...(evidence.integration.failureCode
              ? { failureCode: evidence.integration.failureCode }
              : {}),
            ...(evidence.integration.conflictPaths && evidence.integration.conflictPaths.length > 0
              ? { conflictPaths: evidence.integration.conflictPaths }
              : {}),
            ...(evidence.integration.recovery
              ? { recovery: evidence.integration.recovery }
              : {}),
          },
        }
      : {}),
  } as const;
}

function decodeRows<T>(
  payload: unknown,
  envelope: "list" | "show",
  map: (row: RawRow) => { value: T; diagnostics: DecodeDiagnostic[] },
): DecodedIssues<T> {
  const diagnostics: DecodeDiagnostic[] = [];
  if (!Array.isArray(payload)) {
    diagnostics.push({
      code: "invalid_row",
      detail: `bd ${envelope} payload is not an array`,
    });
    return { issues: [], diagnostics };
  }

  const issues: T[] = [];
  const seen = new Set<string>();
  for (const row of payload) {
    if (!isRecord(row)) {
      diagnostics.push({ code: "invalid_row", detail: "row is not an object" });
      continue;
    }
    const invalid = validateRow(row);
    if (invalid) {
      diagnostics.push({
        code: "invalid_row",
        detail: invalid,
        ...(typeof row.id === "string" ? { issueId: row.id } : {}),
      });
      continue;
    }

    const id = row.id as string;
    const issueType = row.issue_type as string;
    if (FILTERED_TYPES.has(issueType)) {
      diagnostics.push({
        code: "filtered_type",
        issueId: id,
        detail: `issue type "${issueType}" is coordination metadata, not work`,
      });
      continue;
    }
    if (!WORK_TYPES.has(issueType)) {
      // Additive tolerance: render the raw type instead of dropping the row.
      diagnostics.push({
        code: "unsupported_issue_type",
        issueId: id,
        detail: `unknown issue type "${issueType}" rendered as-is`,
      });
    }
    if (seen.has(id)) {
      diagnostics.push({
        code: "invalid_row",
        issueId: id,
        detail: "duplicate issue ID in payload; later row dropped",
      });
      continue;
    }
    seen.add(id);

    const decoded = map(row);
    issues.push(decoded.value);
    diagnostics.push(...decoded.diagnostics);
  }
  return { issues, diagnostics };
}

function validateRow(row: RawRow): string | undefined {
  if (typeof row.id !== "string" || !row.id) return "missing id";
  if (typeof row.title !== "string") return "missing title";
  if (typeof row.issue_type !== "string" || !row.issue_type) return "missing issue_type";
  if (typeof row.status !== "string" || !row.status) return "missing status";
  if (
    typeof row.priority !== "number" ||
    !Number.isInteger(row.priority) ||
    row.priority < 0 ||
    row.priority > 4
  ) {
    return "priority must be an integer 0-4";
  }
  if (typeof row.created_at !== "string" || typeof row.updated_at !== "string") {
    return "missing timestamps";
  }
  if (row.labels !== undefined && !Array.isArray(row.labels)) return "labels must be an array";
  return undefined;
}

function decodeEdge(edge: unknown): FactoryDependencyEdge | undefined {
  if (!isRecord(edge)) return undefined;
  const { issue_id: issueId, depends_on_id: dependsOnId, type } = edge;
  if (typeof issueId !== "string" || typeof dependsOnId !== "string") return undefined;
  if (typeof type !== "string" || !type) return undefined;
  return { issueId, dependsOnId, type };
}


/** Longest working directory this viewer accepts (paths, not blobs). */
export const MAX_WORKDIR_CHARS = 1024;

/** Longest recorded branch name this viewer accepts. */
export const MAX_WORKTREE_BRANCH_CHARS = 255;

function parseAbsolutePath(
  value: unknown,
  label: string,
): { path?: string; problem?: string } {
  if (value === undefined || value === null) return {};
  if (typeof value !== "string") return { problem: `${label} is not a string; ignored` };
  if (!value) return {};
  if (value.length > MAX_WORKDIR_CHARS) {
    return { problem: `${label} is too long; ignored` };
  }
  if (value.includes("\u0000")) return { problem: `${label} contains a NUL byte; ignored` };
  if (!value.startsWith("/")) return { problem: `${label} is not absolute; ignored` };
  if (value.split("/").includes("..")) {
    return { problem: `${label} contains a traversal segment; ignored` };
  }
  return { path: value };
}

/**
 * A ticket's working directory, from the factory.workdir metadata key. It is a path,
 * never markup, and it is either absolute and traversal-free or not accepted:
 * normalising a wrong path would hide the mistake until a session ran elsewhere.
 */
export function parseWorkdir(value: unknown): { path?: string; problem?: string } {
  return parseAbsolutePath(value, "factory.workdir");
}

/** The absolute checkout path a ticket records in its `worktree` metadata key. */
export function parseWorktreePath(value: unknown): { path?: string; problem?: string } {
  return parseAbsolutePath(value, "worktree");
}

/** The absolute primary checkout recorded in `factory.repo`. */
export function parseRepositoryPath(value: unknown): { path?: string; problem?: string } {
  return parseAbsolutePath(value, "factory.repo");
}

/**
 * Characters git refuses in a ref, plus whitespace and control characters: a
 * base ref from ticket metadata is untrusted and is never repaired.
 */
const REF_SPECIAL_CODES = new Set([126, 94, 58, 63, 42, 91, 93, 92]); // ~ ^ : ? * [ ] and backslash

/** Whitespace, control characters and the specials git refuses in a ref. */
function unsafeRefCharacter(character: string): boolean {
  const code = character.codePointAt(0) ?? 0;
  return code <= 0x20 || code === 0x7f || REF_SPECIAL_CODES.has(code);
}

/** Longest managed worktree name prefix this viewer accepts. */
export const MAX_WORKTREE_NAME_CHARS = 41;

/**
 * Per-ticket managed worktree intent, from the flat `worktreeMode` metadata key.
 * `managed` is the only accepted value: a typo must not silently create a
 * checkout, and there is no per-ticket opt-out from a required policy.
 */
export function parseWorktreeMode(value: unknown): {
  mode?: "managed" | "none";
  problem?: string;
} {
  if (value === undefined || value === null) return {};
  if (typeof value !== "string") return { problem: "worktreeMode is not a string; ignored" };
  const mode = value.trim();
  if (!mode) return {};
  if (mode !== "managed" && mode !== "none") {
    return { problem: 'worktreeMode must be "managed" or "none"; ignored' };
  }
  return { mode };
}

/**
 * Base ref for a managed checkout, from `worktreeBaseRef`. It is passed to the
 * host's worktree creation, so an invalid ref is dropped here instead of
 * failing a launch later.
 */
export function parseWorktreeBaseRef(value: unknown): { baseRef?: string; problem?: string } {
  if (value === undefined || value === null) return {};
  if (typeof value !== "string") return { problem: "worktreeBaseRef is not a string; ignored" };
  const baseRef = value.trim();
  if (!baseRef) return {};
  if (baseRef.length > MAX_WORKTREE_BRANCH_CHARS) {
    return { problem: "worktreeBaseRef is too long; ignored" };
  }
  if ([...baseRef].some(unsafeRefCharacter)) {
    return { problem: "worktreeBaseRef contains whitespace, control or ref-special characters; ignored" };
  }
  if (
    baseRef.startsWith("-") ||
    baseRef.startsWith(".") ||
    baseRef.endsWith("/") ||
    baseRef.endsWith(".")
  ) {
    return { problem: "worktreeBaseRef is not a usable ref name; ignored" };
  }
  if (baseRef.includes("..") || baseRef.includes("@{") || baseRef.endsWith(".lock")) {
    return { problem: "worktreeBaseRef contains an unsafe sequence; ignored" };
  }
  return { baseRef };
}

/** Name prefix for a managed checkout, from `worktreeName`; the ticket id follows. */
export function parseWorktreeName(value: unknown): { name?: string; problem?: string } {
  if (value === undefined || value === null) return {};
  if (
    typeof value !== "string" ||
    value.length > MAX_WORKTREE_NAME_CHARS ||
    !/^[a-z0-9][a-z0-9-]*$/.test(value)
  ) {
    return { problem: "worktreeName must be a lowercase prefix of up to 41 characters; ignored" };
  }
  return { name: value };
}

/** A usable branch name from `worktreeBranch`; it is reported, never checked out. */
export function parseWorktreeBranch(value: unknown): { branch?: string; problem?: string } {
  if (value === undefined || value === null) return {};
  if (typeof value !== "string") {
    return { problem: "worktreeBranch is not a string; ignored" };
  }
  const branch = value.trim();
  if (!branch) return {};
  if (branch.length > MAX_WORKTREE_BRANCH_CHARS) {
    return { problem: "worktreeBranch is too long; ignored" };
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\s]/.test(branch)) {
    return { problem: "worktreeBranch contains whitespace or control characters; ignored" };
  }
  return { branch };
}

function schedulerTokenOf(row: RawRow): string | undefined {
  const metadata = row.metadata;
  if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) return undefined;
  const value = (metadata as Record<string, unknown>)["factory.scheduler"];
  return typeof value === "string" && /^[A-Za-z0-9:._-]{3,200}$/.test(value) ? value : undefined;
}

function manualOnlyOf(row: RawRow): boolean | undefined {
  const metadata = row.metadata;
  if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) return undefined;
  return (metadata as Record<string, unknown>)["factory.manualOnly"] === true ? true : undefined;
}

function integrationChoiceOf(row: RawRow) {
  return readDeliveryIntegrationChoice(row.metadata);
}

/**
 * Per-ticket delivery requirement overrides. Only booleans are reported: an
 * invalid value is a store defect the delivery reads diagnose, and the board
 * must not guess a requirement from it.
 */
function requirementOverrides(row: RawRow): {
  requireVerification?: boolean;
  requireIntegration?: boolean;
  requirementError?: string;
} {
  // Reuse the delivery reader so the board projection, the bulk requirement read
  // and the single-ticket read diagnose an invalid value identically.
  const parsed = readDeliveryRequirementOverrides(row.metadata);
  return {
    ...parsed.overrides,
    ...(parsed.diagnostic ? { requirementError: parsed.diagnostic } : {}),
  };
}

function integrationOverrideOf(row: RawRow): "merge" | "pull_request" | "none" | undefined {
  return integrationChoiceOf(row).value;
}

function workdirOf(row: RawRow): { path?: string; problem?: string } {
  const metadata = row.metadata;
  if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) return {};
  return parseWorkdir((metadata as Record<string, unknown>)["factory.workdir"]);
}

function repositoryOf(row: RawRow): { path?: string; problem?: string } {
  const metadata = row.metadata;
  if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) return {};
  return parseRepositoryPath((metadata as Record<string, unknown>)["factory.repo"]);
}

interface WorktreeMetadata {
  readonly path?: string;
  readonly branch?: string;
  readonly mode?: "managed" | "none";
  readonly baseRef?: string;
  readonly name?: string;
  /** Problem with the recorded checkout itself. */
  readonly problem?: string;
  /** Problem with the managed-worktree intent keys. */
  readonly intentProblem?: string;
}

function worktreeOf(row: RawRow): WorktreeMetadata {
  const metadata = row.metadata;
  if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) return {};
  const record = metadata as Record<string, unknown>;
  const path = parseWorktreePath(record.worktree);
  const branch = parseWorktreeBranch(record.worktreeBranch);
  const mode = parseWorktreeMode(record.worktreeMode);
  const baseRef = parseWorktreeBaseRef(record.worktreeBaseRef);
  const name = parseWorktreeName(record.worktreeName);
  const problem = path.problem ?? branch.problem;
  const intentProblem = mode.problem ?? baseRef.problem ?? name.problem;
  return {
    ...(path.path ? { path: path.path } : {}),
    ...(path.path && branch.branch ? { branch: branch.branch } : {}),
    ...(mode.mode ? { mode: mode.mode } : {}),
    ...(baseRef.baseRef ? { baseRef: baseRef.baseRef } : {}),
    ...(name.name ? { name: name.name } : {}),
    ...(problem ? { problem } : {}),
    ...(intentProblem ? { intentProblem } : {}),
  };
}

function decodeRelated(entry: unknown): FactoryIssueRef | undefined {
  if (!isRecord(entry)) return undefined;
  if (typeof entry.id !== "string" || typeof entry.title !== "string") return undefined;
  // `dependency_type` is the kind of the edge. Keep it verbatim and leave it
  // absent when the CLI does not report one: the viewer shows an explicit
  // unknown relation instead of guessing a specific kind.
  const dependencyType =
    typeof entry.dependency_type === "string" && entry.dependency_type.trim()
      ? entry.dependency_type
      : undefined;
  return {
    id: entry.id,
    title: entry.title,
    ...(dependencyType ? { dependencyType } : {}),
  };
}

function isRecord(value: unknown): value is RawRow {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function numberOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export interface FactoryCommentDto {
  readonly id: string;
  readonly author?: string;
  readonly text: string;
  readonly createdAt: string;
}

/** Bounds so a chatty ticket cannot blow the payload budget. */
export const MAX_COMMENTS = 100;
/** An epic's breakdown is a list, not a report: bound it and keep it textual. */
export const MAX_CHILDREN = 200;
export const MAX_COMMENT_CHARS = 4000;

/**
 * Comments are untrusted text: they are trimmed, length-capped and returned as
 * strings only. Newest first, so a bounded list keeps the recent discussion.
 */
export function decodeCommentsPayload(payload: unknown): FactoryCommentDto[] {
  if (!Array.isArray(payload)) return [];
  const comments: FactoryCommentDto[] = [];
  for (const entry of payload) {
    if (!isRecord(entry)) continue;
    const text = typeof entry.text === "string" ? entry.text : "";
    if (!text) continue;
    const id = typeof entry.id === "string" ? entry.id : "";
    const createdAt = typeof entry.created_at === "string" ? entry.created_at : "";
    if (!id || !createdAt) continue;
    comments.push({
      id,
      text: text.length > MAX_COMMENT_CHARS ? `${text.slice(0, MAX_COMMENT_CHARS)}…` : text,
      createdAt,
      ...(typeof entry.author === "string" && entry.author ? { author: entry.author } : {}),
    });
  }
  return comments
    .toSorted((left, right) => right.createdAt.localeCompare(left.createdAt))
    .slice(0, MAX_COMMENTS);
}

/**
 * Children of an epic, from `bd children`. Rows without identity or state are
 * dropped rather than guessed, the list is bounded, and every value stays text.
 */
export function decodeChildrenPayload(payload: unknown): FactoryChildDto[] {
  if (!Array.isArray(payload)) return [];
  const children: FactoryChildDto[] = [];
  for (const entry of payload) {
    if (!isRecord(entry)) continue;
    const id = typeof entry.id === "string" ? entry.id : "";
    const title = typeof entry.title === "string" ? entry.title : "";
    const status = typeof entry.status === "string" ? entry.status : "";
    if (!id || !title || !status) continue;
    const priority = typeof entry.priority === "number" && Number.isFinite(entry.priority)
      ? entry.priority
      : 2;
    children.push({
      id,
      title,
      status,
      issueType: typeof entry.issue_type === "string" && entry.issue_type ? entry.issue_type : "task",
      priority,
    });
  }
  return children.slice(0, MAX_CHILDREN);
}
