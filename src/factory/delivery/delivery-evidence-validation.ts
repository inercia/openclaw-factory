/** Validation and serialization for per-ticket delivery evidence. */

import { DELIVERY_EVIDENCE_METADATA_KEY } from "./delivery-keys.ts";
import { isValidTargetBranch } from "./delivery-policy.ts";
import {
  DELIVERY_EVIDENCE_SCHEMA_VERSION,
  DeliveryEvidenceValidationError,
  DELIVERY_MAX_CONFLICT_PATHS,
  type DeliveryEvidence,
  type DeliveryEvidenceDiagnostic,
  type DeliveryEvidenceState,
  type DeliveryIntegrationEvidence,
  type DeliveryMergeFailureCode,
  type DeliveryPullRequestEvidence,
  type DeliveryReviewEvidence,
  type DeliveryRoleSession,
} from "./delivery-evidence-model.ts";

const DELIVERY_MERGE_FAILURE_CODES: readonly DeliveryMergeFailureCode[] = [
  "conflict",
  "dirty_target",
  "target_changed",
  "source_missing",
  "merge_error",
];

const KNOWN_EVIDENCE_KEYS = new Set([
  "schemaVersion",
  "repository",
  "target",
  "worktree",
  "primarySession",
  "publication",
  "roleSessions",
  "implementation",
  "reviewRequests",
  "review",
  "integration",
  "nonCode",
  "integrationMode",
  "integrationOverride",
]);

const SHA_PATTERN = /^[0-9a-f]{7,64}$/;
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isText(value: unknown, max = 500): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max && !CONTROL.test(value);
}

export function isOptionalText(value: unknown, max = 500): boolean {
  return value === undefined || isText(value, max);
}

export function isDeliveryConflictPath(value: unknown): value is string {
  if (!isText(value, 300)) return false;
  if (/^[\\/]/.test(value) || /^[A-Za-z]:[\\/]/.test(value)) return false;
  return !value.split(/[\\/]/).includes("..");
}

export function isSha(value: unknown): value is string {
  return typeof value === "string" && SHA_PATTERN.test(value);
}

function isOptionalSha(value: unknown): boolean {
  return value === undefined || isSha(value);
}

export function isAbsolutePath(value: unknown): value is string {
  return isText(value, 4096) && value.startsWith("/");
}

export function isOptionalAbsolutePath(value: unknown): boolean {
  return value === undefined || isAbsolutePath(value);
}

function sessionDiagnostics(value: unknown, path: string, diagnostics: DeliveryEvidenceDiagnostic[]): boolean {
  if (!isRecord(value) || !isText(value.sessionKey, 300) || !isOptionalText(value.agentId, 200)) {
    diagnostics.push({ code: "invalid_session", path, message: `${path} is not a valid session reference` });
    return false;
  }
  return true;
}

function collectReviewDiagnostics(
  value: unknown,
  diagnostics: DeliveryEvidenceDiagnostic[],
): DeliveryReviewEvidence | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    diagnostics.push({ code: "invalid_review", path: "review", message: "review must be an object" });
    return undefined;
  }
  if (!["pending", "approved", "changes_requested"].includes(String(value.status))) {
    diagnostics.push({ code: "invalid_review", path: "review.status", message: "review.status is invalid" });
  }
  if (value.reviewerKind !== "agent" && value.reviewerKind !== "human") {
    diagnostics.push({
      code: "invalid_review",
      path: "review.reviewerKind",
      message: "review.reviewerKind must be agent or human",
    });
  }
  if (typeof value.independent !== "boolean") {
    diagnostics.push({
      code: "invalid_review",
      path: "review.independent",
      message: "review.independent must be a boolean",
    });
  }
  if (!isOptionalSha(value.reviewedSha)) {
    diagnostics.push({
      code: "invalid_review",
      path: "review.reviewedSha",
      message: "review.reviewedSha must be a git object id",
    });
  }
  if (value.reviewerSession !== undefined) {
    sessionDiagnostics(value.reviewerSession, "review.reviewerSession", diagnostics);
  }
  if (!isOptionalText(value.reviewerIdentity, 300) || !isOptionalText(value.reviewRunId, 300)) {
    diagnostics.push({
      code: "invalid_review",
      path: "review",
      message: "reviewer identity or review run is invalid",
    });
  }
  if (value.findings !== undefined) {
    if (!Array.isArray(value.findings)) {
      diagnostics.push({ code: "invalid_review", path: "review.findings", message: "review.findings must be an array" });
    } else {
      value.findings.forEach((finding, index) => {
        if (
          !isRecord(finding) ||
          !["error", "warning", "note"].includes(String(finding.severity)) ||
          !isText(finding.summary, 2000) ||
          !isOptionalText(finding.path, 2000) ||
          (finding.line !== undefined && (!Number.isInteger(finding.line) || (finding.line as number) <= 0))
        ) {
          diagnostics.push({ code: "invalid_review", path: `review.findings[${index}]`, message: "review finding is invalid" });
        }
      });
    }
  }
  if (!isOptionalText(value.reviewedAt, 100)) {
    diagnostics.push({
      code: "invalid_review",
      path: "review.reviewedAt",
      message: "review.reviewedAt is invalid",
    });
  }
  return value as unknown as DeliveryReviewEvidence;
}

