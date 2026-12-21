/**
 * Store-change stream: the durable Beads events journal over SSE (ob-3i5.203.5).
 *
 * In Dolt server mode there is no watchable `.dolt/noms` directory: the engine
 * belongs to a supervised server process. The durable journal still records
 * every committed `bd` mutation in sequence, and `bd serve` exposes it as
 * Server-Sent Events at `GET /v0/beads/events:watch?since=N`.
 *
 * Verified against the minimum `bd` 1.3.4 (v0 OpenAPI document) on a throwaway
 * store:
 *
 * - `200 text/event-stream`, first line `retry: <ms>`, then blocks of
 *   `id: <seq>` and `data: {"seq","ts","op","issue_id","actor","issue?"}`.
 * - `since` is exclusive: `since=1` replays from seq 2. A missing or malformed
 *   `since` is a 400 `application/problem+json` with
 *   `code=invalid_argument`.
 * - The journal being off is a 409 with `code=events_journal_disabled`; the
 *   detail says to set `events-journal true` and restart the server.
 * - A full stream table is a 503 with `code=events_watch_saturated` and a
 *   `Retry-After` header; the detail points at `GET /v0/beads/events`, the
 *   bounded HTTP catch-up page (`{"head":N,"records":[...]}`).
 * - `code=journal_truncated` means the checkpoint fell below the retention
 *   floor; replay from 0 and re-read the store.
 *
 * The stream never publishes a change itself. It counts journal records and
 * feeds a coalescer, so a burst becomes one dirty snapshot and one refresh
 * inside the existing budgets. No journal record reaches a client.
 */

import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import type { StoreRefreshInfo, WatchTimers } from "./store-change.ts";
import {
  ChangeCoalescer,
  DEFAULT_WATCH_TIMERS,
  type StoreChangeBudgets,
} from "./store-change.ts";

export interface JournalWatchBudgets {
  /** First reconnect delay after an unreachable stream. */
  readonly retryBaseMs: number;
  /** Ceiling for the reconnect delay. */
  readonly retryMaxMs: number;
  /** Fraction of the delay applied as symmetric jitter, 0..1. */
  readonly retryJitterRatio: number;
  /** Bound on opening the stream (headers must arrive within it). */
  readonly connectTimeoutMs: number;
  /** Debounce before a checkpoint is written, so a burst costs one write. */
  readonly checkpointPersistMs: number;
  /** Coalesced-count cap; beyond it the burst is reported as saturated. */
  readonly maxPendingEvents: number;
  /** How soon a workspace whose target cannot be resolved is retried. */
  readonly retryResolveMs: number;
  /** Page size for the HTTP catch-up fallback while the stream is saturated. */
  readonly catchUpPageLimit: number;
  /** Hard cap on catch-up pages per saturation, so it stays bounded. */
  readonly catchUpMaxPages: number;
}

export const JOURNAL_WATCH_BUDGETS: JournalWatchBudgets = {
  retryBaseMs: 1_000,
  retryMaxMs: 30_000,
  retryJitterRatio: 0.2,
  connectTimeoutMs: 10_000,
  checkpointPersistMs: 1_000,
  maxPendingEvents: 1_000,
  retryResolveMs: 60_000,
  catchUpPageLimit: 500,
  catchUpMaxPages: 20,
};

/** Why the stream stopped being the change source. */
export type JournalDegradation = "disabled" | "saturated" | "unsupported";

export type JournalStreamState =
  | "idle"
  | "connecting"
  | "streaming"
  | "reconnecting"
  | "degraded"
  | "closed";

export interface JournalFailure {
  readonly reason: JournalDegradation;
  readonly detail: string;
}

export interface JournalBatch {
  readonly workspaceId: string;
  /** Journal records coalesced into this refresh, capped at maxPendingEvents. */
  readonly coalesced: number;
  /** Sequence of the last applied record. */
  readonly lastSeq: number;
}

