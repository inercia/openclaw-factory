import { PROMPT_TEMPLATE_KEYS, type PromptTemplateKey } from "../../../../src/shared/dashboard-prompt-keys.ts";
import type { ViewerDeliverySourceCandidate, ViewerWorkspace } from "../types.ts";

export const READ_ALIASES = {
  list: "factory.cards.list",
  get: "factory.cards.get",
  comments: "factory.cards.comments",
  children: "factory.cards.children",
  assignCascadePlan: "factory.cards.assignCascadePlan",
  defaultBoard: "factory.defaultBoard",
  refreshDiagnostics: "factory.cards.diagnostics.refresh",
  integrationPreview: "factory.cards.integrationPreview",
  deliveryStatus: "factory.cards.deliveryStatus",
  deliveryRequirements: "factory.cards.deliveryRequirements",
  deliveryRequirementsBulk: "factory.cards.deliveryRequirements.bulk",
  sourceCandidates: "factory.cards.deliverySourceCandidates",
} as const;

/** Mutations the ported menu knows about, mapped onto the authorized surface. */
export const WRITE_ALIASES = {
  runAction: "factory.cards.runAction",
  unblock: "factory.cards.unblock",
  comment: "factory.cards.comment",
  requestVerification: "factory.cards.requestVerification",
  requestReview: "factory.cards.requestReview",
  reviewDecision: "factory.cards.reviewDecision",
  requestChanges: "factory.cards.requestChanges",
  reconcilerConfirm: "factory.cards.reconcilerConfirm",
  deliveryRecover: "factory.cards.deliveryRecover",
  recoverIntegration: "factory.cards.recoverIntegration",
  start: "factory.cards.start",
  resume: "factory.cards.resume",
  discuss: "factory.cards.discuss",
  create: "factory.cards.create",
  move: "factory.cards.move",
  archive: "factory.cards.archive",
  delete: "factory.cards.delete",
  update: "factory.cards.update",
  dependencyAdd: "factory.cards.dependency.add",
  dependencyRemove: "factory.cards.dependency.remove",
  assignCascade: "factory.cards.assignCascade",
  integrate: "factory.cards.integrate",
  recordIntegration: "factory.cards.recordIntegration",
  land: "factory.cards.land",
  boardUpsert: "factory.boards.upsert",
  boardDelete: "factory.boards.delete",
} as const;

/** Presentation priority back to the numeric store value (0 highest). */
export const PRIORITY_TO_NUMBER: Readonly<Record<string, number>> = {
  urgent: 0,
  high: 1,
  normal: 2,
  low: 3,
};

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/** An operator-selected source worktree; forwarded verbatim and re-verified host-side. */
export function sourceOverrideOf(params: unknown): Record<string, unknown> | undefined {
  return asRecord(asRecord(params)?.sourceOverride);
}

/**
 * Recovery candidates are suggestions only. Drop any entry the dialog could not
 * act on, so a malformed row never becomes a selectable merge source.
 */
export function deliverySourceCandidates(value: unknown): ViewerDeliverySourceCandidate[] {
  const list = asRecord(value)?.candidates;
  if (!Array.isArray(list)) return [];
  const candidates: ViewerDeliverySourceCandidate[] = [];
  for (const entry of list) {
    const record = asRecord(entry);
    if (!record) continue;
    const worktreePath = typeof record.worktreePath === "string" ? record.worktreePath.trim() : "";
    const branch = typeof record.branch === "string" ? record.branch.trim() : "";
    const headSha = typeof record.headSha === "string" ? record.headSha.trim().toLowerCase() : "";
    if (!worktreePath || !branch || !/^[0-9a-f]{7,64}$/.test(headSha)) continue;
    candidates.push({ worktreePath, branch, headSha, dirty: record.dirty === true });
  }
  return candidates;
}

export function publishedReadinessReceipt(value: unknown) {
  const readiness = asRecord(value);
  const request = asRecord(readiness?.request);
  const receipt = asRecord(request?.receipt);
  if (
    request?.kind !== "observed" || receipt?.status !== "published" ||
    typeof receipt.requestId !== "string" || typeof receipt.url !== "string" ||
    typeof receipt.repository !== "string" || typeof receipt.branch !== "string" ||
    typeof receipt.headCommit !== "string"
  ) return undefined;
  return {
    requestId: receipt.requestId,
    url: receipt.url,
    repository: receipt.repository,
    branch: receipt.branch,
    headCommit: receipt.headCommit,
  };
}