function collectIntegrationDiagnostics(
  value: unknown,
  diagnostics: DeliveryEvidenceDiagnostic[],
): DeliveryIntegrationEvidence | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    diagnostics.push({
      code: "invalid_integration",
      path: "integration",
      message: "integration must be an object",
    });
    return undefined;
  }
  if (value.mode !== "direct_merge" && value.mode !== "pull_request" && value.mode !== "agent_assisted") {
    diagnostics.push({ code: "invalid_integration", path: "integration.mode", message: "integration.mode is invalid" });
  }
  if (!["pending", "integrated", "failed"].includes(String(value.state))) {
    diagnostics.push({
      code: "invalid_integration",
      path: "integration.state",
      message: "integration.state is invalid",
    });
  }
  if (typeof value.targetBranch !== "string" || !isValidTargetBranch(value.targetBranch)) {
    diagnostics.push({
      code: "invalid_integration",
      path: "integration.targetBranch",
      message: "integration.targetBranch is not a valid branch",
    });
  }
  if (!isSha(value.sourceSha)) {
    diagnostics.push({
      code: "invalid_integration",
      path: "integration.sourceSha",
      message: "integration.sourceSha must be a git object id",
    });
  }
  if (!isOptionalSha(value.resultingSha)) {
    diagnostics.push({
      code: "invalid_integration",
      path: "integration.resultingSha",
      message: "integration.resultingSha must be a git object id",
    });
  }
  if (!isOptionalText(value.integratedAt, 100)) {
    diagnostics.push({
      code: "invalid_integration",
      path: "integration.integratedAt",
      message: "integration.integratedAt is invalid",
    });
  }
  if (!isOptionalText(value.failure, 2000)) {
    diagnostics.push({ code: "invalid_integration", path: "integration.failure", message: "integration.failure is invalid" });
  }
  if (
    value.failureCode !== undefined &&
    !DELIVERY_MERGE_FAILURE_CODES.includes(value.failureCode as DeliveryMergeFailureCode)
  ) {
    diagnostics.push({
      code: "invalid_integration",
      path: "integration.failureCode",
      message: "integration.failureCode is invalid",
    });
  }
  if (value.conflictPaths !== undefined) {
    if (!Array.isArray(value.conflictPaths)) {
      diagnostics.push({
        code: "invalid_integration",
        path: "integration.conflictPaths",
        message: "integration.conflictPaths must be an array",
      });
    } else {
      if (value.conflictPaths.length > DELIVERY_MAX_CONFLICT_PATHS) {
        diagnostics.push({
          code: "invalid_integration",
          path: "integration.conflictPaths",
          message: `integration.conflictPaths accepts at most ${DELIVERY_MAX_CONFLICT_PATHS} entries`,
        });
      }
      value.conflictPaths.forEach((entry, index) => {
        if (!isDeliveryConflictPath(entry)) {
          diagnostics.push({
            code: "invalid_integration",
            path: `integration.conflictPaths[${index}]`,
            message: "integration.conflictPaths entries must be repo-relative paths",
          });
        }
      });
    }
  }
  if (value.recovery !== undefined) {
    const recovery = value.recovery;
    if (!isRecord(recovery) ||
        !["requested", "running", "resolved", "failed"].includes(String(recovery.state)) ||
        typeof recovery.attemptId !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/.test(recovery.attemptId) ||
        typeof recovery.requestedAt !== "string" || !isOptionalText(recovery.requestedAt, 100) ||
        !isOptionalText(recovery.policyRevision, 100) ||
        !isSha(recovery.sourceSha) || !isSha(recovery.targetSha) ||
        typeof recovery.targetBranch !== "string" || !isValidTargetBranch(recovery.targetBranch) ||
        typeof recovery.integrationBranch !== "string" || !isValidTargetBranch(recovery.integrationBranch) ||
        !Array.isArray(recovery.conflictPaths) || recovery.conflictPaths.length > DELIVERY_MAX_CONFLICT_PATHS ||
        !recovery.conflictPaths.every(isDeliveryConflictPath) ||
        !isOptionalText(recovery.integrationWorktree, 4096) || !isOptionalText(recovery.sessionKey, 512) ||
        !isOptionalText(recovery.promptId, 512) ||
        (recovery.dispatch !== undefined && (recovery.state !== "requested" ||
          !isRecord(recovery.dispatch) || typeof recovery.dispatch.token !== "string" ||
          !/^[a-zA-Z0-9_-]{1,80}$/.test(recovery.dispatch.token) ||
          typeof recovery.dispatch.sessionKey !== "string" ||
          !isOptionalText(recovery.dispatch.sessionKey, 512))) ||
        !isOptionalSha(recovery.resultSha) || !isOptionalText(recovery.error, 2000)) {
      diagnostics.push({ code: "invalid_integration", path: "integration.recovery", message: "integration.recovery is invalid" });
    }
  }
  if (value.provenance !== undefined) {
    if (!isRecord(value.provenance)) {
      diagnostics.push({
        code: "invalid_integration",
        path: "integration.provenance",
        message: "integration.provenance must be an object",
      });
    } else {
      const provenance = value.provenance;
      if (provenance.kind !== "operator_override") {
        diagnostics.push({
          code: "invalid_integration",
          path: "integration.provenance.kind",
          message: "integration.provenance.kind is invalid",
        });
      }
      if (!isText(provenance.reason, 2000)) {
        diagnostics.push({
          code: "invalid_integration",
          path: "integration.provenance.reason",
          message: "integration.provenance.reason is invalid",
        });
      }
      if (!isText(provenance.at, 100)) {
        diagnostics.push({
          code: "invalid_integration",
          path: "integration.provenance.at",
          message: "integration.provenance.at is invalid",
        });
      }
      if (!isText(provenance.worktreePath, 4000)) {
        diagnostics.push({
          code: "invalid_integration",
          path: "integration.provenance.worktreePath",
          message: "integration.provenance.worktreePath is invalid",
        });
      }
      if (typeof provenance.branch !== "string" || !isValidTargetBranch(provenance.branch)) {
        diagnostics.push({
          code: "invalid_integration",
          path: "integration.provenance.branch",
          message: "integration.provenance.branch is not a valid branch",
        });
      }
      if (!isSha(provenance.expectedSha)) {
        diagnostics.push({
          code: "invalid_integration",
          path: "integration.provenance.expectedSha",
          message: "integration.provenance.expectedSha must be a git object id",
        });
      }
    }
  }
  let pullRequest: DeliveryPullRequestEvidence | undefined;
  if (value.pullRequest !== undefined) {
    if (!isRecord(value.pullRequest)) {
      diagnostics.push({
        code: "invalid_integration",
        path: "integration.pullRequest",
        message: "integration.pullRequest must be an object",
      });
    } else {
      const pr = value.pullRequest;
      if (!isText(pr.url, 2000)) {
        diagnostics.push({
          code: "invalid_integration",
          path: "integration.pullRequest.url",
          message: "pullRequest.url is invalid",
        });
      }
      if (!["open", "merged", "closed"].includes(String(pr.state))) {
        diagnostics.push({
          code: "invalid_integration",
          path: "integration.pullRequest.state",
          message: "pullRequest.state is invalid",
        });
      }
      if (pr.number !== undefined && (!Number.isInteger(pr.number) || (pr.number as number) <= 0)) {
        diagnostics.push({
          code: "invalid_integration",
          path: "integration.pullRequest.number",
          message: "pullRequest.number must be a positive integer",
        });
      }
      if (!isOptionalSha(pr.mergeCommitSha)) {
        diagnostics.push({
          code: "invalid_integration",
          path: "integration.pullRequest.mergeCommitSha",
          message: "pullRequest.mergeCommitSha must be a git object id",
        });
      }
      if (!isOptionalText(pr.mergedAt, 100)) {
        diagnostics.push({
          code: "invalid_integration",
          path: "integration.pullRequest.mergedAt",
          message: "pullRequest.mergedAt is invalid",
        });
      }
      pullRequest = pr as unknown as DeliveryPullRequestEvidence;
    }
  }
  if (value.state === "integrated") {
    if ((value.mode === "direct_merge" || value.mode === "agent_assisted") && !isSha(value.resultingSha)) {
      diagnostics.push({
        code: "invalid_integration",
        path: "integration.resultingSha",
        message: "A direct merge needs the resulting target commit",
      });
    }
    if (value.mode === "agent_assisted" && (!isRecord(value.recovery) ||
        value.recovery.state !== "resolved" || !isSha(value.recovery.resultSha) ||
        value.recovery.resultSha !== value.resultingSha || typeof value.recovery.sessionKey !== "string" ||
        !value.recovery.sessionKey.trim())) {
      diagnostics.push({
        code: "invalid_integration", path: "integration.recovery",
        message: "Agent-assisted integration requires the resolved attempt, session and matching result",
      });
    }
    if (value.mode === "pull_request") {
      if (!pullRequest || pullRequest.state !== "merged") {
        diagnostics.push({
          code: "invalid_integration",
          path: "integration.pullRequest.state",
          message: "PR integration needs authoritative confirmed merge evidence",
        });
      } else if (!pullRequest.mergeCommitSha && !isSha(value.resultingSha)) {
        diagnostics.push({
          code: "invalid_integration",
          path: "integration.resultingSha",
          message: "PR integration needs the resulting merge commit",
        });
      }
    }
  }
  return { ...(value as unknown as DeliveryIntegrationEvidence), pullRequest };
}