export interface JournalStreamOptions {
  readonly workspaceId: string;
  /** Loopback base URL of the workspace's `bd serve`. */
  readonly baseUrl: string;
  /** Sequence already applied; the stream resumes strictly after it. */
  readonly since?: number;
  readonly onEvents: (batch: JournalBatch) => void;
  /** Publishes the advanced checkpoint so a restart resumes where it stopped. */
  readonly onCheckpoint?: (since: number) => void;
  /** Fires once when the stream can no longer be the source. */
  readonly onDegraded?: (failure: JournalFailure) => void;
  readonly log?: (message: string) => void;
  readonly budgets?: Partial<JournalWatchBudgets>;
  readonly watchBudgets?: Partial<StoreChangeBudgets>;
  readonly fetch?: typeof fetch;
  readonly timers?: WatchTimers;
  /** Injectable for deterministic backoff in tests. */
  readonly random?: () => number;
}

interface ProblemBody {
  readonly code?: unknown;
  readonly detail?: unknown;
  readonly status?: unknown;
}

type ConnectOutcome =
  | { readonly kind: "ended" }
  | { readonly kind: "transient"; readonly detail: string }
  | { readonly kind: "truncated"; readonly detail: string }
  | { readonly kind: "saturated"; readonly detail: string; readonly retryAfterMs?: number }
  | { readonly kind: "degraded"; readonly reason: JournalDegradation; readonly detail: string };

/** Parses the RFC 9457 body v0 emits; other JSON shapes yield no code. */
export function parseJournalProblem(raw: string): { code?: string; detail?: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  const body = parsed as ProblemBody;
  return {
    ...(typeof body.code === "string" ? { code: body.code } : {}),
    ...(typeof body.detail === "string" ? { detail: body.detail } : {}),
  };
}

/** `Retry-After` is either seconds or an HTTP date; both are bounded. */
export function parseRetryAfterMs(value: string | null, nowMs: number): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Math.max(0, Number(trimmed) * 1_000);
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, at - nowMs);
}

