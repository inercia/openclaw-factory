/**
 * Durable write-ahead outbox for the authorized write surface.
 *
 * Off by default: it exists only when the operator configures
 * `writes.outboxFile`. The outbox does not delay or hide a write: every write is
 * still applied through the repository and the UI still shows pending until bd
 * answers. Its job is the window a crash would otherwise lose or duplicate:
 *
 *   1. append an `intent` record and fsync it;
 *   2. run the write through the underlying repository;
 *   3. append `confirmed` (or `rejected`/`reconcile`) and fsync it.
 *
 * On startup, intents without a terminal record are verified against the store
 * before anything is retried. A write that already landed is marked confirmed;
 * one that did not is replayed from its preconditions; an ambiguous state is
 * left as `reconcile` and never overwritten blindly.
 *
 * Only operations whose outcome can be verified are recorded: status, assign,
 * update and comment. Creates (the id is assigned by bd), deletes (destructive),
 * starts and scheduler actions are not replayable and pass straight through.
 */

import { createHash, randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync, fsyncSync } from "node:fs";
import { open, rename, stat } from "node:fs/promises";
import { dirname } from "node:path";

import type { DeliveryCacheState, FactoryRepository } from "./repository.ts";
import type { FactoryReadResult } from "./runner.ts";
import type { FactoryWriteRequest } from "./write-commands.ts";

export type FactoryOutboxState = "intent" | "confirmed" | "rejected" | "reconcile";

export interface FactoryOutboxRecord {
  readonly v: 1;
  readonly opId: string;
  readonly state: FactoryOutboxState;
  readonly workspaceId: string;
  readonly request: FactoryWriteRequest;
  readonly payloadHash: string;
  readonly createdAt: string;
}

export interface FactoryOutboxOptions {
  /** Absolute JSONL path; its absence keeps the outbox off. */
  readonly file: string;
  readonly now?: () => number;
  /** Compact after this many terminal records; defaults to 256. */
  readonly maxEntries?: number;
  /** Compact when the WAL grows beyond this size; defaults to 1 MiB. */
  readonly maxBytes?: number;
  readonly log?: (message: string) => void;
}

const REPLAYABLE = new Set<FactoryWriteRequest["kind"]>(["status", "assign", "update", "comment"]);
const COMMENT_WINDOW_MS = 5 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 256;
const DEFAULT_MAX_BYTES = 1024 * 1024;

export class FactoryOutboxRepository implements FactoryRepository {
  readonly ready: Promise<void>;
  private readonly base: FactoryRepository;
  private readonly file: string;
  private readonly now: () => number;
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly log: (message: string) => void;
  private handle?: Awaited<ReturnType<typeof open>>;
  private terminalSinceCompact = 0;
  private closed = false;

  constructor(base: FactoryRepository, options: FactoryOutboxOptions) {
    this.base = base;
    this.file = options.file;
    this.now = options.now ?? (() => Date.now());
    this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.maxBytes = Math.max(1024, options.maxBytes ?? DEFAULT_MAX_BYTES);
    this.log = options.log ?? (() => undefined);
    this.ready = this.replay();
  }

  read<T = unknown>(
    workspaceId: string,
    request: Parameters<FactoryRepository["read"]>[1],
  ): Promise<FactoryReadResult<T>> {
    return this.base.read<T>(workspaceId, request);
  }

  readFresh<T = unknown>(
    workspaceId: string,
    request: Parameters<FactoryRepository["read"]>[1],
  ): Promise<FactoryReadResult<T>> {
    return this.base.readFresh<T>(workspaceId, request);
  }

  createDeliveryRecovery(input: Parameters<FactoryRepository["createDeliveryRecovery"]>[0]) {
    return this.base.createDeliveryRecovery(input);
  }

  cleanupDeliveryRecovery(input: Parameters<FactoryRepository["cleanupDeliveryRecovery"]>[0]) {
    return this.base.cleanupDeliveryRecovery(input);
  }

  body(workspaceId: string, issueId: string) {
    return this.base.body(workspaceId, issueId);
  }

  comments(workspaceId: string, issueId: string) {
    return this.base.comments(workspaceId, issueId);
  }