function collectEvidence(raw: Readonly<Record<string, unknown>>): DeliveryEvidenceState {
  const diagnostics: DeliveryEvidenceDiagnostic[] = [];

  const rawVersion = raw.schemaVersion;
  if (rawVersion === undefined) {
    return {
      status: "invalid",
      diagnostics: [
        { code: "missing_version", path: "schemaVersion", message: "delivery evidence has no schemaVersion" },
      ],
      raw,
    };
  }
  if (typeof rawVersion !== "number" || !Number.isInteger(rawVersion) || rawVersion < 0) {
    return {
      status: "invalid",
      diagnostics: [
        { code: "invalid_version", path: "schemaVersion", message: "schemaVersion is not an integer" },
      ],
      raw,
    };
  }
  if (rawVersion !== DELIVERY_EVIDENCE_SCHEMA_VERSION) {
    return {
      status: "unsupported_version",
      schemaVersion: String(rawVersion),
      diagnostics: [
        {
          code: "invalid_version",
          path: "schemaVersion",
          message: `delivery evidence schema version ${rawVersion} is not supported`,
        },
      ],
      raw,
    };
  }

  const repository = raw.repository;
  if (!isRecord(repository) || !isText(repository.id, 1000) || !isOptionalAbsolutePath(repository.root)) {
    diagnostics.push({
      code: "invalid_repository",
      path: "repository",
      message: "repository needs a stable id and an optional absolute root",
    });
  }
  const target = raw.target;
  if (!isRecord(target) || typeof target.branch !== "string" || !isValidTargetBranch(target.branch)) {
    diagnostics.push({
      code: "invalid_target",
      path: "target",
      message: "target.branch is not a valid branch",
    });
  } else if (!isOptionalSha(target.expectedBaseSha)) {
    diagnostics.push({
      code: "invalid_target",
      path: "target.expectedBaseSha",
      message: "target.expectedBaseSha must be a git object id",
    });
  }

  if (raw.worktree !== undefined) {
    const worktree = raw.worktree;
    if (
      !isRecord(worktree) ||
      !isAbsolutePath(worktree.path) ||
      !isOptionalText(worktree.branch, 200) ||
      !isOptionalText(worktree.verifiedAt, 100)
    ) {
      diagnostics.push({
        code: "invalid_worktree",
        path: "worktree",
        message: "worktree needs an absolute path",
      });
    }
  }

  if (raw.primarySession !== undefined) {
    const primary = raw.primarySession;
    if (!isRecord(primary)) {
      diagnostics.push({
        code: "invalid_session",
        path: "primarySession",
        message: "primarySession must be an object",
      });
    } else {
      sessionDiagnostics(primary.session, "primarySession.session", diagnostics);
      if (!isText(primary.linkedAt, 100)) {
        diagnostics.push({
          code: "invalid_session",
          path: "primarySession.linkedAt",
          message: "primarySession.linkedAt is invalid",
        });
      }
      if (!isOptionalAbsolutePath(primary.verifiedWorktree)) {
        diagnostics.push({
          code: "invalid_session",
          path: "primarySession.verifiedWorktree",
          message: "primarySession.verifiedWorktree must be absolute",
        });
      }
      if (primary.verifiedWorktreeBranch !== undefined && !isText(primary.verifiedWorktreeBranch, 300)) {
        diagnostics.push({
          code: "invalid_session",
          path: "primarySession.verifiedWorktreeBranch",
          message: "primarySession.verifiedWorktreeBranch is invalid",
        });
      }
      if (primary.replaced !== undefined) {
        if (
          !isRecord(primary.replaced) ||
          !isText(primary.replaced.previousSessionKey, 300) ||
          !isText(primary.replaced.at, 100) ||
          !isText(primary.replaced.authorizedBy, 200) ||
          !isText(primary.replaced.reason, 1000)
        ) {
          diagnostics.push({
            code: "invalid_session",
            path: "primarySession.replaced",
            message: "A replacement needs provenance",
          });
        }
      }
    }
  }

  if (raw.publication !== undefined) {
    const publication = raw.publication;
    if (!isRecord(publication)) {
      diagnostics.push({
        code: "invalid_publication",
        path: "publication",
        message: "publication must be an object",
      });
    } else {
      sessionDiagnostics(publication.publishingSession, "publication.publishingSession", diagnostics);
      if (!isText(publication.requestId, 200) || !isText(publication.pullRequestUrl, 2000) ||
          !isText(publication.repositoryId, 1000) || !isSha(publication.sourceSha) ||
          !isText(publication.boundAt, 100)) {
        diagnostics.push({
          code: "invalid_publication",
          path: "publication",
          message: "publication binding facts are invalid",
        });
      }
      const workspace = publication.workspace;
      if (!isRecord(workspace) || !isAbsolutePath(workspace.path) ||
          !isOptionalText(workspace.branch, 200) || !isOptionalText(workspace.verifiedAt, 100)) {
        diagnostics.push({
          code: "invalid_publication",
          path: "publication.workspace",
          message: "publication workspace needs an absolute path",
        });
      }
      const primary = isRecord(raw.primarySession) && isRecord(raw.primarySession.session)
        ? raw.primarySession.session.sessionKey
        : undefined;
      if (!primary || primary !== (isRecord(publication.publishingSession) ? publication.publishingSession.sessionKey : undefined)) {
        diagnostics.push({
          code: "publication_primary_mismatch",
          path: "publication.publishingSession",
          message: "publication must be owned by the retained primary session",
        });
      }
      if (!raw.worktree) {
        diagnostics.push({
          code: "publication_without_implementation_worktree",
          path: "publication",
          message: "publication requires the original implementation worktree",
        });
      }
      if (isRecord(repository) && publication.repositoryId !== repository.id) {
        diagnostics.push({
          code: "publication_repository_mismatch",
          path: "publication.repositoryId",
          message: "publication repository does not match delivery repository",
        });
      }
    }
  }

  if (!Array.isArray(raw.roleSessions)) {
    diagnostics.push({
      code: "invalid_role_sessions",
      path: "roleSessions",
      message: "roleSessions must be an array",
    });
  } else {
    raw.roleSessions.forEach((entry, index) => {
      if (
        !isRecord(entry) ||
        !["reviewer", "helper", "integrator"].includes(String(entry.role)) ||
        !isText(entry.linkedAt, 100)
      ) {
        diagnostics.push({
          code: "invalid_role_sessions",
          path: `roleSessions[${index}]`,
          message: "role session is invalid",
        });
        return;
      }
      sessionDiagnostics(entry.session, `roleSessions[${index}].session`, diagnostics);
    });
  }

  if (raw.implementation !== undefined) {
    const implementation = raw.implementation;
    if (!isRecord(implementation)) {
      diagnostics.push({
        code: "invalid_implementation",
        path: "implementation",
        message: "implementation must be an object",
      });
    } else {
      if (!isRecord(implementation.run) || !isText(implementation.run.runId, 300)) {
        diagnostics.push({
          code: "invalid_implementation",
          path: "implementation.run",
          message: "implementation.run needs a runId",
        });
      } else if (
        !isOptionalText(implementation.run.sessionKey, 300) ||
        !isOptionalText(implementation.run.agentId, 200) ||
        !isOptionalText(implementation.run.startedAt, 100)
      ) {
        diagnostics.push({
          code: "invalid_implementation",
          path: "implementation.run",
          message: "implementation.run has invalid optional fields",
        });
      }
      if (!isSha(implementation.headSha)) {
        diagnostics.push({
          code: "invalid_implementation",
          path: "implementation.headSha",
          message: "implementation.headSha must be a git object id",
        });
      }
      if (!Array.isArray(implementation.checks)) {
        diagnostics.push({
          code: "invalid_implementation",
          path: "implementation.checks",
          message: "implementation.checks must be an array",
        });
      } else {
        implementation.checks.forEach((check, index) => {
          if (
            !isRecord(check) ||
            !isText(check.name, 300) ||
            !["passed", "failed", "skipped", "pending"].includes(String(check.status)) ||
            !isOptionalText(check.command, 2000) ||
            !isOptionalText(check.completedAt, 100)
          ) {
            diagnostics.push({
              code: "invalid_implementation",
              path: `implementation.checks[${index}]`,
              message: "check is invalid",
            });
          }
        });
      }
      if (
        !Array.isArray(implementation.limitations) ||
        !implementation.limitations.every((entry) => isText(entry, 2000))
      ) {
        diagnostics.push({
          code: "invalid_implementation",
          path: "implementation.limitations",
          message: "implementation.limitations must be text entries",
        });
      }
    }
  }

  const review = collectReviewDiagnostics(raw.review, diagnostics);
  const integration = collectIntegrationDiagnostics(raw.integration, diagnostics);
  if (
    raw.integrationMode !== undefined &&
    raw.integrationMode !== "direct_merge" &&
    raw.integrationMode !== "pull_request" &&
    raw.integrationMode !== "none"
  ) {
    diagnostics.push({
      code: "invalid_integration",
      path: "integrationMode",
      message: "integrationMode is invalid",
    });
  }
  if (
    raw.integrationOverride !== undefined &&
    raw.integrationOverride !== "merge" &&
    raw.integrationOverride !== "pull_request" &&
    raw.integrationOverride !== "none"
  ) {
    diagnostics.push({
      code: "invalid_integration",
      path: "integrationOverride",
      message: "integrationOverride is invalid",
    });
  }

  if (raw.nonCode !== undefined) {
    const nonCode = raw.nonCode;
    if (
      !isRecord(nonCode) ||
      !isText(nonCode.rationale, 4000) ||
      !isText(nonCode.verification, 4000) ||
      !isOptionalText(nonCode.verifiedAt, 100)
    ) {
      diagnostics.push({
        code: "invalid_non_code",
        path: "nonCode",
        message: "nonCode needs a rationale and a verification",
      });
    }
  }

  if (diagnostics.length > 0) return { status: "invalid", diagnostics, raw };

  return {
    status: "valid",
    evidence: {
      schemaVersion: DELIVERY_EVIDENCE_SCHEMA_VERSION,
      repository: repository as unknown as DeliveryEvidence["repository"],
      target: target as unknown as DeliveryEvidence["target"],
      ...(raw.worktree !== undefined ? { worktree: raw.worktree as DeliveryEvidence["worktree"] } : {}),
      ...(raw.primarySession !== undefined
        ? { primarySession: raw.primarySession as DeliveryEvidence["primarySession"] }
        : {}),
      ...(raw.publication !== undefined
        ? { publication: raw.publication as DeliveryEvidence["publication"] }
        : {}),
      ...(review ? { review } : {}),
      ...(raw.implementation !== undefined
        ? { implementation: raw.implementation as DeliveryEvidence["implementation"] }
        : {}),
      ...(integration ? { integration } : {}),
      ...(raw.nonCode !== undefined ? { nonCode: raw.nonCode as DeliveryEvidence["nonCode"] } : {}),
      ...(raw.integrationMode !== undefined
        ? { integrationMode: raw.integrationMode as DeliveryEvidence["integrationMode"] }
        : {}),
      ...(raw.integrationOverride !== undefined
        ? { integrationOverride: raw.integrationOverride as DeliveryEvidence["integrationOverride"] }
        : {}),
      roleSessions: raw.roleSessions as unknown as readonly DeliveryRoleSession[],
    },
    raw,
  };
}

