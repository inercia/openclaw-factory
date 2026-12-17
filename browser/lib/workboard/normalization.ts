import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import * as z from "zod";
import {
  FACTORY_ATTEMPT_STATUSES,
  FACTORY_DIAGNOSTIC_KINDS,
  FACTORY_DIAGNOSTIC_SEVERITIES,
  FACTORY_EVENT_KINDS,
  FACTORY_EXECUTION_MODES,
  FACTORY_EXECUTION_STATUSES,
  FACTORY_LINK_TYPES,
  FACTORY_NOTIFICATION_KINDS,
  FACTORY_PROOF_STATUSES,
  FACTORY_STATUSES,
  FACTORY_WORKER_STATES,
  FACTORY_DIAGNOSTIC_ACTION_KINDS,
  FACTORY_TEMPLATE_IDS,
  type FactoryEvent,
  type FactoryExecution,
  type FactoryMetadata,
  isValidFactoryBoardId,
  normalizeFactorySessionsBoardSpec,
  FACTORY_PRIORITIES,
  type FactoryBoardSummary,
  type FactoryCard,
  type FactoryCardCursor,
  type FactoryPriority,
  type FactoryStatus,
} from "./types.ts";

const KNOWN_STATUSES: readonly FactoryStatus[] = [
  ...FACTORY_STATUSES,
  "in_review",
  "ready_to_integrate",
];

function definedFields<T extends object>(fields: T): T {
  for (const key in fields) {
    if (fields[key] === undefined) delete fields[key];
  }
  return fields;
}

// The exported z alias retains unused APIs and locales; the direct namespace tree-shakes.

const optionalStringSchema = z.string().optional().catch(undefined);
const optionalNumberSchema = z.number().optional().catch(undefined);
const trimmedRequiredStringSchema = z
  .string()
  .transform((value) => value.trim())
  .pipe(z.string().min(1));
const invalidArrayItemSchema = z.unknown().transform(() => null);

function tolerantArray<T>(schema: z.ZodType<T>) {
  return z
    .array(z.union([schema, invalidArrayItemSchema]))
    .transform((items) => {
      const normalized = items.filter((item): item is T => item !== null);
      return normalized.length ? normalized : undefined;
    })
    .optional()
    .catch(undefined);
}

function sparseObject<Shape extends z.ZodRawShape>(shape: Shape) {
  return z.object(shape).transform(definedFields);
}

const automationNumberSchema = z
  .custom<number>((value) => typeof value === "number")
  .optional()
  .catch(undefined);
const automationStringsSchema = tolerantArray(z.string().refine((value) => value.trim() !== ""));
const automationSchema = sparseObject({
  tenant: optionalStringSchema,
  boardId: optionalStringSchema,
  createdByCardId: optionalStringSchema,
  idempotencyKey: optionalStringSchema,
  skills: automationStringsSchema,
  createdCardIds: automationStringsSchema,
  workspace: sparseObject({
    kind: z.enum(["scratch", "dir", "worktree"]),
    path: optionalStringSchema,
    branch: optionalStringSchema,
    sourcePath: optionalStringSchema,
    sourceBranch: optionalStringSchema,
  })
    .optional()
    .catch(undefined),
  workspaceAccess: z
    .union([
      z.object({ unrestricted: z.literal(true) }),
      z.object({
        unrestricted: z.literal(false),
        roots: z
          .array(z.unknown())
          .transform((roots) => roots.filter((root): root is string => typeof root === "string")),
        writable: z.boolean(),
      }),
    ])
    .optional()
    .catch(undefined),
  maxRuntimeSeconds: automationNumberSchema,
  maxRetries: automationNumberSchema,
  scheduledAt: automationNumberSchema,
  summary: optionalStringSchema,
  dispatchCount: automationNumberSchema,
  lastDispatchAt: automationNumberSchema,
})
  .transform((value) => (Object.keys(value).length ? value : undefined))
  .optional()
  .catch(undefined);