/** Reads `?since` as a non-negative 64-bit integer, the v0 contract. */
export function parseJournalSequence(value: string | null | undefined): number | undefined {
  if (value === null || value === undefined) return undefined;
  if (!/^\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

/**
 * One workspace's journal subscription. Reconnects with jittered exponential
 * backoff, resumes from the last applied seq, dedupes and coalesces.
 */
export class JournalEventStream {
  private readonly workspaceId: string;
  private readonly baseUrl: string;
  private readonly onEvents: (batch: JournalBatch) => void;
  private readonly onCheckpoint?: (since: number) => void;
  private readonly onDegraded?: (failure: JournalFailure) => void;
  private readonly log: (message: string) => void;
  private readonly budgets: JournalWatchBudgets;
  private readonly timers: WatchTimers;
  private readonly fetchImpl: typeof fetch;
  private readonly random: () => number;
  private readonly coalescer: ChangeCoalescer;

  private since: number;
  private state: JournalStreamState = "idle";
  private closed = false;
  private abort?: AbortController;
  private runPromise?: Promise<void>;
  private sleepTimer?: unknown;
  private wake?: () => void;
  private checkpointTimer?: unknown;
  private retryHintMs?: number;
  private streamReported = false;
  private degradedLogged = false;

  constructor(options: JournalStreamOptions) {
    this.workspaceId = options.workspaceId;
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.since = Math.max(0, options.since ?? 0);
    this.onEvents = options.onEvents;
    this.onCheckpoint = options.onCheckpoint;
    this.onDegraded = options.onDegraded;
    this.log = options.log ?? (() => undefined);
    this.budgets = { ...JOURNAL_WATCH_BUDGETS, ...options.budgets };
    this.timers = options.timers ?? DEFAULT_WATCH_TIMERS;
    this.fetchImpl = options.fetch ?? fetch;
    this.random = options.random ?? Math.random;
    this.coalescer = new ChangeCoalescer({
      onFlush: (coalesced) => {
        const capped = Math.min(coalesced, this.budgets.maxPendingEvents);
        this.onEvents({ workspaceId: this.workspaceId, coalesced: capped, lastSeq: this.since });
        this.log(
          `factory: refreshing ${this.workspaceId} after ${capped} journal record${
            capped === 1 ? "" : "s"
          } (journal)`,
        );
      },
      ...(options.watchBudgets ? { budgets: options.watchBudgets } : {}),
      timers: this.timers,
    });
  }

  get checkpoint(): number {
    return this.since;
  }

  get currentState(): JournalStreamState {
    return this.state;
  }

  start(): void {
    if (this.closed || this.runPromise) return;
    this.state = "connecting";
    this.runPromise = this.run().finally(() => {
      this.runPromise = undefined;
    });
  }

  /** Stops reconnecting, aborts the open request and flushes the checkpoint. */
  async stop(): Promise<void> {
    if (this.closed) {
      await this.runPromise?.catch(() => undefined);
      return;
    }
    this.closed = true;
    this.state = "closed";
    this.abort?.abort();
    if (this.sleepTimer !== undefined) {
      this.timers.clearTimer(this.sleepTimer);
      this.sleepTimer = undefined;
    }
    this.wake?.();
    this.wake = undefined;
    this.coalescer.stop();
    this.flushCheckpoint();
    await this.runPromise?.catch(() => undefined);
  }

  private async run(): Promise<void> {
    let attempt = 0;
    while (!this.closed) {
      const outcome = await this.connectOnce();
      if (this.closed) return;

      if (outcome.kind === "degraded") {
        this.state = "degraded";
        if (!this.degradedLogged) {
          this.degradedLogged = true;
          this.log(this.degradationMessage(outcome.reason, outcome.detail));
        }
        this.onDegraded?.({ reason: outcome.reason, detail: outcome.detail });
        return;
      }

      if (outcome.kind === "truncated") {
        // The checkpoint is below the retention floor. The journal can no
        // longer describe what was missed, so re-read the store and restart
        // from the beginning: correctness over a narrow replay.
        this.log(
          `factory: events journal for ${this.workspaceId} no longer covers seq ${this.since}; re-baselining from seq 0 (${outcome.detail})`,
        );
        this.since = 0;
        this.persistCheckpoint();
        this.coalescer.notify();
        attempt = 0;
        continue;
      }

      if (outcome.kind === "saturated") {
        this.state = "reconnecting";
        this.log(
          `factory: events journal stream for ${this.workspaceId} is saturated; catching up over HTTP and retrying (${outcome.detail})`,
        );
        await this.catchUpOnce();
        const wait = outcome.retryAfterMs ?? this.budgets.retryMaxMs;
        this.log(
          `factory: events journal stream for ${this.workspaceId} paused for ${wait} ms after saturation`,
        );
        await this.sleep(wait);
        attempt = 0;
        continue;
      }

      // A stream that delivered headers and then ended is a dropped connection
      // (server restart, listener reboot), not a bad endpoint: reconnect fast.
      attempt = outcome.kind === "ended" ? 0 : attempt + 1;
      if (outcome.kind === "transient" && attempt >= 3 && !this.degradedLogged) {
        this.degradedLogged = true;
        this.log(
          `factory: events journal stream for ${this.workspaceId} is unreachable; relying on the snapshot poll while it retries (${outcome.detail})`,
        );
      }
      const delay = this.backoffMs(attempt);
      this.state = "reconnecting";
      if (outcome.kind === "transient") {
        this.log(
          `factory: events journal stream for ${this.workspaceId} failed: ${outcome.detail}; reconnecting in ${delay} ms from seq ${this.since}`,
        );
      }
      await this.sleep(delay);
    }
  }

  private degradationMessage(reason: JournalDegradation, detail: string): string {
    if (reason === "disabled") {
      return (
        `factory: the events journal is disabled for ${this.workspaceId}; the snapshot poll stays as the change source. ` +
        `Enable it with 'bd config set events-journal true' and restart bd serve (${detail})`
      );
    }
    if (reason === "unsupported") {
      return `factory: this bd serve does not publish an events journal stream for ${this.workspaceId}; the snapshot poll stays as the change source (${detail})`;
    }
    return `factory: events journal stream for ${this.workspaceId} is saturated; the snapshot poll stays as the change source (${detail})`;
  }

  private backoffMs(attempt: number): number {
    const base = Math.min(
      this.budgets.retryBaseMs * 2 ** Math.max(0, attempt - 1),
      this.budgets.retryMaxMs,
    );
    const jitter = (this.random() * 2 - 1) * this.budgets.retryJitterRatio;
    return Math.max(0, Math.round(base * (1 + jitter)));
  }

  private async connectOnce(): Promise<ConnectOutcome> {
    const controller = new AbortController();
    this.abort = controller;
    const timeout = this.timers.setTimer(this.budgets.connectTimeoutMs, () => {
      controller.abort(new Error(`connect timeout after ${this.budgets.connectTimeoutMs} ms`));
    });
    const url = `${this.baseUrl}/v0/beads/events:watch?since=${this.since}`;
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "GET",
        signal: controller.signal,
        headers: { accept: "text/event-stream" },
      });
    } catch (error) {
      if (this.closed) return { kind: "ended" };
      return { kind: "transient", detail: settleMessage(error) };
    } finally {
      this.timers.clearTimer(timeout);
    }
    if (this.closed) return { kind: "ended" };

    if (!response.ok) {
      const text = await safeText(response);
      const problem = parseJournalProblem(text);
      const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"), this.timers.now());
      if (problem.code === "events_journal_disabled") {
        return { kind: "degraded", reason: "disabled", detail: problem.detail ?? "journal disabled" };
      }
      if (problem.code === "events_watch_saturated") {
        return {
          kind: "saturated",
          detail: problem.detail ?? `HTTP ${response.status}`,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        };
      }
      if (problem.code === "journal_truncated") {
        return { kind: "truncated", detail: problem.detail ?? "journal truncated" };
      }
      if (response.status === 404 || response.status === 405) {
        return {
          kind: "degraded",
          reason: "unsupported",
          detail: problem.detail ?? `HTTP ${response.status}`,
        };
      }
      return {
        kind: "transient",
        detail: `HTTP ${response.status}${problem.code ? ` ${problem.code}` : ""}`,
      };
    }

    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().startsWith("text/event-stream")) {
      return {
        kind: "degraded",
        reason: "unsupported",
        detail: `unexpected content type ${contentType || "none"}`,
      };
    }
    if (!response.body) return { kind: "transient", detail: "the stream had no body" };

    this.state = "streaming";
    if (!this.streamReported) {
      this.streamReported = true;
      this.log(
        `factory: events journal stream active for ${this.workspaceId} at ${this.baseUrl} from seq ${this.since}`,
      );
    }
    if (this.degradedLogged) {
      this.degradedLogged = false;
      this.log(`factory: events journal stream for ${this.workspaceId} recovered at seq ${this.since}`);
    }
    try {
      await this.consume(response.body);
      if (this.closed) return { kind: "ended" };
      return { kind: "ended" };
    } catch (error) {
      if (this.closed) return { kind: "ended" };
      return { kind: "transient", detail: settleMessage(error) };
    } finally {
      this.abort = undefined;
    }
  }

  /** Consumes one SSE body, applying records in order and skipping replay. */
  private async consume(body: ReadableStream<Uint8Array>): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let dataLines: string[] = [];
    let eventId: number | undefined;

    const dispatch = (): void => {
      const data = dataLines.join("\n");
      dataLines = [];
      const id = eventId;
      eventId = undefined;
      if (!data) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(data);
      } catch {
        this.log(`factory: the events journal for ${this.workspaceId} emitted malformed JSON; ignoring it`);
        return;
      }
      const seq = recordSequence(parsed, id);
      if (seq === undefined) return;
      // The checkpoint is authoritative: a replay (reconnect) or a duplicate
      // must never re-enter the refresh path.
      if (seq <= this.since) return;
      this.since = seq;
      this.coalescer.notify();
      this.scheduleCheckpointFlush();
    };

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) buffer += decoder.decode(value, { stream: true });
        let index = buffer.indexOf("\n");
        while (index >= 0) {
          const line = buffer.slice(0, index).replace(/\r$/, "");
          buffer = buffer.slice(index + 1);
          index = buffer.indexOf("\n");
          if (line === "") {
            dispatch();
            continue;
          }
          if (line.startsWith(":")) continue;
          const colon = line.indexOf(":");
          const field = colon < 0 ? line : line.slice(0, colon);
          const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
          if (field === "data") dataLines.push(value);
          else if (field === "id") eventId = parseJournalSequence(value);
          else if (field === "retry") {
            const retry = parseJournalSequence(value);
            // The server's hint is a floor, not a ceiling: clamp it between
            // the configured base and maximum.
            if (retry !== undefined) {
              this.retryHintMs = Math.min(Math.max(retry, 100), this.budgets.retryMaxMs);
            }
          }
        }
      }
      dispatch();
    } finally {
      reader.releaseLock?.();
    }
  }

  /** Bounded HTTP catch-up used while the stream table is full. */
  private async catchUpOnce(): Promise<void> {
    let pages = 0;
    let applied = 0;
    for (; pages < this.budgets.catchUpMaxPages; pages += 1) {
      const url =
        `${this.baseUrl}/v0/beads/events?since=${this.since}&limit=${this.budgets.catchUpPageLimit}`;
      const body = await this.getJson(url);
      if (body === undefined) return;
      const records = Array.isArray(body.records) ? body.records : [];
      let advanced = false;
      for (const record of records) {
        const seq = recordSequence(record, undefined);
        if (seq === undefined || seq <= this.since) continue;
        this.since = seq;
        applied += 1;
        advanced = true;
      }
      if (!advanced || records.length < this.budgets.catchUpPageLimit) break;
    }
    if (applied > 0) {
      this.persistCheckpoint();
      this.coalescer.notify(applied);
    }
  }

  private async getJson(url: string): Promise<Record<string, unknown> | undefined> {
    const controller = new AbortController();
    const timeout = this.timers.setTimer(this.budgets.connectTimeoutMs, () => controller.abort());
    try {
      const response = await this.fetchImpl(url, {
        method: "GET",
        signal: controller.signal,
        headers: { accept: "application/json" },
      });
      if (!response.ok) return undefined;
      const parsed: unknown = await response.json();
      return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : undefined;
    } catch {
      return undefined;
    } finally {
      this.timers.clearTimer(timeout);
    }
  }

  private scheduleCheckpointFlush(): void {
    if (this.checkpointTimer !== undefined) return;
    this.checkpointTimer = this.timers.setTimer(this.budgets.checkpointPersistMs, () => {
      this.checkpointTimer = undefined;
      this.persistCheckpoint();
    });
  }

  private persistCheckpoint(): void {
    if (!this.onCheckpoint) return;
    try {
      this.onCheckpoint(this.since);
    } catch {
      // Persistence must never break the change stream.
    }
  }

  private flushCheckpoint(): void {
    if (this.checkpointTimer !== undefined) {
      this.timers.clearTimer(this.checkpointTimer);
      this.checkpointTimer = undefined;
    }
    this.persistCheckpoint();
  }

  private sleep(ms: number): Promise<void> {
    if (this.closed) return Promise.resolve();
    const hint = this.retryHintMs;
    const delay = hint !== undefined && this.state === "reconnecting" ? Math.max(ms, hint) : ms;
    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        this.sleepTimer = undefined;
        this.wake = undefined;
        resolve();
      };
      this.wake = finish;
      this.sleepTimer = this.timers.setTimer(delay, finish);
    });
  }
}

function settleMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function recordSequence(record: unknown, fallback: number | undefined): number | undefined {
  if (typeof record !== "object" || record === null || Array.isArray(record)) return fallback;
  const seq = (record as { seq?: unknown }).seq;
  if (typeof seq === "number" && Number.isSafeInteger(seq) && seq >= 1) return seq;
  return fallback;
}

async function safeText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return "";
  }
}

/** Schema version of the checkpoint file; a bump forces a clean re-baseline. */
export const JOURNAL_CHECKPOINT_SCHEMA_VERSION = 1;

export interface JournalCheckpointEntry {
  readonly workspaceId: string;
  /** Per-replica identity; a seq from one replica means nothing on another. */
  readonly replica: string;
  readonly since: number;
  readonly updatedAt: string;
}

interface JournalCheckpointDocument {
  readonly schemaVersion: number;
  readonly entries: readonly JournalCheckpointEntry[];
}

/**
 * Durable `since` checkpoints, one per workspace and replica, kept beside the
 * other plugin state and never inside a store. A checkpoint from a different
 * replica is ignored, because the journal's sequence space belongs to the
 * replica that wrote it (a pull or a branch checkout does not carry rows and
 * can reuse the same numbers for different records).
 */
export class JournalCheckpointStore {
  private entries = new Map<string, JournalCheckpointEntry>();
  private loaded?: Promise<void>;
  private writes: Promise<void> = Promise.resolve();
  private missing = false;