/** Parses one metadata value: an object or a JSON string containing one. */
export function parseDeliveryEvidence(value: unknown): DeliveryEvidenceState {
  if (value === undefined || value === null) return { status: "absent" };
  let candidate: unknown = value;
  if (typeof value === "string") {
    if (!value.trim()) return { status: "absent" };
    try {
      candidate = JSON.parse(value) as unknown;
    } catch {
      return {
        status: "invalid",
        diagnostics: [{ code: "malformed_json", message: "delivery evidence is not valid JSON" }],
      };
    }
  }
  if (!isRecord(candidate)) {
    return {
      status: "invalid",
      diagnostics: [{ code: "invalid_evidence", message: "delivery evidence must be an object" }],
    };
  }
  return collectEvidence(candidate);
}

/** Reads `metadata.openclawDelivery` from an issue metadata object. */
export function readDeliveryEvidenceMetadata(metadata: unknown): DeliveryEvidenceState {
  if (!isRecord(metadata)) return { status: "absent" };
  return parseDeliveryEvidence(metadata[DELIVERY_EVIDENCE_METADATA_KEY]);
}

/**
 * Serializes validated evidence, preserving unknown top-level keys from the
 * observation it replaces. Nested unknown keys are not preserved; later write
 * paths must merge from the raw record if they add nested fields.
 */
export function serializeDeliveryEvidence(
  evidence: DeliveryEvidence,
  preserved?: Readonly<Record<string, unknown>>,
): string {
  const state = collectEvidence(evidence as unknown as Readonly<Record<string, unknown>>);
  if (state.status !== "valid") {
    throw new DeliveryEvidenceValidationError(
      state.status === "invalid" || state.status === "unsupported_version" ? state.diagnostics : [],
    );
  }
  const output: Record<string, unknown> = {};
  if (preserved) {
    for (const [key, value] of Object.entries(preserved)) {
      if (!KNOWN_EVIDENCE_KEYS.has(key)) output[key] = value;
    }
  }
  for (const key of KNOWN_EVIDENCE_KEYS) {
    const value = (evidence as unknown as Record<string, unknown>)[key];
    if (value !== undefined) output[key] = value;
  }
  output.schemaVersion = DELIVERY_EVIDENCE_SCHEMA_VERSION;
  return JSON.stringify(output);
}