const diagnosticActionSchema = z.object({
  kind: z.enum(FACTORY_DIAGNOSTIC_ACTION_KINDS),
  label: z.string(),
});

const factoryExecutionSchema = z
  .object({
    id: trimmedRequiredStringSchema,
    engine: optionalStringSchema.transform((value) => value?.trim() || undefined),
    mode: z.enum(FACTORY_EXECUTION_MODES),
    status: z.enum(FACTORY_EXECUTION_STATUSES).catch("idle"),
    model: optionalStringSchema.transform((value) => value?.trim() || undefined),
    sessionKey: optionalStringSchema,
    runId: optionalStringSchema,
    startedAt: z.number().refine((value) => value !== 0),
    updatedAt: optionalNumberSchema,
  })
  .transform((value): FactoryExecution => ({
    id: value.id,
    kind: "agent-session",
    mode: value.mode,
    status: value.status,
    startedAt: value.startedAt,
    updatedAt: value.updatedAt ?? value.startedAt,
    ...(value.engine ? { engine: value.engine } : {}),
    ...(value.model ? { model: value.model } : {}),
    ...(value.sessionKey !== undefined ? { sessionKey: value.sessionKey } : {}),
    ...(value.runId !== undefined ? { runId: value.runId } : {}),
  }));

const factoryEventSchema = sparseObject({
  id: trimmedRequiredStringSchema,
  kind: z.enum(FACTORY_EVENT_KINDS),
  at: z
    .number()
    .finite()
    .refine((value) => value !== 0),
  fromStatus: z.enum(FACTORY_STATUSES).optional().catch(undefined),
  toStatus: z.enum(FACTORY_STATUSES).optional().catch(undefined),
  sessionKey: optionalStringSchema,
  runId: optionalStringSchema,
});
const factoryEventsSchema = tolerantArray(factoryEventSchema);

const attemptSchema = sparseObject({
  id: z.string(),
  status: z.enum(FACTORY_ATTEMPT_STATUSES).catch("running"),
  startedAt: z.number(),
  endedAt: optionalNumberSchema,
  engine: optionalStringSchema.transform((value) => value?.trim() || undefined),
  mode: z.enum(FACTORY_EXECUTION_MODES).optional().catch(undefined),
  model: optionalStringSchema,
  sessionKey: optionalStringSchema,
  runId: optionalStringSchema,
  error: optionalStringSchema,
});
const commentSchema = sparseObject({
  id: z.string(),
  body: z.string(),
  createdAt: z.number(),
  updatedAt: optionalNumberSchema,
});
const linkSchema = sparseObject({
  id: z.string(),
  type: z.enum(FACTORY_LINK_TYPES).catch("relates_to"),
  createdAt: z.number(),
  targetCardId: optionalStringSchema,
  title: optionalStringSchema,
  url: optionalStringSchema,
});
const proofSchema = sparseObject({
  id: z.string(),
  status: z.enum(FACTORY_PROOF_STATUSES).catch("unknown"),
  createdAt: z.number(),
  label: optionalStringSchema,
  command: optionalStringSchema,
  url: optionalStringSchema,
  note: optionalStringSchema,
});
const artifactSchema = sparseObject({
  id: z.string(),
  createdAt: z.number(),
  label: optionalStringSchema,
  url: optionalStringSchema,
  path: optionalStringSchema,
  mimeType: optionalStringSchema,
});
const attachmentSchema = sparseObject({
  id: z.string(),
  cardId: z.string(),
  fileName: z.string(),
  byteSize: z.number(),
  createdAt: z.number(),
  mimeType: optionalStringSchema,
  note: optionalStringSchema,
});
const workerLogSchema = sparseObject({
  id: z.string(),
  level: z.enum(["info", "warning", "error"]).catch("info"),
  message: z.string(),
  createdAt: z.number(),
  sessionKey: optionalStringSchema,
  runId: optionalStringSchema,
});
const workerProtocolSchema = sparseObject({
  state: z.enum(FACTORY_WORKER_STATES),
  updatedAt: z.number().catch(() => Date.now()),
  detail: optionalStringSchema,
})
  .optional()
  .catch(undefined);