  children(workspaceId: string, issueId: string) {
    return this.base.children(workspaceId, issueId);
  }

  delivery<T>(
    workspaceId: string,
    issueId: string,
    part: string,
    load: () => Promise<T>,
    externalKey: (value: T) => string,
    options?: Parameters<FactoryRepository["delivery"]>[5],
  ): Promise<T> {
    return this.base.delivery(workspaceId, issueId, part, load, externalKey, options);
  }

  peekDelivery<T>(workspaceId: string, issueId: string, part: string): T | undefined {
    return this.base.peekDelivery<T>(workspaceId, issueId, part);
  }

  peekDeliveryState(
    workspaceId: string,
    issueId: string,
    part: string,
  ): DeliveryCacheState | undefined {
    return this.base.peekDeliveryState(workspaceId, issueId, part);
  }

  observeSnapshot(observation: Parameters<FactoryRepository["observeSnapshot"]>[0]): void {
    this.base.observeSnapshot(observation);
  }

  observeChanges(
    signal: Parameters<FactoryRepository["observeChanges"]>[0],
    workspaceIds: readonly string[],
  ): () => void {
    return this.base.observeChanges(signal, workspaceIds);
  }

  cacheStats() {
    return this.base.cacheStats();
  }

  inspectWorktree(input: Parameters<FactoryRepository["inspectWorktree"]>[0]) {
    return this.base.inspectWorktree(input);
  }

  resolveWorktreeSourceRoot(root: string) {
    return this.base.resolveWorktreeSourceRoot(root);
  }

  validateRepositoryPath(path: string) {
    return this.base.validateRepositoryPath(path);
  }

  preflightManagedWorktree(input: Parameters<FactoryRepository["preflightManagedWorktree"]>[0]) {
    return this.base.preflightManagedWorktree(input);
  }

  inspectDelivery(input: Parameters<FactoryRepository["inspectDelivery"]>[0]) {
    return this.base.inspectDelivery(input);
  }

  resolveDeliveryCommit(input: Parameters<FactoryRepository["resolveDeliveryCommit"]>[0]) {
    return this.base.resolveDeliveryCommit(input);
  }

