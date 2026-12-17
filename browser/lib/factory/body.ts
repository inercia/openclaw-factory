/**
 * The ticket body: description, acceptance criteria and relations.
 *
 * Read once per open ticket through the same transport alias the drawer uses
 * (`factory.cards.get`, which maps to `factory.viewer.issues.read`). The list payload
 * deliberately does not carry bodies, so this keeps the board cheap and the
 * benchmarks unchanged.
 *
 * The shape is validated here and every value stays text: nothing from the store
 * is ever interpreted as markup.
 */

import type { ViewerRow } from "./types.ts";

export interface TicketRelation {
  readonly id: string;
  readonly title: string;
  /**
   * Dependency type decoded from `bd show` (`dependency_type`). Absent when the
   * store did not report it or the value is not text: the row then shows an
   * unknown relation rather than a guessed kind.
   */
  readonly dependencyType?: string;
}

/** One child of an epic: enough to show the breakdown and open the child. */
export interface TicketChild {
  readonly id: string;
  readonly title: string;
  /** Raw store status; the adapter decides whether it can be presented. */
  readonly status: string;
  readonly issueType: string;
  readonly priority: number;
}

export interface TicketComment {
  readonly id: string;
  readonly text: string;
  readonly createdAt: string;
  readonly author?: string;
}

export interface TicketBody {
  readonly description?: string;
  readonly acceptanceCriteria?: string;
  /** Native notes; the write surface can only append, never replace. */
  readonly notes?: string;
  readonly related: readonly TicketRelation[];
  readonly delivery?: import("../../../src/shared/contracts.ts").FactoryDeliverySummary;
}

/** The breakdown, loaded separately and only for epics (ob-nbd.3). */
export interface TicketChildren {
  readonly children: readonly TicketChild[];
  /**
   * Set when the breakdown could not be read. An epic without children and an
   * epic whose children the store refused both arrive as no rows, so the drawer
   * needs this to tell "leaf" from "unknown" (ob-3i5.41).
   */
  readonly childrenError?: TicketChildrenError;
}

/** Comments, loaded when the activity or progress surface asks. */
export interface TicketComments {
  /** Newest first; the server bounds the list and the text length. */
  readonly comments: readonly TicketComment[];
  readonly commentsError?: TicketChildrenError;
}

export interface TicketChildrenError {
  readonly code: string;
  readonly message?: string;
}

export interface TicketBodyClient {
  request(method: string, params?: unknown): Promise<unknown>;
  /** Active store identity for browser caches that outlive one board read. */
  workspaceId?(): string | undefined;
}

/** The one read both helpers below use; the drawer and a link share it. */
const ISSUE_READ = "factory.cards.get";
const COMMENTS_READ = "factory.cards.comments";
const CHILDREN_READ = "factory.cards.children";

function asText(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function asComments(value: unknown): TicketComment[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (entry): entry is TicketComment =>
      typeof entry === "object" &&
      entry !== null &&
      typeof (entry as TicketComment).id === "string" &&
      typeof (entry as TicketComment).text === "string" &&
      typeof (entry as TicketComment).createdAt === "string" &&
      ((entry as TicketComment).author === undefined ||
        typeof (entry as TicketComment).author === "string"),
  );
}

function asChildren(value: unknown): TicketChild[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (entry): entry is TicketChild =>
      typeof entry === "object" &&
      entry !== null &&
      typeof (entry as TicketChild).id === "string" &&
      typeof (entry as TicketChild).title === "string" &&
      typeof (entry as TicketChild).status === "string" &&
      (entry as TicketChild).status !== "" &&
      typeof (entry as TicketChild).issueType === "string" &&
      typeof (entry as TicketChild).priority === "number" &&
      (entry as TicketChild).priority >= 0 &&
      (entry as TicketChild).priority <= 4,
  );
}

