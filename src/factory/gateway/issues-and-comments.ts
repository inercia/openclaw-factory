import { repairAssignee } from "../store/assignee-repair.ts";
import { CascadeError, buildCascadePlan, cascadeAssign, type CascadeLimits } from "../store/cascade.ts";
import { findOpenAncestor, openAncestorMessage } from "./delete-guard.ts";
import { readDeliveryEvidenceMetadata, serializeDeliveryEvidence } from "../delivery/delivery-evidence.ts";
import {
  readDeliveryIntegrationChoice,
  readDeliveryRequirementOverrides,
  DELIVERY_REQUIREMENT_KEYS,
} from "../delivery/delivery-policy.ts";
import { isDeliveryGovernedStatus } from "../delivery/delivery-transitions.ts";
import type { FactoryIssueDetailDto } from "../../shared/contracts.ts";
import {
  decodeChildrenPayload,
  decodeCommentsPayload,
  decodeShowPayload,
  parseWorkdir,
  parseWorktreeBaseRef,
  parseWorktreeName,
} from "../store/decode.ts";
import {
  METHODS,
  ISSUE_ID,
  ViewerFailure,
  assertAllowed,
  assertKeys,
  readIssueId,
  readWorkspaceId,
  isRecord,
  mapWriteFailure,
} from "./rpc.ts";
import type { ReadContext, WriteContext } from "./context.ts";
import { parseRequirementPatch } from "./delivery-state.ts";
import { deliveryRecoveryRoot } from "./delivery-recovery-workflows.ts";
import type { DeliveryTransitionGuard } from "./delivery-transition-guard.ts";
import { publicRow } from "./snapshot-and-boards.ts";
import { classifyTicketExecution } from "../../shared/ticket-execution-mode.ts";
import { assertNoCheckoutReclassification, WriteCommandError } from "../store/write-commands.ts";

const MAX_LINK_CANDIDATES = 32;
const MAX_LINK_MATCHES = 128;
const MAX_LINK_WORKSPACES = 64;
const LINK_RESOLUTION_CONCURRENCY = 4;