  async write(workspaceId: string, request: FactoryWriteRequest) {
    await this.ready;
    if (this.closed) throw new Error("The write outbox is closed");
    if (!REPLAYABLE.has(request.kind)) {
      return this.base.write(workspaceId, request);
    }
    const record: FactoryOutboxRecord = {
      v: 1,
      opId: randomUUID(),
      state: "intent",
      workspaceId,
      request,
      payloadHash: hashRequest(request),
      createdAt: new Date(this.now()).toISOString(),
    };
    await this.append(record);
    const result = await this.base.write(workspaceId, request);
    if (result.ok) {
      await this.appendSafely({ ...record, state: "confirmed" });
      await this.compactIfNeeded();
      return result;
    }
    // A deterministic refusal did not touch the store. Anything else is an
    // unknown outcome: the UI rolls back, and the operator gets a reconcile
    // record instead of a silent retry that could overwrite a later change.
    const state: FactoryOutboxState = deterministicFailure(result.error.code)
      ? "rejected"
      : "reconcile";
    await this.appendSafely({ ...record, state });
    await this.compactIfNeeded();
    return result;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.handle) {
      await this.handle.sync().catch(() => undefined);
      await this.handle.close().catch(() => undefined);
      this.handle = undefined;
    }
  }

  private async replay(): Promise<void> {
    try {
      mkdirSync(dirname(this.file), { recursive: true });
    } catch (error) {
      this.log(`factory: outbox directory unavailable (${describe(error)})`);
      return;
    }
    const records = readRecords(this.file, (message) => this.log(message));
    const folded = fold(records);
    for (const record of folded) {
      await this.resolveIntent(record);
    }
    await this.compact();
  }

  /** Verifies one crashed intent against the store, then confirms or replays it. */
  private async resolveIntent(record: FactoryOutboxRecord): Promise<void> {
    const row = await this.showRow(record.workspaceId, issueIdOf(record.request));
    if (!row) {
      this.log(`factory: outbox ${record.opId} cannot read ${issueIdOf(record.request)}; left pending`);
      return;
    }
    const outcome = await this.verify(record, row);
    if (outcome === "applied") {
      await this.append({ ...record, state: "confirmed" });
      return;
    }
    if (outcome === "pending" && replayPreconditionsHold(record, row)) {
      // The write never landed and its precondition is unchanged: replay once.
      const result = await this.base.write(record.workspaceId, record.request);
      await this.append({
        ...record,
        state: result.ok ? "confirmed" : deterministicFailure(result.error.code)
          ? "rejected"
          : "reconcile",
      });
      return;
    }
    this.log(`factory: outbox ${record.opId} is ambiguous; reconciliation required`);
    await this.append({ ...record, state: "reconcile" });
  }

  private async verify(
    record: FactoryOutboxRecord,
    row: Record<string, unknown>,
  ): Promise<"applied" | "pending" | "ambiguous"> {
    const request = record.request;
    if (request.kind === "status") {
      return row.status === request.status
        ? "applied"
        : row.status === request.expectedStatus
          ? "pending"
          : "ambiguous";
    }
    if (request.kind === "assign") {
      const current = typeof row.assignee === "string" ? row.assignee : "";
      return current === request.assignee
        ? "applied"
        : current === request.expectedAssignee
          ? "pending"
          : "ambiguous";
    }
    if (request.kind === "comment") {
      const comments = await this.commentsOf(record.workspaceId, issueIdOf(request));
      if (!comments.ok || !Array.isArray(comments.value)) return "ambiguous";
      const intentAt = Date.parse(record.createdAt);
      const found = comments.value.some((entry) => {
        if (typeof entry !== "object" || entry === null) return false;
        const row = entry as Record<string, unknown>;
        if (row.text !== request.text) return false;
        const at = typeof row.created_at === "string" ? Date.parse(row.created_at) : NaN;
        return Number.isFinite(at) ? at >= intentAt - COMMENT_WINDOW_MS : true;
      });
      return found ? "applied" : "pending";
    }
    if (request.kind !== "update") return "ambiguous";
    return verifyUpdate(request, row);
  }

  private async showRow(
    workspaceId: string,
    issueId: string,
  ): Promise<Record<string, unknown> | undefined> {
    const result = await this.base.body(workspaceId, issueId);
    if (!result.show.ok || !Array.isArray(result.show.value)) return undefined;
    const row = result.show.value[0];
    return typeof row === "object" && row !== null ? (row as Record<string, unknown>) : undefined;
  }

  private commentsOf(
    workspaceId: string,
    issueId: string,
  ): Promise<FactoryReadResult<unknown>> {
    return this.base.comments(workspaceId, issueId);
  }

  private async append(record: FactoryOutboxRecord): Promise<void> {
    const handle = await this.wal();
    await handle.write(`${JSON.stringify(record)}\n`);
    await handle.sync();
    if (record.state !== "intent") this.terminalSinceCompact += 1;
  }

  /** A terminal append must not turn a landed write into a UI failure. */
  private async appendSafely(record: FactoryOutboxRecord): Promise<void> {
    try {
      await this.append(record);
    } catch (error) {
      this.log(`factory: outbox could not record ${record.state} (${describe(error)})`);
    }
  }

  private async wal(): Promise<Awaited<ReturnType<typeof open>>> {
    if (this.handle) return this.handle;
    const handle = await open(this.file, "a");
    this.handle = handle;
    // Persist the directory entry once, so a created WAL survives a crash too.
    try {
      const dir = dirname(this.file);
      const fd = openSync(dir, "r");
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    } catch {
      // Directory fsync is best effort; the file itself is still fsynced.
    }
    return handle;
  }

  private async compactIfNeeded(): Promise<void> {
    if (this.terminalSinceCompact < this.maxEntries) return;
    try {
      const info = await stat(this.file);
      if (info.size < this.maxBytes && this.terminalSinceCompact < this.maxEntries) return;
    } catch {
      return;
    }
    await this.compact();
  }

  /** Keeps only unresolved intents, atomically and fsynced. */
  private async compact(): Promise<void> {
    // The rename must not race the append handle: close it first, then reopen
    // lazily on the next append.
    if (this.handle) {
      await this.handle.sync().catch(() => undefined);
      await this.handle.close().catch(() => undefined);
      this.handle = undefined;
    }
    const records = fold(readRecords(this.file, (message) => this.log(message)));
    const pending = records.filter((record) => record.state === "intent" || record.state === "reconcile");
    const body = pending.map((record) => `${JSON.stringify(record)}\n`).join("");
    const temp = `${this.file}.tmp`;
    try {
      writeFileSync(temp, body, { mode: 0o600 });
      const fd = openSync(temp, "r");
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      await rename(temp, this.file);
      this.terminalSinceCompact = 0;
    } catch (error) {
      this.log(`factory: outbox compaction failed (${describe(error)})`);
    }
  }
}

