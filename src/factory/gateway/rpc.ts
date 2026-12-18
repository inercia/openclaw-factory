import type { FactoryViewerAuthorizer, FactoryViewerRequest, FactoryViewerCaller } from "./contracts.ts";

export const READ_SCOPE = "operator.read";
export const WRITE_SCOPE = "operator.write";
export const ADMIN_SCOPE = "operator.admin";

export const METHODS = {
  workspaces: "factory.viewer.workspaces.list",
  startupPreflight: "factory.viewer.startup.preflight",
  readPathStats: "factory.viewer.readPath.stats",
  boards: "factory.viewer.boards.list",
  snapshot: "factory.viewer.snapshot.read",
  issue: "factory.viewer.issues.read",
  resolveIssueLinks: "factory.viewer.issues.resolveLinks",
  comments: "factory.viewer.issues.comments",
  children: "factory.viewer.issues.children",
  assignCascadePlan: "factory.viewer.issues.assignCascadePlan",
  refresh: "factory.viewer.snapshot.refresh",
  schedulerOrders: "factory.viewer.scheduler.orders",
  schedulerStatus: "factory.scheduler.status",
  schedulerStart: "factory.scheduler.start",
  schedulerPause: "factory.scheduler.pause",
  schedulerLaunchConfirm: "factory.scheduler.launch.confirm",
  schedulerScanReport: "factory.scheduler.scan.report",
  schedulerAutomationCheck: "factory.scheduler.automation.check",
  worktrees: "factory.viewer.worktrees.inspect",
  worktreeSource: "factory.viewer.worktrees.source",
  worktreePreflight: "factory.viewer.worktrees.preflight",
  repositories: "factory.viewer.repositories.list",
  deliverySetup: "factory.viewer.delivery.read",
  deliveryStatus: "factory.viewer.delivery.status",
  deliveryRequirements: "factory.viewer.delivery.requirements",
  deliveryRequirementsBulk: "factory.viewer.delivery.requirements.bulk",
  deliverySourceCandidates: "factory.viewer.delivery.sourceCandidates",
  integrationPreview: "factory.viewer.delivery.integration.preview",
  writeStatus: "factory.write.issue.status",
  writeCreate: "factory.write.issue.create",
  writeAssign: "factory.write.issue.assign",
  writeAssignCascade: "factory.write.issue.assignCascade",
  writeUpdate: "factory.write.issue.update",
  writeComment: "factory.write.issue.comment",
  writeDependencyAdd: "factory.write.issue.dependency.add",
  writeDependencyRemove: "factory.write.issue.dependency.remove",
  writeScheduler: "factory.write.issue.scheduler",
  sessionClaim: "factory.write.session.claim",
  writeIntegration: "factory.write.delivery.integration",
  writeReview: "factory.write.delivery.review",
  writeRecovery: "factory.write.delivery.recovery",
  writeDeliveryRecover: "factory.write.delivery.recover",
  writePublication: "factory.write.delivery.publication",
  writeReconcilerConfirm: "factory.write.delivery.reconciler.confirm",
  phaseDispatch: "factory.write.ticket.phaseDispatch",
  writeDeliverySetup: "factory.write.delivery.save",
  writeDelete: "factory.write.issue.delete",
  writeStore: "factory.write.store.update",
  dashboardSettings: "factory.viewer.dashboard.read",
  writeDashboardSettings: "factory.write.dashboard.update",
  boardUpsert: "factory.boards.upsert",
  boardDelete: "factory.boards.delete",
  storeCandidates: "factory.stores.candidates.list",
  storeAdopt: "factory.stores.adopt",
  storeIgnore: "factory.stores.ignore",
  storeForget: "factory.stores.forget",
  storeBootstrap: "factory.stores.bootstrap",
} as const;

const WORKSPACE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const ISSUE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function hasWriteScope(caller: FactoryViewerCaller): boolean {
  return caller.scopes.includes(WRITE_SCOPE) || caller.scopes.includes(ADMIN_SCOPE);
}

export class ViewerFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    /** Stable blocker code when a refusal is itself actionable delivery state. */
    readonly blockerCode?: string,
  ) {
    super(message);
    this.name = "ViewerFailure";
  }
}