export function registerIssueReads(context: ReadContext, readTicket: TicketRead): void {
  const { options, register, schemaVersion, authorizer, requireWorkspace } = context;
  const { repository } = options;

  register(METHODS.issue, async (params, caller) => {
    assertKeys(params, ["workspaceId", "issueId"]);
    const workspaceId = await requireWorkspace(params, caller);
    const issueId = readIssueId(params, "issueId");
    await assertAllowed(authorizer, caller, workspaceId);

    // The body is one show read. Comments and the breakdown are separate,
    // on-demand reads, so opening a leaf ticket does not pay for them (ob-nbd.3).
    const { show: result } = await readTicket(
      workspaceId,
      issueId,
      "body",
      () => repository.body(workspaceId, issueId),
    );
    if (!result.ok) {
      throw new ViewerFailure(
        result.error.code === "not_found" ? "NOT_FOUND" : "UNAVAILABLE",
        result.error.code === "not_found" ? "Issue not found" : "The issue could not be read",
      );
    }
    const decoded = decodeShowPayload(result.value);
    const issue = decoded.issues[0];
    if (!issue) {
      throw new ViewerFailure("NOT_FOUND", "Issue not found");
    }
    await assertAllowed(authorizer, caller, workspaceId);
    return {
      schemaVersion,
      workspaceId,
      issue: publicIssue(
        issue,
        Array.isArray(result.value) && isRecord(result.value[0]) ? result.value[0].metadata : undefined,
      ),
    };
  });

  register(METHODS.resolveIssueLinks, async (params, caller) => {
    assertKeys(params, ["candidates", "preferredWorkspaceId"]);
    if (!Array.isArray(params.candidates) || params.candidates.length > MAX_LINK_CANDIDATES) {
      throw new ViewerFailure(
        "INVALID_REQUEST",
        `candidates must contain at most ${MAX_LINK_CANDIDATES} issue IDs`,
      );
    }
    const candidates = [...new Set(params.candidates.map((value) => {
      if (typeof value !== "string" || !ISSUE_ID.test(value)) {
        throw new ViewerFailure("INVALID_REQUEST", "Every candidate must be a valid issue ID");
      }
      return value;
    }))];
    if (params.preferredWorkspaceId !== undefined) {
      readWorkspaceId({ workspaceId: params.preferredWorkspaceId }, "workspaceId");
    }

    const allowed = [...new Set(await authorizer.allowedWorkspaces(caller))]
      .filter((workspaceId) => options.registry.ids().includes(workspaceId));
    if (allowed.length > MAX_LINK_WORKSPACES) {
      throw new ViewerFailure("BUSY", "Too many authorized workspaces to resolve links safely");
    }
    const preferred = typeof params.preferredWorkspaceId === "string" && allowed.includes(params.preferredWorkspaceId)
      ? params.preferredWorkspaceId
      : undefined;
    const workspaceIds = allowed.sort((left, right) =>
      left === preferred ? -1 : right === preferred ? 1 : left.localeCompare(right),
    );
    const snapshots = await boundedAll(workspaceIds, LINK_RESOLUTION_CONCURRENCY, async (workspaceId) => {
      try {
        const snapshot = await options.snapshots.read(workspaceId, "link-resolution");
        const rows = snapshot.health === "ok" && snapshot.source === "live"
          ? new Map<string, { id: string; title: string }>(
              snapshot.boards.flatMap((board) => board.issues)
                .concat(snapshot.unfiled)
                .map((issue) => [issue.id, issue]),
            )
          : new Map<string, { id: string; title: string }>();
        return { workspaceId, rows };
      } catch {
        return { workspaceId, rows: new Map<string, { id: string; title: string }>() };
      }
    });
    const known = new Map(snapshots.map((entry) => [entry.workspaceId, entry.rows]));
    const results = await boundedAll(candidates, LINK_RESOLUTION_CONCURRENCY, async (issueId) => {
      const matches: { workspaceId: string; title?: string }[] = [];
      for (const workspaceId of workspaceIds) {
        if (matches.length >= MAX_LINK_MATCHES) break;
        const snapshotIssue = known.get(workspaceId)?.get(issueId);
        if (snapshotIssue) {
          matches.push({ workspaceId, title: snapshotIssue.title.slice(0, 256) });
          continue;
        }
        try {
          const { show: result } = await readTicket(
            workspaceId,
            issueId,
            "link-resolution",
            () => repository.body(workspaceId, issueId),
          );
          if (!result.ok) continue;
          const issue = decodeShowPayload(result.value).issues[0];
          if (issue?.id === issueId) {
            matches.push({ workspaceId, title: issue.title.slice(0, 256) });
          }
        } catch {
          // A failed existence check is not evidence. The candidate remains plain text.
        }
      }
      return {
        candidate: issueId,
        status: matches.length === 0 ? "not_found" : matches.length === 1 ? "unique" : "ambiguous",
        ...(matches.length ? { matches } : {}),
      };
    });
    for (const workspaceId of workspaceIds) await assertAllowed(authorizer, caller, workspaceId);
    return { schemaVersion, results };
  });

  register(METHODS.comments, async (params, caller) => {
    assertKeys(params, ["workspaceId", "issueId"]);
    const workspaceId = await requireWorkspace(params, caller);
    const issueId = readIssueId(params, "issueId");
    await assertAllowed(authorizer, caller, workspaceId);
    const result = await readTicket(
      workspaceId,
      issueId,
      "comments",
      () => repository.comments(workspaceId, issueId),
    );
    await assertAllowed(authorizer, caller, workspaceId);
    if (!result.ok) {
      // A failed comment read degrades one section; it never hides the ticket.
      return {
        schemaVersion,
        workspaceId,
        comments: [],
        commentsError: { code: result.error.code, message: "The ticket comments could not be read" },
      };
    }
    return { schemaVersion, workspaceId, comments: decodeCommentsPayload(result.value) };
  });

  register(METHODS.children, async (params, caller) => {
    assertKeys(params, ["workspaceId", "issueId"]);
    const workspaceId = await requireWorkspace(params, caller);
    const issueId = readIssueId(params, "issueId");
    await assertAllowed(authorizer, caller, workspaceId);
    const result = await readTicket(
      workspaceId,
      issueId,
      "children",
      () => repository.children(workspaceId, issueId),
    );
    await assertAllowed(authorizer, caller, workspaceId);
    // A failed breakdown is not an empty epic. `bd children` answers a list, so
    // a failed read and a payload of another shape both mean the drawer cannot
    // know; it is told instead of being handed the same nothing a leaf produces
    // (ob-3i5.41).
    const listed = result.ok && Array.isArray(result.value);
    const children = listed ? decodeChildrenPayload((result as { value: unknown }).value) : [];
    const childrenError = result.ok
      ? listed
        ? undefined
        : { code: "invalid_output", message: "The epic's children could not be read" }
      : { code: result.error.code, message: "The epic's children could not be read" };
    return {
      schemaVersion,
      workspaceId,
      children,
      ...(childrenError ? { childrenError } : {}),
    };
  });

  // The confirmation an epic assignment shows before it cascades. Read-only:
  // it never changes the store, and the guarded write re-plans before writing.
  register(METHODS.assignCascadePlan, async (params, caller) => {
    assertKeys(params, [
      "workspaceId",
      "issueId",
      "assignee",
      "reassignExisting",
      "maxDepth",
      "maxDescendants",
    ]);
    const workspaceId = await requireWorkspace(params, caller);
    const issueId = readIssueId(params, "issueId");
    if (typeof params.assignee !== "string" || !params.assignee) {
      throw new ViewerFailure("INVALID_REQUEST", "assignee must be a non-empty agent id");
    }
    if (params.reassignExisting !== undefined && typeof params.reassignExisting !== "boolean") {
      throw new ViewerFailure("INVALID_REQUEST", "reassignExisting must be a boolean");
    }
    const limits = readCascadeLimits(params);
    await assertAllowed(authorizer, caller, workspaceId);
    try {
      const plan = await buildCascadePlan(
        { read: (id, request) => repository.read(id, request) },
        workspaceId,
        issueId,
        params.assignee,
        {
          ...(params.reassignExisting === true ? { reassignExisting: true } : {}),
          ...(limits ? { limits } : {}),
        },
      );
      await assertAllowed(authorizer, caller, workspaceId);
      return { schemaVersion, workspaceId, plan };
    } catch (error) {
      mapCascadeFailure(error);
    }
  });
}