export function repositoryIdentity(value: string): string {
  const normalized = value.trim()
    .replace(/^https?:\/\/github\.com\//, "")
    .replace(/^git@github\.com:/, "")
    .replace(/\.git$/, "");
  return normalized.startsWith("github.com/") ? normalized : `github.com/${normalized}`;
}

export function publicationWorkspace(value: unknown): string | undefined {
  const result = asRecord(value);
  const session = asRecord(result?.session);
  for (const candidate of [session?.sessionRoot, session?.spawnedCwd]) {
    if (typeof candidate === "string" && candidate.startsWith("/")) return candidate;
  }
  return undefined;
}

/** Missing or malformed config is `off`: never create checkouts by accident. */
/**
 * The gateway's workspace entries as the viewer can use them (ob-gqo.4). An
 * entry without an id is not a store and is dropped; display fields are
 * optional and never invented here.
 */
/** Per-dashboard prompts a store overrides, as the gateway reports them. */
export function parseWorkspaceDashboard(
  value: unknown,
): ViewerWorkspace["dashboard"] | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const promptsRecord =
    typeof record.prompts === "object" && record.prompts !== null
      ? (record.prompts as Record<string, unknown>)
      : undefined;
  const actions = Array.isArray(promptsRecord?.actions)
    ? promptsRecord.actions.flatMap((entry) => {
        if (typeof entry !== "object" || entry === null) return [];
        const action = entry as Record<string, unknown>;
        if (typeof action.title !== "string" || typeof action.text !== "string") return [];
        return [{
          title: action.title,
          text: action.text,
          confirm: action.confirm === true,
          ...(typeof action.icon === "string" ? { icon: action.icon } : {}),
        }];
      })
    : undefined;
  const promptTemplates = Object.fromEntries(
    PROMPT_TEMPLATE_KEYS.flatMap((key) =>
      typeof promptsRecord?.[key] === "string" ? [[key, promptsRecord[key]]] : [],
    ),
  ) as Partial<Record<PromptTemplateKey, string>>;
  const prompts = promptsRecord
    ? {
        ...promptTemplates,
        ...(actions ? { actions } : {}),
      }
    : undefined;
  const sourcesRecord =
    typeof record.sources === "object" && record.sources !== null
      ? (record.sources as Record<string, unknown>)
      : undefined;
  const sources = sourcesRecord
    ? Object.fromEntries(
        Object.entries(sourcesRecord).filter(
          (entry): entry is [string, "store" | "plugin" | "default"] =>
            entry[1] === "store" || entry[1] === "plugin" || entry[1] === "default",
        ),
      )
    : undefined;
  const diagnostics = Array.isArray(record.diagnostics)
    ? record.diagnostics.filter((item): item is string => typeof item === "string")
    : [];
  if (!prompts && !sources && !diagnostics.length) return undefined;
  return {
    ...(prompts && Object.keys(prompts).length ? { prompts } : {}),
    ...(sources && Object.keys(sources).length ? { sources } : {}),
    ...(diagnostics.length ? { diagnostics } : {}),
  };
}

export function normalizeWorkspaces(value: unknown): ViewerWorkspace[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const list: ViewerWorkspace[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    const id = typeof record.id === "string" ? record.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const text = (key: string): string | undefined => {
      const raw = record[key];
      const trimmed = typeof raw === "string" ? raw.trim() : "";
      return trimmed || undefined;
    };
    const name = text("name");
    const icon = text("icon");
    const description = text("description");
    const columns = record.columns as Record<string, unknown> | undefined;
    const overridesRecord = record.overrides as Record<string, unknown> | undefined;
    const overrides =
      overridesRecord && typeof overridesRecord === "object"
        ? {
            name: overridesRecord.name === true,
            icon: overridesRecord.icon === true,
            description: overridesRecord.description === true,
            hideEmpty: overridesRecord.hideEmpty === true,
            autoCollapseEmpty: overridesRecord.autoCollapseEmpty === true,
          }
        : undefined;
    const diagnostics = Array.isArray(record.diagnostics)
      ? record.diagnostics.filter((item): item is string => typeof item === "string")
      : [];
    const availability = record.availability === "available" || record.availability === "unavailable"
      ? record.availability
      : undefined;
    const availabilityErrorRecord = asRecord(record.availabilityError);
    const availabilityError = availabilityErrorRecord &&
      typeof availabilityErrorRecord.code === "string" &&
      typeof availabilityErrorRecord.message === "string"
      ? {
          code: availabilityErrorRecord.code,
          message: availabilityErrorRecord.message,
        }
      : undefined;
    const dashboard = parseWorkspaceDashboard(record.dashboard);
    list.push({
      id,
      ...(availability ? { availability } : {}),
      ...(availabilityError ? { availabilityError } : {}),
      ...(name ? { name } : {}),
      ...(icon ? { icon } : {}),
      ...(description ? { description } : {}),
      ...(columns && typeof columns === "object"
        ? {
            columns: {
              hideEmpty: columns.hideEmpty !== false,
              autoCollapseEmpty: columns.autoCollapseEmpty === true,
            },
          }
        : {}),
      ...(overrides ? { overrides } : {}),
      ...(diagnostics.length ? { diagnostics } : {}),
      ...(dashboard ? { dashboard } : {}),
    });
  }
  return list;
}

/**
 * ticket: the working directory a ticket declares travels with every session this
 * transport creates for it. A ticket without one keeps the agent default, which is
 * why the field is omitted instead of being sent empty (ob-tj6.29).
 */
export function isAssigneeMismatch(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /assignee mismatch/i.test(message);
}