export function publicFailure(error: unknown): { code: string; message: string } {
  if (error instanceof ViewerFailure) return { code: error.code, message: error.message };
  if (isRecord(error) && (error.code === "queue_full" || error.code === "queue_timeout")) {
    return { code: "BUSY", message: "The board is busy; retrying" };
  }
  if (isRecord(error) && error.code === "unknown_workspace") {
    return { code: "NOT_FOUND", message: "Unknown workspace" };
  }
  return { code: "UNAVAILABLE", message: "The board is temporarily unavailable" };
}

export function fail(
  request: FactoryViewerRequest,
  code: string,
  message: string,
): void {
  request.respond(false, undefined, { code, message });
}

export function callerOf(
  request: FactoryViewerRequest,
  authority?: FactoryViewerCaller["authority"],
): FactoryViewerCaller {
  const scopes = request.client?.connect?.scopes;
  return {
    scopes: Array.isArray(scopes) ? scopes.filter((s): s is string => typeof s === "string") : [],
    ...(authority ? { authority } : {}),
  };
}

export function hasReadScope(caller: FactoryViewerCaller): boolean {
  return caller.scopes.includes(READ_SCOPE) || caller.scopes.includes(ADMIN_SCOPE);
}

export async function assertAllowed(
  authorizer: FactoryViewerAuthorizer,
  caller: FactoryViewerCaller,
  workspaceId: string,
): Promise<void> {
  const allowed = await authorizer.allowedWorkspaces(caller);
  if (!allowed.includes(workspaceId)) {
    throw new ViewerFailure("FORBIDDEN", "Workspace is not authorized for this caller");
  }
}

export function subscriberOf(caller: FactoryViewerCaller): string {
  return `gateway:${caller.scopes.join(",")}`;
}

export function readParams(value: unknown): Record<string, unknown> {
  if (value === undefined) return {};
  if (!isRecord(value)) {
    throw new ViewerFailure("INVALID_REQUEST", "Parameters must be an object");
  }
  return value;
}

const STORE_CONTROL_KEYS = new Set([
  "root",
  "path",
  "directory",
  "executable",
  "bin",
  "command",
  "args",
  "flags",
  "actor",
  "metadata",
  "factoryDir",
  "database",
  "db",
  "global",
]);

export function assertKeys(params: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(params)) {
    if (STORE_CONTROL_KEYS.has(key)) {
      throw new ViewerFailure("INVALID_REQUEST", `Parameter "${key}" is not accepted`);
    }
    if (!allowed.includes(key)) {
      throw new ViewerFailure("INVALID_REQUEST", `Unknown parameter "${key}"`);
    }
  }
}

export function readWorkspaceId(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  if (typeof value !== "string" || !WORKSPACE_ID.test(value)) {
    throw new ViewerFailure("INVALID_REQUEST", `${key} must be a configured workspace ID`);
  }
  return value;
}

export function readIssueId(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  if (typeof value !== "string" || !ISSUE_ID.test(value)) {
    throw new ViewerFailure("INVALID_REQUEST", `${key} is not a valid issue ID`);
  }
  return value;
}

/**
 * The caller may narrow the cascade bounds for one request; the cascade module
 * clamps them to its hard limits, so a caller can never widen them.
 */

export function optionalString(params: Record<string, unknown>, key: string): string | undefined {
  const value = params[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value) {
    throw new ViewerFailure("INVALID_REQUEST", `${key} must be a nonempty string`);
  }
  return value;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function mapWriteFailure(error: { code: string; message: string }): never {
  // Queue saturation is refused before the command runs: the change was not
  // applied and retrying it cannot duplicate anything.
  if (error.code === "queue_full" || error.code === "queue_timeout") {
    throw new ViewerFailure(
      "BUSY",
      "The store is busy; the change was not applied. Retry in a moment.",
    );
  }
  const code =
    error.code === "conflict" || error.code === "claim_held"
      ? "CONFLICT"
      : error.code === "invalid_request"
        ? "INVALID_REQUEST"
        : error.code === "unknown_workspace"
          ? "NOT_FOUND"
          : "UNAVAILABLE";
  throw new ViewerFailure(code, error.message);
}