export function registerIssueStatusAndAssignmentWrites(
  context: WriteContext,
  guardDeliveryTransition: DeliveryTransitionGuard,
): void {
  const {
    options,
    registerWrite,
    schemaVersion,
    authorizer,
    requireWritableWorkspace,
    settings,
    writer,
  } = context;
  const { repository } = options;

  registerWrite(METHODS.writeStatus, async (params, caller) => {
    assertKeys(params, [
      "workspaceId",
      "issueId",
      "status",
      "expectedStatus",
      "reason",
      "expectedEvidenceRevision",
      "expectedPolicyRevision",
    ]);
    const workspaceId = await requireWritableWorkspace(params, caller);
    // Handoffs always use delivery admission. Explicit closure remains an
    // operator-owned store write for repository-backed code, while the guard
    // admits repository-less non-code closure only after task/completion proof.
    if (
      typeof params.status === "string" &&
      isDeliveryGovernedStatus(params.status)
    ) {
      await guardDeliveryTransition(workspaceId, readIssueId(params, "issueId"), params);
    }
    const issueId = readIssueId(params, "issueId");
    const statusRequest = {
      kind: "status" as const,
      id: issueId,
      status: params.status as never,
      expectedStatus: params.expectedStatus as never,
      ...(typeof params.reason === "string" ? { reason: params.reason } : {}),
    };
    const result = await writer.write(workspaceId, statusRequest);
    if (result.ok && params.expectedStatus === "ready_to_integrate" && params.status !== "ready_to_integrate") {
      const show = await repository.readFresh(workspaceId, { command: "show", id: issueId });
      const row = show.ok && Array.isArray(show.value) ? show.value[0] : undefined;
      if (isRecord(row) && row.status === params.status && typeof row.assignee === "string") {
        const state = readDeliveryEvidenceMetadata(row.metadata);
        const integration = state.status === "valid" ? state.evidence.integration : undefined;
        const recovery = integration?.recovery;
        if (state.status === "valid" && integration && recovery && integration.mode !== "agent_assisted" && state.evidence.repository.root) {
          try {
            await repository.cleanupDeliveryRecovery({
              repository: state.evidence.repository.root, worktreesRoot: deliveryRecoveryRoot(options, workspaceId),
              ticketId: issueId, recovery,
            });
            const reset = await writer.write(workspaceId, {
              kind: "delivery", id: issueId,
              expectedStatus: statusRequest.status, expectedAssignee: row.assignee,
              evidence: serializeDeliveryEvidence({
                ...state.evidence, integration: { ...integration, recovery: undefined },
              }, state.raw),
            });
            if (!reset.ok) return { schemaVersion, workspaceId, cleanupPending: true };
          } catch {
            // The status write already succeeded. Preserve the reference for explicit reset.
            return { schemaVersion, workspaceId, cleanupPending: true };
          }
        }
      }
    }
    await assertAllowed(authorizer, caller, workspaceId);
    if (!result.ok) mapWriteFailure(result.error);
    return { schemaVersion, workspaceId, result: result.ok ? (result.value ?? null) : null };
  });

  if (settings.repairAssignees && options.repair) {
    registerWrite("factory.write.issue.repairAssignee", async (params, caller) => {
      assertKeys(params, ["workspaceId", "issueId", "expectedAssignee", "confirmation"]);
      const workspaceId = await requireWritableWorkspace(params, caller);
      const issueId = readIssueId(params, "issueId");
      if (typeof params.expectedAssignee !== "string" || params.expectedAssignee.length > 128 ||
          params.confirmation !== issueId) {
        throw new ViewerFailure("INVALID_REQUEST", "Repair requires the observed assignee and issue-id confirmation");
      }
      await assertAllowed(authorizer, caller, workspaceId);
      const result = await repairAssignee(
        { reader: repository, writer, ...options.repair! },
        workspaceId,
        issueId,
        params.expectedAssignee,
      );
      return { schemaVersion, workspaceId, result };
    });
  }

  registerWrite(METHODS.writeAssign, async (params, caller) => {
    assertKeys(params, ["workspaceId", "issueId", "assignee", "expectedAssignee"]);
    const workspaceId = await requireWritableWorkspace(params, caller);
    if (typeof params.assignee !== "string") {
      throw new ViewerFailure("INVALID_REQUEST", "assignee must be a string");
    }
    const result = await writer.write(workspaceId, {
      kind: "assign",
      id: readIssueId(params, "issueId"),
      assignee: params.assignee,
      ...(typeof params.expectedAssignee === "string"
        ? { expectedAssignee: params.expectedAssignee }
        : {}),
    });
    await assertAllowed(authorizer, caller, workspaceId);
    if (!result.ok) mapWriteFailure(result.error);
    return { schemaVersion, workspaceId, result: result.ok ? (result.value ?? null) : null };
  });

  /**
   * One epic assignment plus one guarded write per descendant. The epic keeps
   * the caller's expected assignee; every descendant keeps the assignee this
   * request observed, so a concurrent change loses and is reported.
   */
  registerWrite(METHODS.writeAssignCascade, async (params, caller) => {
    assertKeys(params, [
      "workspaceId",
      "issueId",
      "assignee",
      "expectedAssignee",
      "reassignExisting",
      "maxDepth",
      "maxDescendants",
    ]);
    const workspaceId = await requireWritableWorkspace(params, caller);
    const issueId = readIssueId(params, "issueId");
    if (typeof params.assignee !== "string" || !params.assignee) {
      throw new ViewerFailure("INVALID_REQUEST", "assignee must be a non-empty agent id");
    }
    if (typeof params.expectedAssignee !== "string") {
      throw new ViewerFailure(
        "INVALID_REQUEST",
        "expectedAssignee must be the assignee the caller observed (empty when unassigned)",
      );
    }
    if (params.reassignExisting !== undefined && typeof params.reassignExisting !== "boolean") {
      throw new ViewerFailure("INVALID_REQUEST", "reassignExisting must be a boolean");
    }
    const limits = readCascadeLimits(params);
    await assertAllowed(authorizer, caller, workspaceId);
    try {
      const { outcome } = await cascadeAssign(
        { read: (id, request) => repository.read(id, request), write: writer.write },
        workspaceId,
        {
          rootId: issueId,
          assignee: params.assignee,
          expectedAssignee: params.expectedAssignee,
          ...(params.reassignExisting === true ? { reassignExisting: true } : {}),
          ...(limits ? { limits } : {}),
        },
      );
      await assertAllowed(authorizer, caller, workspaceId);
      return { schemaVersion, workspaceId, result: outcome };
    } catch (error) {
      mapCascadeFailure(error);
    }
  });

  registerWrite(METHODS.writeComment, async (params, caller) => {
    assertKeys(params, ["workspaceId", "issueId", "text"]);
    const workspaceId = await requireWritableWorkspace(params, caller);
    if (typeof params.text !== "string") {
      throw new ViewerFailure("INVALID_REQUEST", "text must be a string");
    }
    const result = await writer.write(workspaceId, {
      kind: "comment",
      id: readIssueId(params, "issueId"),
      text: params.text,
    });
    await assertAllowed(authorizer, caller, workspaceId);
    if (!result.ok) mapWriteFailure(result.error);
    return { schemaVersion, workspaceId, added: true };
  });
}