function asRelations(value: unknown): TicketRelation[] {
  if (!Array.isArray(value)) return [];
  const relations: TicketRelation[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) continue;
    const relation = entry as TicketRelation;
    if (typeof relation.id !== "string" || typeof relation.title !== "string") continue;
    relations.push({
      id: relation.id,
      title: relation.title,
      // A missing kind is unknown. A non-text kind is unknown too: keep the row,
      // drop the malformed value instead of rendering it as a specific kind.
      ...(typeof relation.dependencyType === "string" && relation.dependencyType
        ? { dependencyType: relation.dependencyType }
        : {}),
    });
  }
  return relations;
}

/**
 * Resolves one ticket body. Rejects when the payload is not an issue envelope, so
 * the caller can show a retry instead of pretending the ticket is empty.
 */
export async function fetchTicketBody(
  client: TicketBodyClient,
  issueId: string,
): Promise<TicketBody> {
  const payload = (await client.request(ISSUE_READ, { issueId })) as
    | { issue?: Record<string, unknown> }
    | undefined;
  const issue = payload?.issue;
  if (!issue || typeof issue !== "object") {
    throw Object.assign(new Error("The ticket body could not be read"), {
      code: "INVALID_OUTPUT",
    });
  }
  return {
    ...(asText(issue.description) ? { description: asText(issue.description) } : {}),
    ...(asText(issue.acceptanceCriteria)
      ? { acceptanceCriteria: asText(issue.acceptanceCriteria) }
      : {}),
    ...(asText(issue.notes) ? { notes: asText(issue.notes) } : {}),
    related: asRelations(issue.related),
    ...(isDeliverySummary(issue.delivery) ? { delivery: issue.delivery } : {}),
  };
}

/** Comments for one ticket; a failed read is a section error, not a body error. */
export async function fetchTicketComments(
  client: TicketBodyClient,
  issueId: string,
): Promise<TicketComments> {
  const payload = (await client.request(COMMENTS_READ, { issueId })) as
    | { comments?: unknown; commentsError?: unknown }
    | undefined;
  return {
    comments: asComments(payload?.comments),
    ...(asChildrenError(payload?.commentsError)
      ? { commentsError: asChildrenError(payload?.commentsError) }
      : {}),
  };
}

/**
 * Identity of the comments thread the snapshot describes. A ticket keeps one
 * comments read per version: the snapshot republishes on every board refresh,
 * but its `updatedAt` and `commentCount` stay put until the thread changes.
 */
export function ticketCommentsVersion(card: {
  readonly updatedAt?: number;
  readonly metadata?: { readonly tickets?: { readonly commentCount?: number } };
}): string {
  const count = card.metadata?.tickets?.commentCount;
  return `${card.updatedAt ?? 0}:${typeof count === "number" ? count : ""}`;
}

/** The read key shared by every surface: the snapshot version plus a manual reload. */
export function ticketCommentsReadKey(
  card: {
    readonly updatedAt?: number;
    readonly metadata?: { readonly tickets?: { readonly commentCount?: number } };
  },
  reload: number,
): string {
  return `${ticketCommentsVersion(card)}#${reload}`;
}

/**
 * One comments read per client, ticket and version (ob-3i5.195).
 *
 * Several action surfaces render the same ticket at once: the drawer, its
 * session heading and the card menu. Each used to read the thread for itself on
 * every snapshot publish, so an idle drawer kept the shared bd queue busy. The
 * resolved read is kept per version, so a republish of the same ticket costs
 * nothing and concurrent surfaces share one store read; a new version (a
 * comment, an edit) or an explicit reload reads again. A failed read is not
 * kept: the next ask retries instead of pinning the error.
 */
export function readTicketComments(
  client: TicketBodyClient,
  issueId: string,
  version: string,
): Promise<TicketComments> {
  let reads = commentsReads.get(client);
  if (!reads) {
    reads = new Map();
    commentsReads.set(client, reads);
  }
  // Ticket ids and comment versions are store-local. The transport is mounted
  // once while the viewer switches stores, so id/version alone would reuse a
  // colliding ticket's comments from the store that was active previously.
  const identity = `${client.workspaceId?.() ?? ""}\u0000${issueId}`;
  const current = reads.get(identity);
  if (current?.version === version) return current.promise;
  const entry = { version, promise: fetchTicketComments(client, issueId) };
  reads.set(identity, entry);
  void entry.promise.catch(() => {
    if (reads.get(identity) === entry) reads.delete(identity);
  });
  return entry.promise;
}