const claimSchema = sparseObject({
  ownerId: z.string(),
  token: z.string(),
  claimedAt: z.number(),
  lastHeartbeatAt: z.number(),
  expiresAt: optionalNumberSchema,
})
  .optional()
  .catch(undefined);
const diagnosticSchema = z
  .object({
    kind: z.enum(FACTORY_DIAGNOSTIC_KINDS),
    severity: z.enum(FACTORY_DIAGNOSTIC_SEVERITIES),
    title: z.string(),
    detail: optionalStringSchema,
    firstSeenAt: optionalNumberSchema,
    lastSeenAt: optionalNumberSchema,
    count: optionalNumberSchema,
    actions: tolerantArray(diagnosticActionSchema),
  })
  .transform((value) => ({
    kind: value.kind,
    severity: value.severity,
    title: value.title,
    detail: value.detail ?? value.title,
    firstSeenAt: value.firstSeenAt ?? Date.now(),
    lastSeenAt: value.lastSeenAt ?? Date.now(),
    count: value.count ?? 1,
    actions: value.actions ?? [],
  }));
const notificationSchema = sparseObject({
  id: z.string(),
  kind: z.enum(FACTORY_NOTIFICATION_KINDS),
  message: z.string(),
  createdAt: z.number(),
  sequence: optionalNumberSchema,
  sessionKey: optionalStringSchema,
  runId: optionalStringSchema,
});
const staleSchema = z
  .object({
    detectedAt: optionalNumberSchema,
    lastSessionUpdatedAt: optionalNumberSchema,
    reason: optionalStringSchema,
  })
  .transform((value) => ({
    detectedAt: value.detectedAt ?? Date.now(),
    ...(value.lastSessionUpdatedAt !== undefined
      ? { lastSessionUpdatedAt: value.lastSessionUpdatedAt }
      : {}),
    reason: value.reason ?? "Session has not reported recent activity.",
  }))
  .optional()
  .catch(undefined);

const factoryMetadataSchema = z
  .object({
    attempts: tolerantArray(attemptSchema),
    comments: tolerantArray(commentSchema),
    links: tolerantArray(linkSchema),
    proof: tolerantArray(proofSchema),
    artifacts: tolerantArray(artifactSchema),
    attachments: tolerantArray(attachmentSchema),
    workerLogs: tolerantArray(workerLogSchema),
    workerProtocol: workerProtocolSchema,
    automation: automationSchema,
    claim: claimSchema,
    diagnostics: tolerantArray(diagnosticSchema),
    notifications: tolerantArray(notificationSchema),
    templateId: z.enum(FACTORY_TEMPLATE_IDS).optional().catch(undefined),
    archivedAt: optionalNumberSchema,
    stale: staleSchema,
    lifecycleStatusSourceUpdatedAt: z
      .number()
      .finite()
      .transform((value) => Math.max(0, Math.trunc(value)))
      .optional()
      .catch(undefined),
    failureCount: optionalNumberSchema,
    delivery: z
      .object({
        status: z.enum(["absent", "valid", "invalid", "unsupported_version"]),
      })
      .passthrough()
      .optional()
      .catch(undefined),
    // tickets: native fields carried by the adapter; without this the drawer loses
    // the store status, type, parent and counts.
    tickets: z
      .object({
        status: z.string(),
        type: z.string(),
        parentId: z.string().optional(),
        boardId: z.string().optional(),
        sessionKey: z.string().optional(),
        // ticket: the absolute directory the work belongs to (ob-tj6.29).
        workdir: z.string().optional(),
        repository: z.string().optional(),
        // ticket: an isolated checkout the ticket names, and its recorded branch.
        worktree: z.string().optional(),
        worktreeBranch: z.string().optional(),
        // ticket: per-ticket managed intent and its overrides.
        worktreeMode: z.enum(["managed", "none"]).optional(),
        integrationChoice: z.enum(["merge", "pull_request", "none"]).optional(),
        integrationChoiceError: z.string().optional(),
        requirementError: z.string().optional(),
        requireVerification: z.boolean().optional(),
        requireIntegration: z.boolean().optional(),
        worktreeBaseRef: z.string().optional(),
        worktreeName: z.string().optional(),
        manualOnly: z.boolean().optional(),
        // ticket: scheduler ownership, so a start can rebuild what it owns.
        schedulerToken: z.string().optional(),
        closedAt: z.number().finite().optional(),
        dependencies: tolerantArray(sparseObject({
          type: z.string(),
          issueId: z.string(),
          dependsOnId: z.string(),
        })),
        dependencyCount: z.number(),
        dependentCount: z.number(),
        commentCount: z.number(),
      })
      .optional()
      .catch(undefined),
  })
  .transform((value): FactoryMetadata | undefined => {
    const metadata = definedFields(value);
    return Object.keys(metadata).length ? metadata : undefined;
  });

function normalizeCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0;
}

function normalizeBoardSummary(value: unknown): FactoryBoardSummary | null {
  if (!isRecord(value)) {
    return null;
  }
  const id = typeof value.id === "string" ? value.id.trim() : "";
  if (!isValidFactoryBoardId(id)) {
    return null;
  }
  const byStatus: Partial<Record<FactoryStatus, number>> = {};
  if (isRecord(value.byStatus)) {
    for (const status of FACTORY_STATUSES) {
      if (value.byStatus[status] !== undefined) {
        byStatus[status] = normalizeCount(value.byStatus[status]);
      }
    }
  }
  const automationJobId =
    typeof value.automationJobId === "string" ? value.automationJobId.trim() : "";
  return {
    id,
    ...(value.kind === "sessions"
      ? { kind: "sessions" as const, sessions: normalizeFactorySessionsBoardSpec(value.sessions) }
      : {}),
    total: normalizeCount(value.total),
    active: normalizeCount(value.active),
    archived: normalizeCount(value.archived),
    byStatus,
    ...(typeof value.name === "string" && value.name.trim() ? { name: value.name.trim() } : {}),
    ...(typeof value.description === "string" && value.description.trim()
      ? { description: value.description.trim() }
      : {}),
    ...(typeof value.icon === "string" && value.icon.trim() ? { icon: value.icon.trim() } : {}),
    ...(typeof value.color === "string" && value.color.trim() ? { color: value.color.trim() } : {}),
    ...(automationJobId && automationJobId.length <= 128 ? { automationJobId } : {}),
    ...(typeof value.updatedAt === "number" ? { updatedAt: value.updatedAt } : {}),
    ...(typeof value.archivedAt === "number" ? { archivedAt: value.archivedAt } : {}),
  };
}

