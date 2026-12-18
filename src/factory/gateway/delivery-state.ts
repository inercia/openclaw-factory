import { readDeliveryEvidenceMetadata } from "../delivery/delivery-evidence.ts";
import { buildDeliveryReadiness, type DeliveryReadiness } from "../delivery/delivery-record-state.ts";
import { parseDeliveryRecords, resolveDeliveryRecords } from "../../shared/delivery-records.ts";
import { progressMarkerSource } from "../../shared/progress-marker.ts";
import { deliveryActor } from "../../shared/delivery-actors.ts";
import {
  isBusyPolicyRead,
  readDeliveryIntegrationChoice,
  readDeliveryRequirementOverrides,
  resolveDeliveryRequirements,
  DELIVERY_REQUIREMENT_KEYS,
  readDeliveryPolicy,
  type DeliveryPolicyState,
} from "../delivery/delivery-policy.ts";
import type { FactoryIssueDto } from "../../shared/contracts.ts";
import { parseBoardMarker } from "../store/decode.ts";
import type { SnapshotView } from "../store/snapshots.ts";
import type { DeliverySourceOverride, DeliveryStateOptions } from "./contracts.ts";
import { ViewerFailure, isRecord } from "./rpc.ts";

export function createDeliveryState(options: DeliveryStateOptions) {
  const { repository } = options;
  /**
   * The store-wide policy, cached by workspace and policy revision. Reads share
   * one in-flight computation and only `refresh` (an explicit manual retry or a
   * setup write followed by a re-read) bypasses the cache with a fresh read.
   */
  const readPolicy = (
    workspaceId: string,
    options: { readonly refresh?: boolean } = {},
  ) => options.refresh
    ? readDeliveryPolicy({ read: repository.readFresh }, workspaceId)
    : repository.delivery(
        workspaceId,
        "__store__",
        "config.delivery-policy",
        () => readDeliveryPolicy(repository, workspaceId),
        (result) => result.ok
          ? result.state.status === "initialized" ? result.state.revision : result.state.status
          : "failed",
        {
          // A failed config read must not replace the last usable policy.
          usable: (result) => result.ok,
          failure: (result) => result.ok ? undefined : result.message,
        },
      );
  type CachedDeliveryRead = {
    readonly policy: DeliveryPolicyState;
    readonly row: Record<string, unknown>;
    readonly readiness: DeliveryReadiness;
  };

  /** Host-verified review capability; unknown or failing stays unavailable. */
  const readReviewAgentCapability = async (): Promise<boolean> => {
    if (!options.reviewAgentCapability) return false;
    try {
      return (await options.reviewAgentCapability()) === true;
    } catch {
      return false;
    }
  };

  const expectedOverrideBranch = (issueId: string): string => `openclaw/${issueId}`;

  /**
   * The operator's explicit recovery source. It is accepted only where the
   * primary session cannot prove a worktree, and it never replaces that path.
   */
  const readSourceOverride = (params: Record<string, unknown>): DeliverySourceOverride | undefined => {
    if (params.sourceOverride === undefined) return undefined;
    if (!isRecord(params.sourceOverride)) {
      throw new ViewerFailure("INVALID_REQUEST", "sourceOverride must be an object");
    }
    const override = params.sourceOverride;
    if (typeof override.worktreePath !== "string" || !override.worktreePath.startsWith("/")) {
      throw new ViewerFailure("INVALID_REQUEST", "sourceOverride.worktreePath must be an absolute path");
    }
    if (typeof override.branch !== "string" || !override.branch) {
      throw new ViewerFailure("INVALID_REQUEST", "sourceOverride.branch is required");
    }
    if (typeof override.expectedSha !== "string" || !/^[0-9a-f]{7,64}$/i.test(override.expectedSha)) {
      throw new ViewerFailure("INVALID_REQUEST", "sourceOverride.expectedSha must be a git object id");
    }
    if (override.reason !== undefined && (typeof override.reason !== "string" || override.reason.length > 2000)) {
      throw new ViewerFailure("INVALID_REQUEST", "sourceOverride.reason is invalid");
    }
    return {
      worktreePath: override.worktreePath,
      branch: override.branch,
      expectedSha: override.expectedSha,
      ...(typeof override.reason === "string" && override.reason.trim()
        ? { reason: override.reason.trim() }
        : {}),
    };
  };

  /**
   * One ticket's requirement facts. The single-ticket read builds them from the
   * raw row and the bulk read from the decoded snapshot row; both feed the same
   * resolver so precedence and diagnostics cannot drift apart.
   */
  type RequirementSource = {
    readonly issueId: string;
    /** Ticket version the cached entry describes. */
    readonly updatedAt: string;
    readonly parentId?: string;
    readonly overrides: RequirementOverrides;
    readonly overridesDiagnostic?: string;
    readonly choice?: IntegrationChoice;
    readonly choiceDiagnostic?: string;
  };

  /** The nearest board epic's requirement defaults and the version carrying them. */
  type BoardRequirementDefaults = {
    readonly id?: string;
    readonly overrides: RequirementOverrides;
    readonly diagnostic?: string;
    /** Board version; a changed default produces a different requirements key. */
    readonly revision: string;
  };

  /** One ticket's resolved requirements, with the two inputs that explain it. */
  const requirementSourceOfRow = (row: Record<string, unknown>): RequirementSource => {
    const ticket = readDeliveryRequirementOverrides(row.metadata);
    const choice = readDeliveryIntegrationChoice(row.metadata);
    return {
      issueId: typeof row.id === "string" ? row.id : "",
      updatedAt: typeof row.updated_at === "string" ? row.updated_at : "",
      ...(typeof row.parent === "string" && row.parent ? { parentId: row.parent } : {}),
      overrides: ticket.overrides,
      ...(ticket.diagnostic ? { overridesDiagnostic: ticket.diagnostic } : {}),
      ...(choice.value ? { choice: choice.value } : {}),
      ...(choice.diagnostic ? { choiceDiagnostic: choice.diagnostic } : {}),
    };
  };

  /**
   * The same facts from a decoded snapshot row. `requirementError` and
   * `integrationChoiceError` are the decode of the same defects, so the bulk
   * read diagnoses exactly what the raw row would.
   */
  const requirementSourceOfIssue = (issue: FactoryIssueDto): RequirementSource => ({
    issueId: issue.id,
    updatedAt: issue.updatedAt,
    ...(issue.parentId ? { parentId: issue.parentId } : {}),
    overrides: {
      ...(issue.requireVerification !== undefined
        ? { requireVerification: issue.requireVerification }
        : {}),
      ...(issue.requireIntegration !== undefined
        ? { requireIntegration: issue.requireIntegration }
        : {}),
    },
    ...(issue.requirementError ? { overridesDiagnostic: issue.requirementError } : {}),
    ...(issue.integrationChoice ? { choice: issue.integrationChoice } : {}),
    ...(issue.integrationChoiceError ? { choiceDiagnostic: issue.integrationChoiceError } : {}),
  });

  /**
   * Board defaults read from the store. Used when the snapshot cannot resolve a
   * ticket's ancestor chain; the walk stops at the nearest board epic and never
   * reads more than one row per ancestor.
   */
  const readBoardDefaultsFresh = async (
    workspaceId: string,
    parentId: string | undefined,
  ): Promise<BoardRequirementDefaults> => {
    let parent = parentId;
    const seen = new Set<string>();
    while (typeof parent === "string" && parent && !seen.has(parent)) {
      seen.add(parent);
      const result = await repository.readFresh(workspaceId, { command: "show", id: parent });
      const ancestor = result.ok && Array.isArray(result.value) ? result.value[0] : undefined;
      if (!isRecord(ancestor)) throw new ViewerFailure("UNAVAILABLE", "Could not read board delivery defaults");
      if (ancestor.issue_type === "epic" && parseBoardMarker(ancestor.metadata).marker) {
        const parsed = readDeliveryRequirementOverrides(ancestor.metadata);
        return {
          ...(typeof ancestor.id === "string" ? { id: ancestor.id } : {}),
          overrides: parsed.overrides,
          ...(parsed.diagnostic ? { diagnostic: parsed.diagnostic } : {}),
          revision: typeof ancestor.updated_at === "string" ? ancestor.updated_at : "",
        };
      }
      parent = typeof ancestor.parent === "string" ? ancestor.parent : undefined;
    }
    return { overrides: {}, revision: "" };
  };

  /** Ticket rows and board epics from one snapshot view, indexed for a bulk read. */
  const snapshotRequirementIndex = (view: SnapshotView) => {
    const rows = new Map<string, FactoryIssueDto>();
    const boards = new Map<string, SnapshotView["boards"][number]>();
    for (const board of view.boards) {
      boards.set(board.epicId, board);
      for (const column of board.columns) {
        for (const issue of column.issues) if (!rows.has(issue.id)) rows.set(issue.id, issue);
      }
    }
    for (const issue of view.unfiled) if (!rows.has(issue.id)) rows.set(issue.id, issue);
    return { rows, boards };
  };

  /**
   * Board defaults carried by the snapshot. `undefined` means the ancestor chain
   * leaves the snapshot, so the caller must read it from the store instead of
   * guessing a default.
   */
  const readBoardDefaultsFromView = (
    index: ReturnType<typeof snapshotRequirementIndex>,
    parentId: string | undefined,
  ): BoardRequirementDefaults | undefined => {
    let parent = parentId;
    const seen = new Set<string>();
    while (typeof parent === "string" && parent && !seen.has(parent)) {
      seen.add(parent);
      const board = index.boards.get(parent);
      if (board) {
        return {
          id: board.epicId,
          overrides: {
            ...(board.deliveryDefaults.requireVerification !== undefined
              ? { requireVerification: board.deliveryDefaults.requireVerification }
              : {}),
            ...(board.deliveryDefaults.requireIntegration !== undefined
              ? { requireIntegration: board.deliveryDefaults.requireIntegration }
              : {}),
          },
          ...(board.deliveryDefaults.diagnostic
            ? { diagnostic: board.deliveryDefaults.diagnostic }
            : {}),
          revision: board.updatedAt,
        };
      }
      const row = index.rows.get(parent);
      if (!row) return undefined;
      parent = row.parentId;
    }
    return { overrides: {}, revision: "" };
  };

  /**
   * The requirement inputs of one ticket: its own overrides, the board defaults
   * carried by the nearest board epic ancestor, and the one resolved object the
   * delivery reads and the editor both use. Resolving here keeps the editor from
   * re-implementing precedence.
   *
   * The result is cached by workspace, ticket version, board id/version and
   * policy revision, so a store change, a write, a board default change or a new
   * policy revision all miss instead of serving a stale resolution.
   */
  const requirementCache = new Map<string, { version: string; entry: RequirementEntry }>();
  const REQUIREMENT_CACHE_LIMIT = 512;
  const requirementCacheKey = (workspaceId: string, issueId: string) =>
    `${workspaceId}\u0000${issueId}`;

  /** Explicit LRU bound: a full cache drops its least recently used ticket. */
  const rememberRequirement = (key: string, version: string, entry: RequirementEntry) => {
    // Re-inserting moves the key to the recent end of the insertion order.
    requirementCache.delete(key);
    requirementCache.set(key, { version, entry });
    while (requirementCache.size > REQUIREMENT_CACHE_LIMIT) {
      const oldest = requirementCache.keys().next().value;
      if (oldest === undefined || oldest === key) break;
      requirementCache.delete(oldest);
    }
  };

  /** Drops resolved requirements after a write or for one workspace. */
  const clearRequirements = (workspaceId?: string) => {
    if (workspaceId === undefined) {
      requirementCache.clear();
      return;
    }
    const prefix = `${workspaceId}\u0000`;
    for (const key of [...requirementCache.keys()]) {
      if (key.startsWith(prefix)) requirementCache.delete(key);
    }
  };

  const resolveRequirementEntry = (
    policy: InitializedDeliveryPolicy,
    source: RequirementSource,
    board: BoardRequirementDefaults,
  ): RequirementEntry => {
    const diagnostic = source.overridesDiagnostic ?? source.choiceDiagnostic ?? board.diagnostic;
    return {
      issueId: source.issueId,
      policy: "initialized",
      overrides: { ...source.overrides },
      board: { ...(board.id ? { id: board.id } : {}), ...board.overrides },
      requirements: resolveDeliveryRequirements(policy, {
        overrides: source.overrides,
        defaults: board.overrides,
        ...(source.choice ? { choice: source.choice } : {}),
        ...(diagnostic ? { diagnostic } : {}),
      }),
    };
  };

  /**
   * Resolves one ticket's requirements. `view` (bulk reads) resolves the board
   * defaults from the snapshot; without it the ancestor chain is read from the
   * store. `refresh` bypasses the cache, for an explicit manual retry.
   */
  const readRequirements = async (
    workspaceId: string,
    source: RequirementSource,
    policy: DeliveryPolicyState,
    options: {
      readonly view?: SnapshotView;
      readonly index?: ReturnType<typeof snapshotRequirementIndex>;
      readonly refresh?: boolean;
    } = {},
  ): Promise<RequirementEntry> => {
    if (policy.status !== "initialized") {
      // Without a policy there is nothing to resolve, and the single-ticket read
      // has never reported board defaults in this state.
      return { issueId: source.issueId, policy: policy.status, overrides: { ...source.overrides }, board: {} };
    }
    const board = options.view
      ? readBoardDefaultsFromView(
          options.index ?? snapshotRequirementIndex(options.view),
          source.parentId,
        ) ?? await readBoardDefaultsFresh(workspaceId, source.parentId)
      : await readBoardDefaultsFresh(workspaceId, source.parentId);
    // Only a versioned ticket can be cached: an unversioned row would be served
    // indefinitely because nothing could tell its entry apart.
    const cacheable = !options.refresh && source.updatedAt !== "";
    const key = requirementCacheKey(workspaceId, source.issueId);
    const version = [
      source.updatedAt,
      policy.revision,
      board.id ?? "",
      board.revision,
    ].join("\u0000");
    if (cacheable) {
      const cached = requirementCache.get(key);
      if (cached && cached.version === version) {
        requirementCache.delete(key);
        requirementCache.set(key, cached);
        return cached.entry;
      }
    }
    const entry = resolveRequirementEntry(policy.policy, source, board);
    if (cacheable) rememberRequirement(key, version, entry);
    return entry;
  };

  /** The resolved requirements alone, for callers that already required a policy. */
  const requirementsFor = async (
    workspaceId: string,
    source: RequirementSource,
    policy: DeliveryPolicyState,
  ) => {
    const entry = await readRequirements(workspaceId, source, policy);
    if (!entry.requirements) {
      throw new ViewerFailure("UNAVAILABLE", "The delivery requirements could not be resolved");
    }
    return entry.requirements;
  };

  const readTaskVerification = async (workspaceId: string, issueId: string) => {
    const comments = await repository.readFresh(workspaceId, { command: "comments", id: issueId });
    if (!comments.ok || !Array.isArray(comments.value)) {
      throw new ViewerFailure("UNAVAILABLE", "The ticket comments could not be read");
    }
    const latest = comments.value.filter(isRecord)
      .filter((comment) => {
        if (typeof comment.text !== "string") return false;
        const source = progressMarkerSource(comment.text);
        return Boolean(source && /^PROGRESS:\s*CHECK:\s*task:/i.test(source));
      })
      .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at))).at(-1);
    const source = typeof latest?.text === "string" ? progressMarkerSource(latest.text) : undefined;
    return Boolean(source && /^PROGRESS:\s*CHECK:\s*task:\s*OK:\s*\S/i.test(source));
  };

  const readDeliveryReadiness = async (
    workspaceId: string,
    issueId: string,
    row: Record<string, unknown>,
    policy: DeliveryPolicyState,
    override?: DeliverySourceOverride,
    effective?: import("../delivery/delivery-policy.ts").DeliveryRequirements,
    readOptions: { readonly refresh?: boolean } = {},
  ): Promise<DeliveryReadiness> => {
    if (!options.resolvePrimarySession) {
      throw new ViewerFailure("DELIVERY_BLOCKED", "Verified Git delivery readiness is unavailable", "delivery_unreadable");
    }
    if (policy.status !== "initialized") {
      throw new ViewerFailure("DELIVERY_BLOCKED", "A valid delivery policy is required", "delivery_policy_unavailable");
    }
    const requirements = effective ??
      await requirementsFor(workspaceId, requirementSourceOfRow(row), policy);
    if (requirements.diagnostic || !requirements.integration) {
      throw new ViewerFailure(
        "DELIVERY_BLOCKED",
        requirements.diagnostic ?? "Integration is not required",
        requirements.diagnostic ? "invalid_delivery_requirements" : "integration_not_required",
      );
    }
    const metadata = isRecord(row.metadata) ? row.metadata : {};
    const repositoryRoot = metadata["factory.repo"];
    if (typeof repositoryRoot !== "string" || !repositoryRoot) {
      throw new ViewerFailure("DELIVERY_BLOCKED", "The ticket has no primary repository", "ticket_repository_missing");
    }
    // Custody is decided before delivery: a removed checkout is restored from
    // its snapshot, and an unprovable one is an explicit blocker instead of a
    // silent "no worktree".
    let custodyPrimary: import("../delivery/delivery-evidence.ts").DeliveryPrimarySession | undefined;
    if (options.reconcileCustody) {
      const custody = await options.reconcileCustody({ workspaceId, issueId, repositoryRoot, restore: true });
      if (custody.state === "unverified") {
        throw new ViewerFailure(
          "DELIVERY_BLOCKED",
          custody.message ?? "The primary worktree custody could not be verified",
          "source_unverified",
        );
      }
      custodyPrimary = custody.primary;
    }
    const linkedPrimary = await options.resolvePrimarySession({ workspaceId, issueId, repositoryRoot });
    const primary = custodyPrimary && linkedPrimary
      ? { ...linkedPrimary, ...custodyPrimary }
      : custodyPrimary ?? linkedPrimary;
    const reviewer = policy.status === "initialized" && requirements.review &&
      policy.policy.review.reviewer !== "human" && primary && "reviewer" in primary
      ? primary.reviewer as {
          readonly sessionKey: string;
          readonly agentId?: string;
          readonly actor?: string;
          readonly runId?: string;
          readonly hasActiveRun?: boolean;
          readonly status?: string;
          readonly runStateError?: string;
        } | undefined
      : undefined;
    // The verified primary session stays the normal, preferred source. An
    // override only fills in missing or unusable provenance.
    const sourcePath = primary?.verifiedWorktree ?? override?.worktreePath;
    if (!sourcePath) {
      throw new ViewerFailure("DELIVERY_BLOCKED", "The primary implementation session has no verified worktree", "source_unverified");
    }
    const sourceBranch = primary?.verifiedWorktree
      ? primary.verifiedWorktreeBranch
      : override?.branch;
    if (override && !primary?.verifiedWorktree && override.branch !== expectedOverrideBranch(issueId)) {
      throw new ViewerFailure(
        "DELIVERY_BLOCKED",
        `The selected source branch must be ${expectedOverrideBranch(issueId)}`,
        "source_override_mismatch",
      );
    }
    let inspection;
    try {
      inspection = await (options.deliveryEvidenceHost
        ? options.deliveryEvidenceHost.inspect({
            repositoryRoot,
            worktreePath: sourcePath,
            targetBranch: policy.policy.targetBranch,
            ...(sourceBranch ? { expectedSourceBranch: sourceBranch } : {}),
          })
        : repository.inspectDelivery({
            repositoryRoot,
            worktreePath: sourcePath,
            targetBranch: policy.policy.targetBranch,
            ...(sourceBranch ? { expectedSourceBranch: sourceBranch } : {}),
          }));
    } catch (error) {
      throw new ViewerFailure(
        "DELIVERY_BLOCKED",
        `The source worktree could not be verified: ${error instanceof Error ? error.message : String(error)}`,
        "source_unverified",
      );
    }
    if (override && !primary?.verifiedWorktree && inspection.sourceSha.toLowerCase() !== override.expectedSha.toLowerCase()) {
      throw new ViewerFailure(
        "DELIVERY_BLOCKED",
        "The selected source HEAD does not match the requested commit; re-read the worktree",
        "source_override_mismatch",
      );
    }
    const comments = readOptions.refresh
      ? await repository.readFresh(workspaceId, { command: "comments", id: issueId })
      : await repository.comments(workspaceId, issueId);
    if (!comments.ok && (comments.error.code === "queue_full" || comments.error.code === "queue_timeout")) {
      throw new ViewerFailure("BUSY", "The board is busy; retrying");
    }
    if (!comments.ok || !Array.isArray(comments.value)) {
      throw new ViewerFailure("DELIVERY_BLOCKED", "The ticket comments could not be read", "delivery_unreadable");
    }
    const parsed = parseDeliveryRecords(comments.value.filter(isRecord).flatMap((comment) =>
      typeof comment.id === "string" &&
      typeof comment.text === "string" &&
      typeof comment.created_at === "string"
        ? [{
            id: comment.id,
            text: comment.text,
            created_at: comment.created_at,
            ...(typeof comment.author === "string" && comment.author ? { author: comment.author } : {}),
          }]
        : [],
    ));
    const resolver = options.deliveryEvidenceHost?.resolveCommit
      ? (revision: string) => options.deliveryEvidenceHost!.resolveCommit!({ repositoryRoot, revision })
      : (revision: string) => repository.resolveDeliveryCommit({ repositoryRoot, revision });
    const resolved = await resolveDeliveryRecords(parsed.records, resolver);
    const evidenceState = readDeliveryEvidenceMetadata(row.metadata);
    let publicationCoverage: { readonly reviewedSha: string; readonly covered: boolean } | undefined;
    if (evidenceState.status === "valid" && evidenceState.evidence.publication &&
        evidenceState.evidence.implementation) {
      const reviewedSha = evidenceState.evidence.implementation.headSha;
      const covers = options.deliveryEvidenceHost?.publishedHeadCovers;
      let covered = false;
      if (covers && evidenceState.evidence.publication.sourceSha.toLowerCase() === inspection.sourceSha.toLowerCase()) {
        try {
          covered = await covers.call(options.deliveryEvidenceHost, {
            repositoryRoot,
            reviewedSha,
            publishedSha: inspection.sourceSha,
            requestId: evidenceState.evidence.publication.requestId,
          });
        } catch {
          covered = false;
        }
      }
      publicationCoverage = { reviewedSha, covered };
    }
    const registeredHumanReviews = options.humanReviewRegistry
      ? await options.humanReviewRegistry.list(workspaceId, issueId)
      : [];
    return buildDeliveryReadiness({
      headSha: inspection.sourceSha,
      worktreeClean: inspection.worktreeClean,
      ...(typeof inspection.commitsAhead === "number" ? { commitsAhead: inspection.commitsAhead } : {}),
      repositoryId: inspection.repositoryId,
      repositoryRoot: inspection.repositoryRoot,
      worktreePath: inspection.worktreePath,
      sourceBranch: inspection.sourceBranch,
      targetBranch: inspection.targetBranch,
      targetSha: inspection.targetSha,
      records: resolved.records,
      diagnostics: [...parsed.diagnostics, ...resolved.diagnostics],
      evidenceState,
      ...(publicationCoverage ? { publicationCoverage } : {}),
      registeredHumanReviews,
      requireReview: requirements.review,
      reviewIndependent: policy.status === "initialized" && policy.policy.review.independent,
      reviewSchemaVersion: policy.status === "initialized" ? policy.policy.schemaVersion : undefined,
      reviewReviewer: policy.status === "initialized" ? policy.policy.review.reviewer : undefined,
      reviewMaxRounds: policy.status === "initialized" ? policy.policy.review.maxRounds : undefined,
      ...(primary && "reviewerAmbiguous" in primary && primary.reviewerAmbiguous
        ? { reviewerSessionAmbiguous: true }
        : {}),
      ...(requirements.review && primary && reviewer ? {
        reviewIdentity: {
          primarySessionKey: primary.session.sessionKey,
          primaryActor: deliveryActor("primary", primary.session.agentId ?? primary.session.sessionKey.match(/^agent:([^:]+):/)?.[1] ?? "unknown", primary.session.sessionKey),
          ...(primary.session.agentId ? { primaryAgentId: primary.session.agentId } : {}),
          ...("runId" in primary && typeof primary.runId === "string" && primary.runId
            ? { primaryRunId: primary.runId }
            : {}),
          reviewerSessionKey: reviewer.sessionKey,
          reviewerActor: reviewer.actor ?? deliveryActor("reviewer", reviewer.agentId ?? reviewer.sessionKey.match(/^agent:([^:]+):/)?.[1] ?? "unknown", reviewer.sessionKey),
          ...(reviewer.agentId ? { reviewerAgentId: reviewer.agentId } : {}),
          ...(reviewer.runId ? { reviewerRunId: reviewer.runId } : {}),
          ...(reviewer.hasActiveRun !== undefined ? { reviewerHasActiveRun: reviewer.hasActiveRun } : {}),
          ...(reviewer.status ? { reviewerStatus: reviewer.status } : {}),
          ...(reviewer.runStateError ? { reviewerRunStateError: reviewer.runStateError } : {}),
        },
      } : {}),
      requirements,
    });
  };

  const loadDelivery = async (
    workspaceId: string,
    issueId: string,
    override?: DeliverySourceOverride,
    options: { readonly refresh?: boolean } = {},
  ): Promise<CachedDeliveryRead> => {
    // The repository owns both the single-flight policy computation and the
    // versioned config cache. Store publications and writes invalidate both; an
    // explicit refresh reads both past their caches.
    const policy = await readPolicy(workspaceId, { refresh: options.refresh });
    if (!policy.ok) {
      throw isBusyPolicyRead(policy)
        ? new ViewerFailure("BUSY", "The board is busy; retrying")
        : new ViewerFailure("UNAVAILABLE", "The delivery policy could not be read");
    }
    const { show } = options.refresh
      ? { show: await repository.readFresh(workspaceId, { command: "show", id: issueId }) }
      : await repository.body(workspaceId, issueId);
    if (!show.ok && (show.error.code === "queue_full" || show.error.code === "queue_timeout")) {
      throw new ViewerFailure("BUSY", "The board is busy; retrying");
    }
    if (!show.ok) throw new ViewerFailure("UNAVAILABLE", "The issue could not be read");
    const row = Array.isArray(show.value) ? show.value[0] : undefined;
    if (!isRecord(row)) throw new ViewerFailure("NOT_FOUND", "Issue not found");
    const requirements = policy.state.status === "initialized"
      ? await requirementsFor(workspaceId, requirementSourceOfRow(row), policy.state)
      : undefined;
    if (!override && requirements && (requirements.diagnostic || !requirements.integration)) {
      const evidence = readDeliveryEvidenceMetadata(row.metadata);
      const nonCode = evidence.status === "valid" ? evidence.evidence.nonCode : undefined;
      const verified = !requirements.diagnostic && requirements.verification &&
        (Boolean(nonCode?.verification) || await readTaskVerification(workspaceId, issueId));
      throw new NonGitDelivery(
        requirements,
        verified,
        typeof row.status === "string" ? row.status : "",
        typeof row.assignee === "string" && row.assignee ? row.assignee : undefined,
      );
    }
    return {
      policy: policy.state,
      row,
      readiness: await readDeliveryReadiness(
        workspaceId, issueId, row, policy.state, override, requirements, options,
      ),
    };
  };

  const readCachedDelivery = (
    workspaceId: string,
    issueId: string,
    override?: DeliverySourceOverride,
    options: { readonly refresh?: boolean } = {},
  ): Promise<CachedDeliveryRead> => {
    // A cached DELIVERY_BLOCKED result must never mask an explicit recovery:
    // an override read is keyed by its own source identity, so it bypasses the
    // shared delivery cache entirely.
    if (override) return loadDelivery(workspaceId, issueId, override, options);
    // An explicit manual retry reads the facts as they are now.
    if (options.refresh) return loadDelivery(workspaceId, issueId, undefined, options);
    return repository.delivery(
      workspaceId,
      issueId,
      "delivery.status",
      () => loadDelivery(workspaceId, issueId),
      ({ readiness }) => `${readiness.headSha}\u0000${readiness.targetSha}`,
    );
  };

  return {
    readPolicy,
    readReviewAgentCapability,
    expectedOverrideBranch,
    readSourceOverride,
    requirementSourceOfRow,
    requirementSourceOfIssue,
    snapshotRequirementIndex,
    readRequirements,
    clearRequirements,
    requirementsFor,
    readTaskVerification,
    readDeliveryReadiness,
    readCachedDelivery,
  };
}