function issueIdOf(request: FactoryWriteRequest): string {
  return "id" in request ? request.id : "";
}

/** A refusal with a stable code did not change the store. */
function deterministicFailure(code: string): boolean {
  return code === "conflict" || code === "invalid_request" || code === "not_found";
}

function replayPreconditionsHold(record: FactoryOutboxRecord, row: Record<string, unknown>): boolean {
  const request = record.request;
  if (request.kind === "status") return row.status === request.expectedStatus;
  if (request.kind === "assign") {
    return (typeof row.assignee === "string" ? row.assignee : "") === request.expectedAssignee;
  }
  if (request.kind === "update") return row.status === request.expectedStatus;
  if (request.kind === "comment") return true;
  return false;
}

function verifyUpdate(
  request: Extract<FactoryWriteRequest, { kind: "update" }>,
  row: Record<string, unknown>,
): "applied" | "pending" | "ambiguous" {
  if (row.status !== request.expectedStatus) return "ambiguous";
  const checks: boolean[] = [];
  const patch = request.patch as Record<string, unknown>;
  const text = (key: string): string | undefined =>
    typeof row[key] === "string" ? (row[key] as string) : undefined;
  if (typeof patch.title === "string") checks.push(row.title === patch.title);
  if (typeof patch.description === "string") checks.push(row.description === patch.description);
  if (typeof patch.notes === "string") checks.push((text("notes") ?? "") === patch.notes);
  if (typeof patch.acceptance === "string") {
    checks.push((text("acceptance_criteria") ?? text("acceptance") ?? "") === patch.acceptance);
  }
  if (typeof patch.design === "string") checks.push((text("design") ?? "") === patch.design);
  if (typeof patch.type === "string") checks.push(row.issue_type === patch.type);
  if (typeof patch.priority === "number") checks.push(row.priority === patch.priority);
  const labels = Array.isArray(row.labels)
    ? row.labels.filter((label): label is string => typeof label === "string")
    : [];
  if (Array.isArray(patch.addLabels)) {
    checks.push(
      patch.addLabels.every((label) => typeof label === "string" && labels.includes(label)),
    );
  }
  if (Array.isArray(patch.removeLabels)) {
    checks.push(
      patch.removeLabels.every((label) => typeof label === "string" && !labels.includes(label)),
    );
  }
  if (!checks.length) return "ambiguous";
  if (checks.every(Boolean)) return "applied";
  if (checks.some(Boolean)) return "ambiguous";
  return "pending";
}

function fold(records: readonly FactoryOutboxRecord[]): FactoryOutboxRecord[] {
  const latest = new Map<string, FactoryOutboxRecord>();
  for (const record of records) latest.set(record.opId, record);
  return [...latest.values()].filter((record) => record.state === "intent" || record.state === "reconcile");
}

function readRecords(file: string, log: (message: string) => void): FactoryOutboxRecord[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const records: FactoryOutboxRecord[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line) as FactoryOutboxRecord;
      if (
        value &&
        value.v === 1 &&
        typeof value.opId === "string" &&
        typeof value.workspaceId === "string" &&
        typeof value.state === "string" &&
        typeof value.request === "object" &&
        value.request !== null
      ) {
        records.push(value);
      }
    } catch {
      log("factory: outbox ignored a malformed record");
    }
  }
  return records;
}

function hashRequest(request: FactoryWriteRequest): string {
  return createHash("sha256").update(JSON.stringify(request)).digest("hex");
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}