function normalizeCard(value: unknown): FactoryCard | null {
  if (!isRecord(value)) {
    return null;
  }
  const id = typeof value.id === "string" ? value.id : "";
  const title = typeof value.title === "string" ? value.title : "";
  const status =
    typeof value.status === "string" && value.status.trim()
      ? (value.status as FactoryStatus)
      : "open";
  const priority = FACTORY_PRIORITIES.includes(value.priority as FactoryPriority)
    ? (value.priority as FactoryPriority)
    : "normal";
  if (!id || !title) {
    return null;
  }
  const executionResult = factoryExecutionSchema.safeParse(value.execution);
  const execution: FactoryExecution | undefined = executionResult.success
    ? executionResult.data
    : undefined;
  const eventsResult = factoryEventsSchema.safeParse(value.events);
  const events: FactoryEvent[] = eventsResult.success ? (eventsResult.data ?? []) : [];
  const metadataResult = factoryMetadataSchema.safeParse(value.metadata);
  const metadata: FactoryMetadata | undefined = metadataResult.success
    ? metadataResult.data
    : undefined;
  return {
    id,
    title,
    status,
    priority,
    labels: Array.isArray(value.labels)
      ? value.labels.filter((label): label is string => typeof label === "string")
      : [],
    position: typeof value.position === "number" ? value.position : 0,
    createdAt: typeof value.createdAt === "number" ? value.createdAt : 0,
    updatedAt: typeof value.updatedAt === "number" ? value.updatedAt : 0,
    ...(typeof value.notes === "string" ? { notes: value.notes } : {}),
    ...(typeof value.agentId === "string" ? { agentId: value.agentId } : {}),
    ...(typeof value.sessionKey === "string" ? { sessionKey: value.sessionKey } : {}),
    ...(typeof value.runId === "string" ? { runId: value.runId } : {}),
    ...(typeof value.sourceUrl === "string" ? { sourceUrl: value.sourceUrl } : {}),
    ...(execution ? { execution } : {}),
    ...(typeof value.startedAt === "number" ? { startedAt: value.startedAt } : {}),
    ...(typeof value.completedAt === "number" ? { completedAt: value.completedAt } : {}),
    ...(events.length ? { events } : {}),
    ...(typeof value.priorityValue === "number" ? { priorityValue: value.priorityValue } : {}),
    ...(metadata ? { metadata } : {}),
  };
}

