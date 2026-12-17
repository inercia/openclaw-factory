import type { FactorySessionsBoardSpec } from "./sessions-board.js";

export type FactoryDatabasePortApi<Database, Input> = {
  postgres: string;
  inspectFactoryPortSource(db: Database): {
    version: number;
    migrationRequired: boolean;
    pendingColumns: Record<string, string[]>;
  };
  admitFactoryPort(dbPath: string, input?: Input): void;
  FactoryPortSchemaError: new (message?: string) => Error;
};

export const FACTORY_DELIVERY_STATUSES = ["in_review", "ready_to_integrate"] as const;

/** Canonical board order, with delivery states before parked/completed work. */
export const FACTORY_STATUSES = [
  "open",
  "in_progress",
  ...FACTORY_DELIVERY_STATUSES,
  "blocked",
  "deferred",
  "pinned",
  "hooked",
  "closed",
] as const;

export const FACTORY_PRIORITIES = ["low", "normal", "high", "urgent"] as const;
/** Built-in launch choices. Persisted execution engines remain an open runtime identifier. */
export const FACTORY_EXECUTION_ENGINES = ["codex", "claude"] as const;
export const FACTORY_EXECUTION_MODES = ["autonomous", "manual"] as const;
export const FACTORY_EXECUTION_STATUSES = [
  "idle",
  "running",
  "review",
  "blocked",
  "done",
] as const;
export const FACTORY_EVENT_KINDS = [
  "created",
  "edited",
  "moved",
  "linked",
  "specified",
  "decomposed",
  "claimed",
  "heartbeat",
  "execution_updated",
  "attempt_started",
  "attempt_updated",
  "comment_added",
  "link_added",
  "proof_added",
  "artifact_added",
  "attachment_added",
  "diagnostic",
  "notification",
  "dispatch",
  "orchestration",
  "protocol_violation",
  "archived",
  "unarchived",
  "stale",
] as const;
export const FACTORY_ATTEMPT_STATUSES = [
  "running",
  "succeeded",
  "failed",
  "blocked",
  "stopped",
] as const;
export const FACTORY_LINK_TYPES = [
  "parent",
  "child",
  "blocks",
  "blocked_by",
  "relates_to",
] as const;
export const FACTORY_PROOF_STATUSES = ["passed", "failed", "skipped", "unknown"] as const;
export const FACTORY_OBSERVATION_OUTCOMES = ["succeeded", "failed"] as const;
export const FACTORY_VERIFICATION_OUTCOMES = ["confirmed", "disputed", "inconclusive"] as const;
export const FACTORY_TEMPLATE_IDS = ["bugfix", "docs", "release", "pr_review", "plugin"] as const;
export const FACTORY_DIAGNOSTIC_KINDS = [
  "stranded_ready",
  "running_without_heartbeat",
  "blocked_too_long",
  "repeated_failures",
  "missing_proof",
  "orphaned_session",
  "archived_but_active",
] as const;
export const FACTORY_DIAGNOSTIC_SEVERITIES = ["warning", "error", "critical"] as const;
export const FACTORY_NOTIFICATION_KINDS = ["completed", "failed", "stale"] as const;
export const FACTORY_BOARD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$/;

export function isValidFactoryBoardId(value: unknown): value is string {
  return typeof value === "string" && FACTORY_BOARD_ID_PATTERN.test(value);
}

export type FactoryDeleteResult = {
  deleted: boolean;
  referenceUpdates?: Array<{ id: string; previousUpdatedAt: number; updatedAt: number }>;
};

/** Known lifecycle status, or a raw custom status from this or a newer store. */
export type FactoryStatus = (typeof FACTORY_STATUSES)[number] | (string & {});
export type FactoryPriority = (typeof FACTORY_PRIORITIES)[number];
export type FactoryExecutionEngine = string;
export type FactoryExecutionMode = (typeof FACTORY_EXECUTION_MODES)[number];
export type FactoryExecutionStatus = (typeof FACTORY_EXECUTION_STATUSES)[number];
export type FactoryEventKind = (typeof FACTORY_EVENT_KINDS)[number];
export type FactoryAttemptStatus = (typeof FACTORY_ATTEMPT_STATUSES)[number];
export type FactoryLinkType = (typeof FACTORY_LINK_TYPES)[number];
export type FactoryProofStatus = (typeof FACTORY_PROOF_STATUSES)[number];
export type FactoryObservationOutcome = (typeof FACTORY_OBSERVATION_OUTCOMES)[number];
export type FactoryVerificationOutcome = (typeof FACTORY_VERIFICATION_OUTCOMES)[number];
export type FactoryTemplateId = (typeof FACTORY_TEMPLATE_IDS)[number];
export type FactoryDiagnosticKind = (typeof FACTORY_DIAGNOSTIC_KINDS)[number];
export type FactoryDiagnosticSeverity = (typeof FACTORY_DIAGNOSTIC_SEVERITIES)[number];
export type FactoryNotificationKind = (typeof FACTORY_NOTIFICATION_KINDS)[number];