export function registerIssueCrudWrites(context: WriteContext): void {
  const {
    options,
    registerWrite,
    schemaVersion,
    authorizer,
    requireWritableWorkspace,
    settings,
    writer,
  } = context;
  const { repository } = options;

  registerWrite(METHODS.writeCreate, async (params, caller) => {
    assertKeys(params, [
      "workspaceId",
      "title",
      "status",
      "priority",
      "type",
      "labels",
      "assignee",
      "description",
      "repository",
      "worktreeMode",
      "integrationChoice",
      "boardId",
      ...DELIVERY_REQUIREMENT_KEYS,
      "externalRef",
    ]);
    const workspaceId = await requireWritableWorkspace(params, caller);
    if (typeof params.title !== "string") {
      throw new ViewerFailure("INVALID_REQUEST", "title must be a string");
    }
    if (params.labels !== undefined) {
      if (!Array.isArray(params.labels) || params.labels.some((entry) => typeof entry !== "string")) {
        throw new ViewerFailure("INVALID_REQUEST", "labels must be an array of strings");
      }
    }
    if (params.repository !== undefined) {
      if (typeof params.repository !== "string" || !params.repository.trim()) {
        throw new ViewerFailure("INVALID_REQUEST", "repository must be a nonempty string");
      }
      try {
        await (options.validateRepositoryPath ?? ((path) => repository.validateRepositoryPath(path)))(params.repository);
      } catch (error) {
        throw new ViewerFailure("INVALID_REPOSITORY", error instanceof Error ? error.message : "Invalid repository");
      }
    }
    const requirements = parseRequirementPatch(params, false);
    if (requirements.requireIntegration === true && params.integrationChoice === "none") {
      throw new ViewerFailure("INVALID_REQUEST", "Integration cannot be required with method none");
    }
    let parentId: string | undefined;
    if (params.boardId !== undefined) {
      if (typeof params.boardId !== "string" || !params.boardId.trim()) {
        throw new ViewerFailure("INVALID_REQUEST", "boardId must be a nonempty string");
      }
      const board = (await options.snapshots.refresh(workspaceId)).boards.find(
        (candidate) => candidate.key === params.boardId,
      );
      if (!board) {
        throw new ViewerFailure(
          "INVALID_REQUEST",
          `Board ${params.boardId} is not available in store ${workspaceId}`,
        );
      }
      parentId = board.epicId;
    }
    const result = await writer.write(workspaceId, {
      ...(typeof requirements.requireIntegration === "boolean" ? { requireIntegration: requirements.requireIntegration } : {}),
      ...(typeof requirements.requireVerification === "boolean" ? { requireVerification: requirements.requireVerification } : {}),
      kind: "create",
      title: params.title,
      status: params.status as never,
      ...(typeof params.priority === "number" ? { priority: params.priority } : {}),
      ...(typeof params.type === "string" ? { type: params.type } : {}),
      ...(Array.isArray(params.labels) ? { labels: params.labels as string[] } : {}),
      ...(typeof params.assignee === "string" ? { assignee: params.assignee } : {}),
      ...(typeof params.description === "string" ? { description: params.description } : {}),
      ...(typeof params.repository === "string" ? { repository: params.repository } : {}),
      ...(params.worktreeMode === "managed" || params.worktreeMode === "none"
        ? { worktreeMode: params.worktreeMode }
        : {}),
      ...(params.integrationChoice === "merge" || params.integrationChoice === "pull_request" ||
          params.integrationChoice === "none"
        ? { integrationChoice: params.integrationChoice }
        : {}),
      ...(parentId ? { parentId } : {}),
      ...(typeof params.externalRef === "string" ? { externalRef: params.externalRef } : {}),
    });
    await assertAllowed(authorizer, caller, workspaceId);
    if (!result.ok) mapWriteFailure(result.error);
    return { schemaVersion, workspaceId, result: result.ok ? (result.value ?? null) : null };
  });

  registerWrite(METHODS.writeUpdate, async (params, caller) => {
    assertKeys(params, ["workspaceId", "issueId", "expectedStatus", "expectedUpdatedAt", "patch"]);
    const workspaceId = await requireWritableWorkspace(params, caller);
    const patchRaw = params.patch;
    if (!isRecord(patchRaw)) {
      throw new ViewerFailure("INVALID_REQUEST", "patch must be an object");
    }
    // The command validates values; the gateway rejects unknown fields so a
    // caller cannot smuggle a flag through an unrecognized key.
    const allowed = new Set([
      "title",
      "description",
      "acceptance",
      "design",
      "notes",
      "priority",
      "type",
      "addLabels",
      "removeLabels",
      "worktree",
      "worktreeBranch",
      "repository",
      "worktreeMode",
      "integrationChoice",
      ...DELIVERY_REQUIREMENT_KEYS,
      "workdir",
      "worktreeBaseRef",
      "worktreeName",
      "manualOnly",
      "deliveryOrder",
      "parent",
    ]);
    for (const key of Object.keys(patchRaw)) {
      if (!allowed.has(key)) {
        throw new ViewerFailure("INVALID_REQUEST", `patch.${key} is not editable`);
      }
    }
    if (patchRaw.repository !== undefined && patchRaw.repository !== "") {
      if (typeof patchRaw.repository !== "string") {
        throw new ViewerFailure("INVALID_REQUEST", "patch.repository must be a string");
      }
      try {
        await (options.validateRepositoryPath ?? ((path) => repository.validateRepositoryPath(path)))(patchRaw.repository);
      } catch (error) {
        throw new ViewerFailure("INVALID_REPOSITORY", error instanceof Error ? error.message : "Invalid repository");
      }
    }
    if (patchRaw.workdir !== undefined && patchRaw.workdir !== "") {
      const parsed = parseWorkdir(patchRaw.workdir);
      if (!parsed.path) {
        throw new ViewerFailure("INVALID_REQUEST", parsed.problem ?? "Invalid working directory");
      }
    }
    if (patchRaw.worktreeBaseRef !== undefined && patchRaw.worktreeBaseRef !== "") {
      const parsed = parseWorktreeBaseRef(patchRaw.worktreeBaseRef);
      if (!parsed.baseRef) {
        throw new ViewerFailure("INVALID_REQUEST", parsed.problem ?? "Invalid worktree base ref");
      }
    }
    if (patchRaw.worktreeName !== undefined && patchRaw.worktreeName !== "") {
      const parsed = parseWorktreeName(patchRaw.worktreeName);
      if (!parsed.name) {
        throw new ViewerFailure("INVALID_REQUEST", parsed.problem ?? "Invalid worktree name");
      }
    }
    if (patchRaw.manualOnly !== undefined && typeof patchRaw.manualOnly !== "boolean") {
      throw new ViewerFailure("INVALID_REQUEST", "patch.manualOnly must be a boolean");
    }
    if (patchRaw.deliveryOrder !== undefined && typeof patchRaw.deliveryOrder !== "string") {
      throw new ViewerFailure("INVALID_REQUEST", "patch.deliveryOrder must be a string");
    }
    if (patchRaw.integrationChoice !== undefined &&
        patchRaw.integrationChoice !== "" &&
        patchRaw.integrationChoice !== "merge" &&
        patchRaw.integrationChoice !== "pull_request" &&
        patchRaw.integrationChoice !== "none") {
      throw new ViewerFailure("INVALID_REQUEST", "patch.integrationChoice is invalid");
    }
    const requirements = parseRequirementPatch(patchRaw, true);
    const reclassificationFields = [
      "repository", "worktreeMode", "worktree", "worktreeBranch", "integrationChoice",
    ].some((field) => patchRaw[field] !== undefined);
    let noCheckoutGuard: {
      readonly noCheckout: true;
      readonly status: string;
      readonly hasPrimaryLink: boolean;
    } | undefined;
    if (typeof params.expectedUpdatedAt === "number" || patchRaw.integrationChoice !== undefined ||
        Object.keys(requirements).length > 0 || reclassificationFields) {
      const { show } = await repository.body(workspaceId, readIssueId(params, "issueId"));
      const row = show.ok && Array.isArray(show.value) ? show.value[0] : undefined;
      const updatedAt = isRecord(row) && typeof row.updated_at === "string"
        ? Date.parse(row.updated_at)
        : Number.NaN;
      if (typeof params.expectedUpdatedAt === "number" &&
          (!Number.isFinite(updatedAt) || updatedAt !== params.expectedUpdatedAt)) {
        throw new ViewerFailure("CONFLICT", "This ticket changed; re-read it before editing");
      }
      if (!isRecord(row)) throw new ViewerFailure("NOT_FOUND", "Issue not found");
      const metadata = isRecord(row.metadata) ? row.metadata : {};
      const integrationChoice = readDeliveryIntegrationChoice(metadata);
      const requirementOverrides = readDeliveryRequirementOverrides(metadata);
      const evidence = readDeliveryEvidenceMetadata(metadata);
      const execution = classifyTicketExecution({
        repository: typeof metadata["factory.repo"] === "string" ? metadata["factory.repo"] : undefined,
        worktree: typeof metadata.worktree === "string" ? metadata.worktree : undefined,
        worktreeBranch: typeof metadata.worktreeBranch === "string" ? metadata.worktreeBranch : undefined,
        worktreeMode: metadata.worktreeMode === "managed" || metadata.worktreeMode === "none"
          ? metadata.worktreeMode : undefined,
        integrationOverride: integrationChoice.value,
        integrationChoiceError: integrationChoice.diagnostic,
        requirementError: requirementOverrides.diagnostic ??
          (integrationChoice.value === "none" && requirementOverrides.overrides.requireIntegration === true
            ? "factory.integration=none conflicts with factory.requireIntegration=true"
            : undefined),
        hasCodeEvidence: evidence.status === "valid" && Boolean(
          evidence.evidence.implementation || evidence.evidence.worktree ||
          evidence.evidence.publication || evidence.evidence.integration,
        ),
        workdir: typeof metadata["factory.workdir"] === "string" ? metadata["factory.workdir"] : undefined,
      }, { worktreePolicy: "off" });
      if (reclassificationFields && execution.ok && execution.mode === "no-checkout" &&
          row.status === "open" && !options.resolvePrimarySession) {
        throw new ViewerFailure(
          "UNAVAILABLE",
          "The live primary-session link could not be checked before no-checkout reclassification",
        );
      }
      const primary = reclassificationFields && execution.ok && execution.mode === "no-checkout" &&
        options.resolvePrimarySession
        ? await options.resolvePrimarySession({ workspaceId, issueId: readIssueId(params, "issueId") })
        : undefined;
      if (execution.ok && execution.mode === "no-checkout") {
        noCheckoutGuard = {
          noCheckout: true,
          status: typeof row.status === "string" ? row.status : "",
          hasPrimaryLink: primary !== undefined,
        };
      }
      const currentRequirements = readDeliveryRequirementOverrides(row.metadata).overrides;
      const integration = requirements.requireIntegration === undefined
        ? currentRequirements.requireIntegration : requirements.requireIntegration;
      const method = patchRaw.integrationChoice ?? readDeliveryIntegrationChoice(row.metadata).value;
      if (integration === true && method === "none" &&
          (requirements.requireIntegration !== undefined || patchRaw.integrationChoice !== undefined)) {
        throw new ViewerFailure("INVALID_REQUEST", "Integration cannot be required with method none");
      }
      if (patchRaw.integrationChoice !== undefined) {
        const state = readDeliveryEvidenceMetadata(isRecord(row) ? row.metadata : undefined);
        if (state.status === "valid" && (state.evidence.publication || state.evidence.integration)) {
          throw new ViewerFailure(
            "CONFLICT",
            "factory.integration is frozen after publication or integration evidence is recorded",
          );
        }
        if (!isRecord(row) || row.issue_type === "epic") {
          throw new ViewerFailure("DELIVERY_BLOCKED", "Only leaf tickets may set factory.integration");
        }
        const children = await repository.children(workspaceId, readIssueId(params, "issueId"));
        if (!children.ok || !Array.isArray(children.value)) {
          throw new ViewerFailure("UNAVAILABLE", "The issue children could not be read");
        }
        if (children.value.length > 0) {
          throw new ViewerFailure("DELIVERY_BLOCKED", "Containers ignore factory.integration");
        }
        if (patchRaw.integrationChoice === "none" && state.status === "valid" && state.evidence.implementation) {
          throw new ViewerFailure(
            "DELIVERY_BLOCKED",
            "factory.integration=none cannot be selected after implementation evidence records code changes",
          );
        }
      }
    }
    if (noCheckoutGuard) {
      try {
        assertNoCheckoutReclassification(patchRaw as never, noCheckoutGuard);
      } catch (error) {
        if (error instanceof WriteCommandError && error.code === "NO_CHECKOUT_RECLASSIFICATION") {
          throw new ViewerFailure("DELIVERY_BLOCKED", error.message);
        }
        throw error;
      }
    }
    const result = await writer.write(workspaceId, {
      kind: "update",
      id: readIssueId(params, "issueId"),
      expectedStatus: params.expectedStatus as never,
      patch: patchRaw as never,
      ...(noCheckoutGuard ? { noCheckoutGuard } : {}),
    });
    await assertAllowed(authorizer, caller, workspaceId);
    if (!result.ok) mapWriteFailure(result.error);
    return { schemaVersion, workspaceId, result: result.ok ? (result.value ?? null) : null };
  });

  registerWrite(METHODS.writeDelete, async (params, caller) => {
    assertKeys(params, ["workspaceId", "issueId", "confirmation", "allowOpenEpicChildren"]);
    if (!settings.allowDelete) {
      throw new ViewerFailure("FORBIDDEN", "Delete is disabled for this plugin");
    }
    if (
      params.allowOpenEpicChildren !== undefined &&
      typeof params.allowOpenEpicChildren !== "boolean"
    ) {
      throw new ViewerFailure("INVALID_REQUEST", "allowOpenEpicChildren must be a boolean");
    }
    const workspaceId = await requireWritableWorkspace(params, caller);
    const issueId = readIssueId(params, "issueId");
    /**
     * A closed ticket only leaves when its whole family already did.
     * Deleting a child of an open epic truncates the epic's record and
     * leaves dependency edges pointing at an id that no longer exists, so
     * the opt-in is checked here as well as in the cleanup UI.
     */
    const readAncestryRow = async (id: string) => {
      const { show } = await repository.body(workspaceId, id);
      const row = show.ok && Array.isArray(show.value) ? show.value[0] : undefined;
      if (!isRecord(row)) return null;
      let parentId = typeof row.parent === "string" && row.parent ? row.parent : undefined;
      if (!parentId && Array.isArray(row.dependencies)) {
        const parentEdge = row.dependencies.find(
          (edge) => isRecord(edge) && edge.dependency_type === "parent-child",
        );
        if (isRecord(parentEdge) && typeof parentEdge.id === "string" && parentEdge.id) {
          parentId = parentEdge.id;
        }
      }
      return {
        status: typeof row.status === "string" ? row.status : "",
        parentId,
      };
    };
    if (params.allowOpenEpicChildren !== true) {
      const target = await readAncestryRow(issueId);
      if (!target) {
        throw new ViewerFailure("UNAVAILABLE", "The ticket could not be read before deleting it");
      }
      if (target.status === "closed") {
        const ancestor = await findOpenAncestor(target.parentId, async (id) => {
          const row = await readAncestryRow(id);
          return row ? { id, status: row.status, parentId: row.parentId } : null;
        });
        if (ancestor) throw new ViewerFailure("CONFLICT", openAncestorMessage(issueId, ancestor));
      }
    }
    const result = await writer.write(workspaceId, {
      kind: "delete",
      id: issueId,
      confirmation: typeof params.confirmation === "string" ? params.confirmation : "",
    });
    await assertAllowed(authorizer, caller, workspaceId);
    if (!result.ok) mapWriteFailure(result.error);
    return { schemaVersion, workspaceId, deleted: true, deletedId: issueId };
  });

  for (const method of [METHODS.writeDependencyAdd, METHODS.writeDependencyRemove] as const) {
    registerWrite(method, async (params, caller) => {
      assertKeys(params, ["workspaceId", "issueId", "dependsOnId", "type"]);
      const workspaceId = await requireWritableWorkspace(params, caller);
      const issueId = readIssueId(params, "issueId");
      const dependsOnId = readIssueId(params, "dependsOnId");
      const removing = method === METHODS.writeDependencyRemove;
      if (params.type !== undefined && removing) {
        throw new ViewerFailure("INVALID_REQUEST", "Dependency removal does not accept a type");
      }
      if (params.type !== undefined && (typeof params.type !== "string" || ![
        "blocks",
        "tracks",
        "related",
        "parent-child",
        "discovered-from",
        "until",
        "caused-by",
        "validates",
        "relates-to",
        "supersedes",
      ].includes(params.type))) {
        throw new ViewerFailure("INVALID_REQUEST", "Dependency type is invalid");
      }
      const result = await writer.write(workspaceId, removing
        ? { kind: "dependencyRemove", id: issueId, dependsOnId }
        : {
            kind: "dependencyAdd",
            id: issueId,
            dependsOnId,
            ...(typeof params.type === "string" ? { type: params.type as never } : {}),
          });
      await assertAllowed(authorizer, caller, workspaceId);
      if (!result.ok) mapWriteFailure(result.error);
      return { schemaVersion, workspaceId, changed: true };
    });
  }
}