interface CommentsRead {
  readonly version: string;
  readonly promise: Promise<TicketComments>;
}

/** Per client, the last read of each ticket, tagged with its version. */
const commentsReads = new WeakMap<TicketBodyClient, Map<string, CommentsRead>>();

/** Epic breakdown for one ticket; a failed read is a section error. */
export async function fetchTicketChildren(
  client: TicketBodyClient,
  issueId: string,
): Promise<TicketChildren> {
  const payload = (await client.request(CHILDREN_READ, { issueId })) as
    | { children?: unknown; childrenError?: unknown }
    | undefined;
  return {
    children: asChildren(payload?.children),
    ...(asChildrenError(payload?.childrenError)
      ? { childrenError: asChildrenError(payload?.childrenError) }
      : {}),
  };
}

function asChildrenError(value: unknown): TicketChildrenError | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const entry = value as Record<string, unknown>;
  const code = asText(entry.code);
  if (!code) return undefined;
  const message = asText(entry.message);
  return { code, ...(message ? { message } : {}) };
}

/**
 * One ticket as the board read would describe it (ob-3i5.40).
 *
 * A link inside the drawer can point at a ticket the snapshot does not carry: the
 * relations of a ticket name factory from other boards, and the parent of a child
 * often lives above the current board. Opening it needs a card, and guessing the
 * status or priority of a ticket would put a wrong column and colour on screen, so
 * the link asks the store for the real row instead. The same request the drawer
 * body uses answers it; only the fields the read surface guarantees are kept.
 */
export async function fetchTicketRow(
  client: TicketBodyClient,
  issueId: string,
): Promise<ViewerRow> {
  const payload = (await client.request(ISSUE_READ, { issueId })) as
    | { issue?: unknown }
    | undefined;
  const row = toViewerRow(payload?.issue);
  if (!row) {
    throw Object.assign(new Error("The ticket could not be read"), {
      code: "INVALID_OUTPUT",
    });
  }
  return row;
}

function toViewerRow(value: unknown): ViewerRow | null {
  if (typeof value !== "object" || value === null) return null;
  const row = value as Record<string, unknown>;
  const id = asText(row.id)?.trim();
  const title = asText(row.title)?.trim();
  const status = asText(row.status);
  if (!id || !title || !status) return null;
  const priority = row.priority;
  if (typeof priority !== "number" || !Number.isInteger(priority)) return null;
  if (priority < 0 || priority > 4) return null;
  return {
    id,
    title,
    issueType: asText(row.issueType) ?? "task",
    status,
    priority,
    labels: Array.isArray(row.labels)
      ? row.labels.filter((label): label is string => typeof label === "string")
      : [],
    ...(asText(row.assignee) ? { assignee: asText(row.assignee) } : {}),
    ...(asText(row.sessionKey) ? { sessionKey: asText(row.sessionKey) } : {}),
    ...(asText(row.workdir) ? { workdir: asText(row.workdir) } : {}),
    ...(asText(row.repository) ? { repository: asText(row.repository) } : {}),
    ...(asText(row.worktree) ? { worktree: asText(row.worktree) } : {}),
    ...(asText(row.worktreeBranch) ? { worktreeBranch: asText(row.worktreeBranch) } : {}),
    ...(asText(row.worktreeMode) === "managed" || asText(row.worktreeMode) === "none"
      ? { worktreeMode: asText(row.worktreeMode) as "managed" | "none" }
      : {}),
    ...(asText(row.worktreeBaseRef) ? { worktreeBaseRef: asText(row.worktreeBaseRef) } : {}),
    ...(asText(row.worktreeName) ? { worktreeName: asText(row.worktreeName) } : {}),
    ...(row.manualOnly === true ? { manualOnly: true } : {}),
    ...(row.requireVerification === true || row.requireVerification === false
      ? { requireVerification: row.requireVerification }
      : {}),
    ...(row.requireIntegration === true || row.requireIntegration === false
      ? { requireIntegration: row.requireIntegration }
      : {}),
    ...(["merge", "pull_request", "none"].includes(String(row.integrationOverride))
      ? { integrationOverride: row.integrationOverride as "merge" | "pull_request" | "none" }
      : {}),
    ...(asText(row.schedulerToken) ? { schedulerToken: asText(row.schedulerToken) } : {}),
    ...(asText(row.dispatchLedger) ? { dispatchLedger: asText(row.dispatchLedger) } : {}),
    ...(isDeliverySummary(row.delivery) ? { delivery: row.delivery } : {}),
    ...(asText(row.parentId) ? { parentId: asText(row.parentId) } : {}),
    dependencyCount: countOrZero(row.dependencyCount),
    dependentCount: countOrZero(row.dependentCount),
    commentCount: countOrZero(row.commentCount),
    createdAt: asText(row.createdAt) ?? "",
    updatedAt: asText(row.updatedAt) ?? "",
  };
}

function countOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function isDeliverySummary(
  value: unknown,
): value is import("../../../src/shared/contracts.ts").FactoryDeliverySummary {
  return (
    typeof value === "object" &&
    value !== null &&
    ["absent", "valid", "invalid", "unsupported_version"].includes(
      String((value as Record<string, unknown>).status),
    )
  );
}

/**
 * A failed breakdown must not erase the children already on screen (ob-3i5.41).
 *
 * The read that fails carries no rows, so replacing the body wholesale would make
 * a transient failure look like an epic that lost its children. The rows from the
 * previous read stay, next to the error and its retry, until a read answers.
 */
export function keepKnownChildren(
  previous: TicketChildren | undefined,
  next: TicketChildren,
): TicketChildren {
  if (!previous?.children.length) return next;
  if (!next.childrenError || next.children.length) return next;
  return { ...next, children: previous.children };
}

/**
 * Whether two reads show the same ticket content. Background refreshes run often,
 * and replacing state with an equal value costs a render and can move the reader
 * (ob-3i5.21). Values are compared field by field: object identity is not a
 * signal that anything changed.
 */
export function sameTicketBody(
  left: TicketBody | undefined,
  right: TicketBody | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  if (left.description !== right.description) return false;
  if (left.acceptanceCriteria !== right.acceptanceCriteria) return false;
  if (left.notes !== right.notes) return false;
  if (JSON.stringify(left.delivery) !== JSON.stringify(right.delivery)) return false;
  if (!sameRelations(left.related, right.related)) return false;
  return true;
}

export function sameTicketComments(
  left: TicketComments | undefined,
  right: TicketComments | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  if (left.commentsError?.code !== right.commentsError?.code) return false;
  if (left.comments.length !== right.comments.length) return false;
  return left.comments.every((comment, index) => {
    const other = right.comments[index];
    return (
      other !== undefined &&
      comment.id === other.id &&
      comment.text === other.text &&
      comment.createdAt === other.createdAt &&
      comment.author === other.author
    );
  });
}

export function sameTicketChildren(
  left: TicketChildren | undefined,
  right: TicketChildren | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  if (left.childrenError?.code !== right.childrenError?.code) return false;
  return sameChildren(left.children, right.children);
}

function sameRelations(left: readonly TicketRelation[], right: readonly TicketRelation[]): boolean {
  return (
    left.length === right.length &&
    left.every(
      (entry, index) =>
        entry.id === right[index]?.id &&
        entry.title === right[index]?.title &&
        entry.dependencyType === right[index]?.dependencyType,
    )
  );
}

function sameChildren(left: readonly TicketChild[], right: readonly TicketChild[]): boolean {
  return (
    left.length === right.length &&
    left.every(
      (entry, index) =>
        entry.id === right[index]?.id &&
        entry.title === right[index]?.title &&
        entry.status === right[index]?.status &&
        entry.issueType === right[index]?.issueType &&
        entry.priority === right[index]?.priority,
    )
  );
}