export type DeliveryState = ReturnType<typeof createDeliveryState>;

export class NonGitDelivery extends ViewerFailure {
  constructor(
    readonly requirements: import("../delivery/delivery-policy.ts").DeliveryRequirements,
    readonly verified: boolean,
    readonly ticketStatus: string,
    readonly assignee?: string,
  ) {
    super("DELIVERY_BLOCKED", requirements.diagnostic ?? "Integration is not required");
  }
}

export function parseRequirementPatch(input: Record<string, unknown>, allowReset: boolean) {
  const result: Partial<Record<(typeof DELIVERY_REQUIREMENT_KEYS)[number], boolean | null>> = {};
  for (const key of DELIVERY_REQUIREMENT_KEYS) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof value === "boolean" || (allowReset && value === null)) result[key] = value;
    else throw new ViewerFailure("INVALID_REQUEST", `${key} must be a boolean${allowReset ? " or null" : ""}`);
  }
  return result;
}

export function publicDeliveryPolicyState(state: import("../delivery/delivery-policy.ts").DeliveryPolicyState) {
  if (state.status === "initialized") {
    return {
      status: state.status,
      revision: state.revision,
      policy: state.policy,
    } as const;
  }
  return {
    status: state.status,
    ...(state.status === "unsupported_version" ? { schemaVersion: state.schemaVersion } : {}),
    ...((state.status === "invalid" || state.status === "unsupported_version")
      ? { diagnostics: state.diagnostics.map((entry) => entry.message) }
      : {}),
  } as const;
}

type InitializedDeliveryPolicy = Extract<DeliveryPolicyState, { status: "initialized" }>["policy"];
type RequirementOverrides = ReturnType<typeof readDeliveryRequirementOverrides>["overrides"];
type IntegrationChoice = ReturnType<typeof readDeliveryIntegrationChoice>["value"];

export type RequirementEntry = {
  readonly issueId: string;
  readonly policy: DeliveryPolicyState["status"];
  readonly overrides: RequirementOverrides;
  readonly board: { readonly id?: string } & RequirementOverrides;
  readonly requirements?: ReturnType<typeof resolveDeliveryRequirements>;
};