export type TicketRead = <T>(workspaceId: string, issueId: string, operation: string, load: () => Promise<T>) => Promise<T>;

async function boundedAll<T, R>(
  values: readonly T[],
  concurrency: number,
  map: (value: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, async () => {
    while (cursor < values.length) {
      const index = cursor++;
      results[index] = await map(values[index]!);
    }
  }));
  return results;
}

/** Cascade failures are mapped like writes, but the epic can also be refused. */
function mapCascadeFailure(error: unknown): never {
  if (!(error instanceof CascadeError)) throw error;
  const code =
    error.code === "not_found"
      ? "NOT_FOUND"
      : error.code === "not_epic"
        ? "INVALID_REQUEST"
        : error.code === "conflict" || error.code === "claim_held"
          ? "CONFLICT"
          : "UNAVAILABLE";
  throw new ViewerFailure(code, error.message);
}

function readCascadeLimits(params: Record<string, unknown>): CascadeLimits | undefined {
  const limits: { maxDepth?: number; maxDescendants?: number } = {};
  for (const key of ["maxDepth", "maxDescendants"] as const) {
    const value = params[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 1000) {
      throw new ViewerFailure("INVALID_REQUEST", `${key} must be a positive integer`);
    }
    limits[key] = value;
  }
  return Object.keys(limits).length ? limits : undefined;
}

function publicIssue(issue: FactoryIssueDetailDto, deliveryValue?: unknown) {
  const delivery = readDeliveryEvidenceMetadata(deliveryValue);
  return {
    ...publicRow(issue),
    related: issue.related.map((entry) => ({
      id: entry.id,
      title: entry.title,
      ...(entry.dependencyType ? { dependencyType: entry.dependencyType } : {}),
    })),
    ...(issue.description !== undefined ? { description: issue.description } : {}),
    ...(issue.acceptanceCriteria !== undefined
      ? { acceptanceCriteria: issue.acceptanceCriteria }
      : {}),
    ...(issue.notes !== undefined ? { notes: issue.notes } : {}),
    ...(delivery.status === "valid" ? {
      deliveryReview: {
        decision: delivery.evidence.review,
        primarySession: delivery.evidence.primarySession,
        roleSessions: delivery.evidence.roleSessions,
      },
    } : {}),
  };
}