export type FactoryExecution = {
  id: string;
  kind: "agent-session";
  engine?: FactoryExecutionEngine;
  mode: FactoryExecutionMode;
  status: FactoryExecutionStatus;
  model?: string;
  sessionKey?: string;
  runId?: string;
  startedAt: number;
  updatedAt: number;
};

export type FactoryEvent = {
  id: string;
  kind: FactoryEventKind;
  at: number;
  fromStatus?: FactoryStatus;
  toStatus?: FactoryStatus;
  sessionKey?: string;
  runId?: string;
};

export type FactoryRunAttempt = {
  id: string;
  status: FactoryAttemptStatus;
  startedAt: number;
  endedAt?: number;
  engine?: FactoryExecutionEngine;
  mode?: FactoryExecutionMode;
  model?: string;
  sessionKey?: string;
  runId?: string;
  error?: string;
};

export type FactoryComment = {
  id: string;
  body: string;
  createdAt: number;
  updatedAt?: number;
};

export type FactoryLink = {
  id: string;
  type: FactoryLinkType;
  createdAt: number;
  targetCardId?: string;
  title?: string;
  url?: string;
};

export type FactoryProof = {
  id: string;
  status: FactoryProofStatus;
  createdAt: number;
  label?: string;
  command?: string;
  url?: string;
  note?: string;
};

/**
 * Optional result evidence, kept apart by who produced it. None of these records gate
 * completion, change proof statuses, or affect dependency scheduling.
 */
export type FactoryResultClaim = {
  kind: "claim";
  id: string;
  recordedAt: number;
  /** Caller identity Factory stamped when the worker completed the card. */
  claimedBy: string;
  statement: string;
  proofId?: string;
  runId?: string;
};

/** What the execution owner observed. Only Factory's session lifecycle sync writes these. */
export type FactoryResultObservation = {
  kind: "observation";
  id: string;
  recordedAt: number;
  observedAt: number;
  source: "session-lifecycle";
  outcome: FactoryObservationOutcome;
  sessionKey: string;
  runId?: string;
};

export type FactoryResultVerification = {
  kind: "verification";
  id: string;
  recordedAt: number;
  /** Caller identity Factory stamped; never taken from the request. */
  checkerId: string;
  /**
   * True when the checker matches the card's assignee, claim owner, or a claim author.
   * False only means no match was found; it does not establish independence.
   */
  checkedOwnWork: boolean;
  /** What was checked, in the checker's words. */
  scope: string;
  outcome: FactoryVerificationOutcome;
  /** The claim, proof, artifact, or run this check covered, when it named one. */
  claimId?: string;
  proofId?: string;
  artifactId?: string;
  runId?: string;
  note?: string;
  url?: string;
};

export type FactoryResultEvidence =
  | FactoryResultClaim
  | FactoryResultObservation
  | FactoryResultVerification;

export type FactoryArtifact = {
  id: string;
  createdAt: number;
  label?: string;
  url?: string;
  path?: string;
  mimeType?: string;
};

export type FactoryAttachment = {
  id: string;
  cardId: string;
  createdAt: number;
  fileName: string;
  byteSize: number;
  mimeType?: string;
  note?: string;
};

export type FactoryWorkerLog = {
  id: string;
  createdAt: number;
  level: "info" | "warning" | "error";
  message: string;
  sessionKey?: string;
  runId?: string;
};

export const FACTORY_WORKER_STATES = [
  "idle",
  "running",
  "completed",
  "blocked",
  "violated",
] as const;
export type FactoryWorkerProtocol = {
  state: (typeof FACTORY_WORKER_STATES)[number];
  updatedAt: number;
  detail?: string;
};

export type FactoryStaleState = {
  detectedAt: number;
  lastSessionUpdatedAt?: number;
  reason: string;
};