export function normalizeCardsPayload(payload: unknown): {
  cards: FactoryCard[];
  boards: FactoryBoardSummary[];
  statuses: readonly FactoryStatus[];
  nextCursor: FactoryCardCursor | null;
  workspaceId?: string;
  snapshotHealth?: "ok" | "stale" | "error";
  snapshotSource?: "live" | "cache";
  snapshotGeneration?: number;
  snapshotProjectId?: string;
  snapshotStoreSchemaVersion?: number;
  snapshotDoltMode?: string;
  snapshotCounts?: { readonly open: number; readonly inProgress: number };
  snapshotAgeMs?: number;
  snapshotCapturedAt?: string;
  snapshotRefreshedAt?: string;
  snapshotError?: string;
  readyIds?: readonly string[];
  readyExplanations?: import("../../../src/shared/viewer-types.ts").ViewerReadinessExplanation[];
  readyError?: string;
  deliveryPolicy?: import("../factory/types.ts").ViewerDeliveryPolicyState;
  deliveryPolicyError?: string;
  partialError?: string;
} {
  if (!isRecord(payload)) {
    return { cards: [], boards: [], statuses: FACTORY_STATUSES, nextCursor: null };
  }
  const workspaceId =
    typeof payload.workspaceId === "string" && payload.workspaceId.trim()
      ? payload.workspaceId.trim()
      : undefined;
  const cards = Array.isArray(payload.cards)
    ? payload.cards.map(normalizeCard).filter((card): card is FactoryCard => card !== null)
    : [];
  const statuses = Array.isArray(payload.statuses)
    ? payload.statuses.filter(
        (status): status is FactoryStatus => typeof status === "string" && Boolean(status.trim()),
      )
    : FACTORY_STATUSES;
  const boards = Array.isArray(payload.boards)
    ? payload.boards
        .map(normalizeBoardSummary)
        .filter((board): board is FactoryBoardSummary => board !== null)
    : [];
  const cursor = payload.nextCursor;
  const nextCursor =
    isRecord(cursor) &&
    typeof cursor.position === "number" &&
    typeof cursor.createdAt === "number" &&
    typeof cursor.id === "string"
      ? { position: cursor.position, createdAt: cursor.createdAt, id: cursor.id }
      : null;
  const readyIds = Array.isArray(payload.readyIds)
    ? payload.readyIds.filter((id): id is string => typeof id === "string" && id.length > 0)
    : undefined;
  const readinessCodes = new Set([
    "blocked",
    "deferred",
    "deferred_parent",
    "ephemeral",
    "issue_type",
    "pinned",
    "status",
    "waits_for",
  ]);
  const readyExplanations = Array.isArray(payload.readyExplanations)
    ? payload.readyExplanations.flatMap((entry) => {
        if (!isRecord(entry) || typeof entry.issueId !== "string" ||
            typeof entry.detail !== "string" || typeof entry.code !== "string" ||
            !readinessCodes.has(entry.code)) return [];
        const blockers = Array.isArray(entry.blockers)
          ? entry.blockers.flatMap((blocker) =>
              isRecord(blocker) && typeof blocker.id === "string" && typeof blocker.title === "string"
                ? [{ id: blocker.id, title: blocker.title }]
                : [],
            )
          : undefined;
        return [{
          issueId: entry.issueId,
          code: entry.code as import("../../../src/shared/viewer-types.ts").ViewerReadinessExclusionCode,
          detail: entry.detail,
          ...(blockers?.length ? { blockers } : {}),
        }];
      })
    : undefined;
  const readyErrorRecord = isRecord(payload.readyError) ? payload.readyError : undefined;
  const readyErrorMessage =
    typeof readyErrorRecord?.message === "string"
      ? readyErrorRecord.message
      : typeof payload.readyError === "string"
        ? payload.readyError
        : undefined;
  const deliveryRecord = isRecord(payload.delivery) ? payload.delivery : undefined;
  const deliveryStatus =
    deliveryRecord?.status === "initialized" ||
    deliveryRecord?.status === "uninitialized" ||
    deliveryRecord?.status === "invalid" ||
    deliveryRecord?.status === "unsupported_version"
      ? deliveryRecord.status
      : undefined;
  const policyRecord = isRecord(deliveryRecord?.policy) ? deliveryRecord.policy : undefined;
  const reviewRecord = isRecord(policyRecord?.review) ? policyRecord.review : undefined;
  const cleanupRecord = isRecord(policyRecord?.cleanup) ? policyRecord.cleanup : undefined;
  const integrationRecord = isRecord(policyRecord?.integration)
    ? policyRecord.integration
    : undefined;
  const deliveryPolicy =
    deliveryStatus && policyRecord && reviewRecord && cleanupRecord && integrationRecord &&
    (policyRecord.integrationMode === "direct_merge" || policyRecord.integrationMode === "pull_request") &&
    typeof policyRecord.targetBranch === "string" &&
    typeof reviewRecord.required === "boolean" &&
    (reviewRecord.reviewer === "agent" || reviewRecord.reviewer === "human" ||
      reviewRecord.reviewer === "either" || reviewRecord.reviewer === "both") &&
    typeof reviewRecord.independent === "boolean" &&
    (cleanupRecord.afterIntegration === "manual" || cleanupRecord.afterIntegration === "automatic") &&
    (integrationRecord.execution === "manual" || integrationRecord.execution === "linked_session_prompt") &&
    (integrationRecord.trigger === "explicit" || integrationRecord.trigger === "automatic")
      ? {
          status: deliveryStatus,
          ...(typeof deliveryRecord?.revision === "string" ? { revision: deliveryRecord.revision } : {}),
          policy: {
            integrationMode: policyRecord.integrationMode,
            targetBranch: policyRecord.targetBranch,
            review: {
              required: reviewRecord.required,
              reviewer: reviewRecord.reviewer,
              independent: reviewRecord.independent,
            },
            cleanup: { afterIntegration: cleanupRecord.afterIntegration },
            integration: {
              execution: integrationRecord.execution,
              trigger: integrationRecord.trigger,
            },
          },
          ...(Array.isArray(deliveryRecord?.diagnostics)
            ? { diagnostics: deliveryRecord.diagnostics.filter((entry): entry is string => typeof entry === "string") }
            : {}),
        }
      : deliveryStatus
        ? {
            status: deliveryStatus,
            ...(typeof deliveryRecord?.revision === "string" ? { revision: deliveryRecord.revision } : {}),
            ...(typeof deliveryRecord?.schemaVersion === "string" ? { schemaVersion: deliveryRecord.schemaVersion } : {}),
            ...(Array.isArray(deliveryRecord?.diagnostics)
              ? { diagnostics: deliveryRecord.diagnostics.filter((entry): entry is string => typeof entry === "string") }
              : {}),
          }
        : undefined;
  const deliveryErrorRecord = isRecord(payload.deliveryError) ? payload.deliveryError : undefined;
  const deliveryPolicyError =
    typeof deliveryErrorRecord?.message === "string" ? deliveryErrorRecord.message : undefined;
  const partialError =
    typeof payload.partialError === "string" && payload.partialError.trim()
      ? payload.partialError.trim()
      : undefined;
  const lastError = isRecord(payload.lastError) ? payload.lastError : undefined;
  const snapshotError =
    typeof lastError?.message === "string" && lastError.message.trim()
      ? lastError.message.trim()
      : partialError;
  return {
    cards,
    boards,
    statuses: statuses.length ? statuses : FACTORY_STATUSES,
    nextCursor,
    ...(workspaceId ? { workspaceId } : {}),
    ...(payload.health === "ok" || payload.health === "stale" || payload.health === "error"
      ? { snapshotHealth: payload.health }
      : {}),
    ...(payload.source === "live" || payload.source === "cache"
      ? { snapshotSource: payload.source }
      : {}),
    ...(typeof payload.generation === "number" && Number.isSafeInteger(payload.generation) && payload.generation >= 0
      ? { snapshotGeneration: payload.generation }
      : {}),
    ...(typeof payload.projectId === "string" && payload.projectId
      ? { snapshotProjectId: payload.projectId }
      : {}),
    ...(typeof payload.storeSchemaVersion === "number" && Number.isSafeInteger(payload.storeSchemaVersion)
      ? { snapshotStoreSchemaVersion: payload.storeSchemaVersion }
      : {}),
    ...(typeof payload.doltMode === "string" && payload.doltMode
      ? { snapshotDoltMode: payload.doltMode }
      : {}),
    ...(isRecord(payload.counts) && typeof payload.counts.open === "number" &&
        Number.isSafeInteger(payload.counts.open) && payload.counts.open >= 0 &&
        typeof payload.counts.inProgress === "number" &&
        Number.isSafeInteger(payload.counts.inProgress) && payload.counts.inProgress >= 0
      ? { snapshotCounts: { open: payload.counts.open, inProgress: payload.counts.inProgress } }
      : {}),
    ...(typeof payload.ageMs === "number" && Number.isFinite(payload.ageMs) && payload.ageMs >= 0
      ? { snapshotAgeMs: payload.ageMs }
      : {}),
    ...(typeof payload.capturedAt === "string" && payload.capturedAt
      ? { snapshotCapturedAt: payload.capturedAt }
      : {}),
    ...(typeof payload.refreshedAt === "string" && payload.refreshedAt
      ? { snapshotRefreshedAt: payload.refreshedAt }
      : {}),
    ...(snapshotError ? { snapshotError } : {}),
    ...(readyIds ? { readyIds } : {}),
    ...(readyIds && readyExplanations ? { readyExplanations } : {}),
    ...(readyErrorMessage ? { readyError: readyErrorMessage } : {}),
    ...(deliveryPolicy
      ? { deliveryPolicy: deliveryPolicy as import("../factory/types.ts").ViewerDeliveryPolicyState }
      : {}),
    ...(deliveryPolicyError ? { deliveryPolicyError } : {}),
    ...(partialError ? { partialError } : {}),
  };
}

export function normalizeCardPayload(payload: unknown): FactoryCard {
  const card = isRecord(payload) ? normalizeCard(payload.card) : null;
  if (!card) {
    throw new Error("factory response did not include a card");
  }
  return card;
}