  constructor(
    readonly file: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async load(): Promise<void> {
    this.loaded ??= this.read();
    await this.loaded;
  }

  async get(workspaceId: string, replica: string): Promise<number | undefined> {
    await this.load();
    const entry = this.entries.get(checkpointKey(workspaceId, replica));
    return entry?.since;
  }

  async set(workspaceId: string, replica: string, since: number): Promise<void> {
    if (!Number.isSafeInteger(since) || since < 0) return;
    await this.load();
    const key = checkpointKey(workspaceId, replica);
    const previous = this.entries.get(key);
    if (previous?.since === since) return;
    const entry: JournalCheckpointEntry = {
      workspaceId,
      replica,
      since,
      updatedAt: this.now().toISOString(),
    };
    const next = new Map(this.entries);
    next.set(key, entry);
    this.entries = next;
    this.writes = this.writes.then(() => this.persist(next)).catch(() => undefined);
    await this.writes;
  }

  /** Test and diagnostics helper: every retained checkpoint. */
  snapshot(): readonly JournalCheckpointEntry[] {
    return [...this.entries.values()];
  }

  private async read(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.missing = true;
        return;
      }
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error("Factory journal checkpoint file is invalid JSON");
    }
    const document = parsed as Partial<JournalCheckpointDocument> | null;
    if (
      typeof document !== "object" ||
      document === null ||
      document.schemaVersion !== JOURNAL_CHECKPOINT_SCHEMA_VERSION ||
      !Array.isArray(document.entries)
    ) {
      throw new Error("Factory journal checkpoint file has an unsupported shape");
    }
    const entries = new Map<string, JournalCheckpointEntry>();
    for (const value of document.entries) {
      if (
        typeof value !== "object" ||
        value === null ||
        typeof value.workspaceId !== "string" ||
        !value.workspaceId ||
        typeof value.replica !== "string" ||
        !value.replica ||
        !Number.isSafeInteger(value.since) ||
        value.since < 0 ||
        typeof value.updatedAt !== "string"
      ) {
        throw new Error("Factory journal checkpoint file contains an invalid entry");
      }
      entries.set(checkpointKey(value.workspaceId, value.replica), value);
    }
    this.entries = entries;
  }

  private async persist(entries: ReadonlyMap<string, JournalCheckpointEntry>): Promise<void> {
    const directory = dirname(this.file);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = this.file + "." + process.pid + "." + Date.now() + ".tmp";
    const document: JournalCheckpointDocument = {
      schemaVersion: JOURNAL_CHECKPOINT_SCHEMA_VERSION,
      entries: [...entries.values()],
    };
    await writeFile(temporary, JSON.stringify(document, null, 2), { mode: 0o600 });
    await rename(temporary, this.file);
    await chmod(this.file, 0o600).catch(() => undefined);
    this.missing = false;
  }
}