export type FactoryDeliverySummary = {
  status: "absent" | "valid" | "invalid" | "unsupported_version";
  revision?: string;
  diagnostics?: readonly string[];
  repositoryId?: string;
  repositoryRoot?: string;
  targetBranch?: string;
  worktreePath?: string;
  implementationSha?: string;
  integrationMode?: "direct_merge" | "pull_request" | "none";
  integrationOverride?: "merge" | "pull_request" | "none";
  checks?: readonly {
    name: string;
    status: "passed" | "failed" | "skipped" | "pending";
    command?: string;
  }[];
  limitations?: readonly string[];
  primarySession?: { sessionKey: string; agentId?: string };
  publication?: {
    publishingSessionKey: string;
    requestId: string;
    pullRequestUrl: string;
    repositoryId: string;
    sourceSha: string;
    branch?: string;
    workspacePath: string;
    boundAt: string;
  };
  roleSessions?: readonly {
    role: "reviewer" | "helper" | "integrator";
    sessionKey: string;
    agentId?: string;
  }[];
  review?: {
    status: "pending" | "approved" | "changes_requested";
    reviewerKind: "agent" | "human";
    independent: boolean;
    reviewedSha?: string;
    reviewerIdentity?: string;
    reviewedAt?: string;
  };
  integration?: {
    mode: "direct_merge" | "pull_request" | "agent_assisted";
    state: "pending" | "integrated" | "failed";
    targetBranch: string;
    sourceSha: string;
    resultingSha?: string;
    pullRequestUrl?: string;
    failure?: string;
  };
};

export type FactoryClaim = {
  ownerId: string;
  token: string;
  claimedAt: number;
  lastHeartbeatAt: number;
  expiresAt?: number;
};

export const FACTORY_DIAGNOSTIC_ACTION_KINDS = [
  "claim",
  "unblock",
  "promote",
  "reclaim",
  "reassign",
  "add_proof",
  "open_session",
] as const;
export type FactoryDiagnosticAction = {
  kind: (typeof FACTORY_DIAGNOSTIC_ACTION_KINDS)[number];
  label: string;
};

export type FactoryDiagnostic = {
  kind: FactoryDiagnosticKind;
  severity: FactoryDiagnosticSeverity;
  title: string;
  detail: string;
  firstSeenAt: number;
  lastSeenAt: number;
  count: number;
  actions: FactoryDiagnosticAction[];
};

export type FactoryNotification = {
  id: string;
  kind: FactoryNotificationKind;
  createdAt: number;
  sequence?: number;
  message: string;
  sessionKey?: string;
  runId?: string;
};

export const FACTORY_CHANGED_EVENT = "plugin.factory.changed";

export type FactoryChange = {
  epoch: string;
  revision: number;
  cardsRevision?: number;
  sessionsRevision?: number;
};

export type FactoryWorkspace = {
  kind: "scratch" | "dir" | "worktree";
  path?: string;
  branch?: string;
  sourcePath?: string;
  sourceBranch?: string;
};

export type FactoryWorkspaceAccess =
  | { unrestricted: true }
  | { unrestricted: false; roots: string[]; writable: boolean };

type FactoryLaunchIdentity = {
  requestedSessionKey: string;
  provisionalRunId: string;
  preparedAt: number;
};

export type FactoryLaunchState =
  | (FactoryLaunchIdentity & { phase: "prepared" })
  | (FactoryLaunchIdentity & {
      phase: "accepted";
      acceptedAt: number;
      acceptedSessionKey: string;
      acceptedRunId?: string;
    })
  | (FactoryLaunchIdentity & {
      phase: "failed";
      failedAt: number;
      reason: string;
    });

export type FactoryAutomation = {
  tenant?: string;
  boardId?: string;
  createdByCardId?: string;
  idempotencyKey?: string;
  skills?: string[];
  workspace?: FactoryWorkspace;
  workspaceAccess?: FactoryWorkspaceAccess;
  maxRuntimeSeconds?: number;
  maxRetries?: number;
  scheduledAt?: number;
  summary?: string;
  /** Owned by Factory's evidence writers; raw metadata patches cannot add entries. */
  evidence?: FactoryResultEvidence[];
  createdCardIds?: string[];
  dispatchCount?: number;
  lastDispatchAt?: number;
  launch?: FactoryLaunchState;
};

export type FactoryBoardMetadata = {
  id: string;
  kind?: "cards" | "sessions";
  sessions?: FactorySessionsBoardSpec;
  name?: string;
  description?: string;
  icon?: string;
  color?: string;
  automationJobId?: string;
  defaultWorkspace?: FactoryWorkspace;
  orchestration?: FactoryOrchestrationSettings;
  createdAt: number;
  updatedAt: number;
  archivedAt?: number;
};

export type FactoryBoardSummary = Omit<FactoryBoardMetadata, "createdAt" | "updatedAt"> & {
  total: number;
  active: number;
  archived: number;
  byStatus: Partial<Record<FactoryStatus, number>>;
  updatedAt?: number;
};