/** One key per workspace and replica: a checkpoint never crosses replicas. */
function checkpointKey(workspaceId: string, replica: string): string {
  return workspaceId + "\u0000" + replica;
}

export interface JournalTarget {
  readonly workspaceId: string;
  /** Loopback base URL of the workspace's bd serve. */
  readonly baseUrl: string;
  /** Verified, replica-scoped identity the checkpoint belongs to. */
  readonly replica: string;
}

export interface JournalWatchServiceOptions {
  /** Resolves the target from the verified store identity; undefined skips it. */
  readonly resolve: (workspaceId: string) => Promise<JournalTarget | undefined>;
  readonly checkpoints?: JournalCheckpointStore;
  readonly onRefresh: (workspaceId: string, info: StoreRefreshInfo) => void;
  readonly log?: (message: string) => void;
  readonly budgets?: Partial<JournalWatchBudgets>;
  readonly watchBudgets?: Partial<StoreChangeBudgets>;
  readonly fetch?: typeof fetch;
  readonly timers?: WatchTimers;
  readonly random?: () => number;
}

/**
 * Maps workspaces onto journal streams. A workspace is resolved once; one
 * stream per workspace resumes from its durable checkpoint. A workspace whose
 * target cannot be resolved is retried slowly and logged once per failure code.
 */