export type FactoryOrchestrationSettings = {
  autoDecompose?: boolean;
  autoDecomposePerDispatch?: number;
  /** Running or claimed cards one owner may hold while starting a card on this board. Default 1. */
  maxActivePerOwner?: number;
  defaultAssignee?: string;
  orchestratorProfile?: string;
};

export type FactoryNotificationSubscription = {
  id: string;
  boardId: string;
  cardId?: string;
  sessionKey?: string;
  runId?: string;
  target?: string;
  eventKinds?: FactoryNotificationKind[];
  lastEventAt?: number;
  lastEventId?: string;
  lastEventSequence?: number;
  deliveredEventIds?: string[];
  createdAt: number;
  updatedAt: number;
};

export type FactoryMetadata = {
  attempts?: FactoryRunAttempt[];
  comments?: FactoryComment[];
  links?: FactoryLink[];
  proof?: FactoryProof[];
  artifacts?: FactoryArtifact[];
  attachments?: FactoryAttachment[];
  workerLogs?: FactoryWorkerLog[];
  workerProtocol?: FactoryWorkerProtocol;
  automation?: FactoryAutomation;
  claim?: FactoryClaim;
  diagnostics?: FactoryDiagnostic[];
  notifications?: FactoryNotification[];
  templateId?: FactoryTemplateId;
  archivedAt?: number;
  stale?: FactoryStaleState;
  lifecycleStatusSourceUpdatedAt?: number;
  failureCount?: number;
  delivery?: FactoryDeliverySummary;
  /**
   * Native fields carried through unchanged when a non-Workboard store backs the
   * presentation, so nothing is lost to the column vocabulary mapping.
   */
  tickets?: {
    status: string;
    type: string;
    parentId?: string;
    boardId?: string;
    sessionKey?: string;
    /** Absolute directory the work belongs to, from the ticket's metadata. */
    workdir?: string;
    /** Absolute primary Git checkout selected for this ticket. */
    repository?: string;
    /** Absolute git worktree the ticket wants its work in, when declared. */
    worktree?: string;
    /** Branch recorded for that worktree; reported, never checked out. */
    worktreeBranch?: string;
    /** Per-ticket intent to request an OpenClaw-managed checkout. */
    worktreeMode?: "managed" | "none";
    integrationChoice?: "merge" | "pull_request" | "none";
    integrationChoiceError?: string;
    /** Per-ticket task-result verification override; absent inherits defaults. */
    requireVerification?: boolean;
    /** Per-ticket Git integration override; absent inherits defaults. */
    requireIntegration?: boolean;
    /** Optional managed checkout base ref and name prefix. */
    worktreeBaseRef?: string;
    worktreeName?: string;
    /** Exclude this ticket from automatic scheduling. */
    manualOnly?: boolean;
    /** Scheduler ownership token, from the ticket's metadata. */
    schedulerToken?: string;
    closedAt?: number;
    dependencies?: readonly { type: string; issueId: string; dependsOnId: string }[];
    dependencyCount: number;
    dependentCount: number;
    commentCount: number;
  };
};

export type FactoryCard = {
  id: string;
  title: string;
  notes?: string;
  status: FactoryStatus;
  priority: FactoryPriority;
  /** Native priority value when the source is numeric (Factory is 0..4, 0 highest). */
  priorityValue?: number;
  labels: string[];
  agentId?: string;
  sessionKey?: string;
  runId?: string;
  sourceUrl?: string;
  execution?: FactoryExecution;
  position: number;
  createdAt: number;
  updatedAt: number;
  startedAt?: number;
  completedAt?: number;
  events?: FactoryEvent[];
  metadata?: FactoryMetadata;
};

export type FactoryCardCursor = {
  position: number;
  createdAt: number;
  id: string;
};

export type FactoryListResult = {
  cards: FactoryCard[];
  statuses: readonly FactoryStatus[];
  nextCursor?: FactoryCardCursor;
};
export {
  createDefaultFactorySessionsBoardSpec,
  normalizeFactorySessionsBoardSpec,
  patchFactorySessionsBoardSpec,
} from "./sessions-board.js";
export type {
  FactorySessionFacts,
  FactorySessionPlacement,
  FactorySessionsBoard,
  FactorySessionsBoardRead,
  FactorySessionsBoardRevision,
  FactorySessionsBoardSpec,
  FactorySessionsBoardView,
  FactorySessionsColumn,
  FactorySessionsColumnMatch,
  FactorySessionsObserverHealth,
} from "./sessions-board.js";