export class FactoryJournalWatchService {
  private readonly options: JournalWatchServiceOptions;
  private readonly streams = new Map<string, JournalEventStream>();
  private readonly starting = new Map<string, Promise<void>>();
  private readonly retryAt = new Map<string, number>();
  private readonly reportedFailure = new Map<string, string>();
  private readonly degraded = new Map<string, JournalDegradation>();
  private readonly budgets: JournalWatchBudgets;
  private readonly timers: WatchTimers;
  private closed = false;

  constructor(options: JournalWatchServiceOptions) {
    this.options = options;
    this.budgets = { ...JOURNAL_WATCH_BUDGETS, ...options.budgets };
    this.timers = options.timers ?? DEFAULT_WATCH_TIMERS;
  }

  /** Idempotent per workspace: the first successful resolution wins. */
  ensure(workspaceId: string): Promise<void> {
    if (this.closed || this.streams.has(workspaceId)) return Promise.resolve();
    const retryAt = this.retryAt.get(workspaceId);
    if (retryAt !== undefined && this.timers.now() < retryAt) return Promise.resolve();
    const pending = this.starting.get(workspaceId);
    if (pending) return pending;

    const run = (async () => {
      let target: JournalTarget | undefined;
      try {
        target = await this.options.resolve(workspaceId);
      } catch (error) {
        const code = error instanceof Error ? error.name : "resolve_failed";
        this.retryAt.set(workspaceId, this.timers.now() + this.budgets.retryResolveMs);
        if (this.reportedFailure.get(workspaceId) !== code) {
          this.reportedFailure.set(workspaceId, code);
          this.options.log?.("factory: events journal target unavailable for " + workspaceId + " (" + code + ")");
        }
        return;
      }
      if (this.closed || !target) return;
      this.retryAt.delete(workspaceId);
      this.reportedFailure.delete(workspaceId);
      await this.startStream(target);
    })().finally(() => {
      this.starting.delete(workspaceId);
    });

    this.starting.set(workspaceId, run);
    return run;
  }

  /** Workspaces with an open or reconnecting stream. */
  activeWorkspaces(): string[] {
    return [...this.streams.keys()];
  }

  /** Why a workspace fell back to polling, when it did. */
  degradedReason(workspaceId: string): JournalDegradation | undefined {
    return this.degraded.get(workspaceId);
  }

  async stop(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const streams = [...this.streams.values()];
    this.streams.clear();
    this.starting.clear();
    this.retryAt.clear();
    this.reportedFailure.clear();
    await Promise.all(streams.map((stream) => stream.stop().catch(() => undefined)));
  }

  private async startStream(target: JournalTarget): Promise<void> {
    let since = 0;
    if (this.options.checkpoints) {
      try {
        since = (await this.options.checkpoints.get(target.workspaceId, target.replica)) ?? 0;
      } catch (error) {
        this.options.log?.(
          "factory: journal checkpoint for " + target.workspaceId +
            " could not be read (" + settleMessage(error) + "); starting from 0",
        );
      }
    }
    const stream = new JournalEventStream({
      workspaceId: target.workspaceId,
      baseUrl: target.baseUrl,
      since,
      onEvents: (batch) =>
        this.options.onRefresh(batch.workspaceId, { coalesced: batch.coalesced }),
      onCheckpoint: (next) => {
        void this.options.checkpoints
          ?.set(target.workspaceId, target.replica, next)
          .catch(() => undefined);
      },
      onDegraded: (failure) => {
        this.degraded.set(target.workspaceId, failure.reason);
      },
      log: (message) => this.options.log?.(message),
      ...(this.options.budgets ? { budgets: this.options.budgets } : {}),
      ...(this.options.watchBudgets ? { watchBudgets: this.options.watchBudgets } : {}),
      ...(this.options.fetch ? { fetch: this.options.fetch } : {}),
      timers: this.timers,
      ...(this.options.random ? { random: this.options.random } : {}),
    });
    this.streams.set(target.workspaceId, stream);
    stream.start();
  }
}
