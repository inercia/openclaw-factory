/**
 * Pure grammar for append-only prompt-dispatch order comments.
 *
 * Intent lines may carry `class=`, `name=` (percent-encoded, bounded) and an
 * optional `hash=`. Full prompt text is never recorded (it stays in session
 * history); the class is an explicit caller descriptor, not a prompt heuristic.
 *
 * This module deliberately has no transport, store, Node or DOM dependency so
 * the backend and browser bundles can make the same receipt decision.
 */

import { progressMarkerSource } from "./progress-marker.ts";

export const ORDER_KINDS = [
  "start",
  "resume",
  "unblock",
  "action",
  "nudge",
  "dispatch",
] as const;

export type OrderKind = (typeof ORDER_KINDS)[number];

/**
 * Closed taxonomy of what a dispatched prompt is for. The class always comes
 * from an explicit caller-supplied descriptor and is never guessed from prompt
 * wording or ticket text: heuristics over free text are brittle, can be
 * steered by tracker content, and would silently mislabel history.
 */
export const PROMPT_CLASSES = [
  "START",
  "RESUME",
  "UNBLOCK",
  "DISCUSS",
  "ACTION",
  "NUDGE",
  "VERIFY",
  "REVIEW",
  "INTEGRATE",
  "RECONCILE",
] as const;

export type PromptClass = (typeof PROMPT_CLASSES)[number];
export const PROMPT_INITIATORS = ["user", "system"] as const;
export type PromptInitiator = (typeof PROMPT_INITIATORS)[number];

/** Limits keep ticket history compact and the whitespace-token grammar safe. */
export const PROMPT_NAME_MAX_LENGTH = 48;
export const PROMPT_HASH_PATTERN = /^[0-9a-f]{16,64}$/;

/**
 * What a dispatch sends. The full prompt body is intentionally never stored:
 * it stays in session history, may hold private or unbounded text, and would
 * duplicate it in tracker comments. `hash` only proves exact rendered-message
 * identity.
 */
export interface PromptDescriptor {
  readonly promptClass: PromptClass;
  readonly initiator: PromptInitiator;
  /** Short display name (plain text, at most PROMPT_NAME_MAX_LENGTH characters). */
  readonly name: string;
  /** Optional lowercase hex fingerprint of the exact rendered prompt. */
  readonly hash?: string;
}

/** Display facts for a record; `legacy` is a labelled guess, not a claim. */
export interface PromptDisplay {
  readonly promptClass?: PromptClass;
  readonly initiator?: PromptInitiator;
  readonly name: string;
  readonly source: "explicit" | "legacy";
}

export interface PromptRecord {
  readonly promptClass: PromptClass;
  readonly initiator: PromptInitiator;
  readonly name: string;
  readonly trusted: boolean;
  readonly author?: string;
  readonly createdAt?: string;
  readonly commentId?: string;
}
export type OrderState = "pending" | "sent" | "failed" | "unknown";

export interface OrderComment {
  readonly text: string;
  readonly author?: string;
  /** Optional source timestamp, used only as a final ordering tie-breaker. */
  readonly createdAt?: string;
  readonly id?: string;
}

export interface OrderIntent {
  readonly id: string;
  readonly kind: OrderKind;
  readonly phase: string;
  readonly episode: string;
  readonly sessionKey: string;
  readonly from: string;
  readonly at: string;
  /** Absent on legacy records written before prompt descriptors existed. */
  readonly prompt?: PromptDescriptor;
}

export type OrderOutcome =
  | { readonly id: string; readonly state: "sent" }
  | { readonly id: string; readonly state: "failed"; readonly reason: string };

/**
 * One collapsed order. Foreign-author lines are retained for audit, but
 * `trusted` must be true for a record to qualify as a pending order or receipt.
 */
export interface OrderRecord {
  readonly id: string;
  readonly kind: OrderKind;
  readonly phase: string;
  readonly episode: string;
  readonly sessionKey: string;
  readonly from: string;
  readonly at: string;
  readonly prompt?: PromptDescriptor;
  readonly state: OrderState;
  readonly trusted: boolean;
  readonly author?: string;
  readonly reason?: string;
  readonly commentAt?: string;
}

export interface OrderIdentity {
  readonly episode: string;
  readonly kind: OrderKind;
  readonly sessionKey: string;
}

/** Private durable state. It is stored in ticket metadata, never comments. */
export interface DispatchLedgerEntry {
  readonly id: string;
  readonly kind: OrderKind;
  readonly phase: string;
  readonly episode: string;
  readonly sessionKey: string;
  readonly at: string;
  readonly state: Exclude<OrderState, "unknown">;
  readonly prompt: PromptDescriptor;
  readonly reason?: string;
  readonly acceptedAt?: string;
  readonly retries?: number;
}

export const DISPATCH_LEDGER_VERSION = 1;
export const DISPATCH_LEDGER_LIMIT = 100;

function parseLedgerEntry(value: unknown): DispatchLedgerEntry | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const item = value as Partial<DispatchLedgerEntry>;
  if (
    typeof item.id !== "string" || !UUID.test(item.id) ||
    typeof item.kind !== "string" || !KINDS.has(item.kind) ||
    typeof item.phase !== "string" || !token(item.phase) ||
    typeof item.episode !== "string" || !token(item.episode) ||
    typeof item.sessionKey !== "string" || !token(item.sessionKey) ||
    !isoTimestamp(item.at) ||
    (item.state !== "pending" && item.state !== "sent" && item.state !== "failed") ||
    !isPromptDescriptor(item.prompt) ||
    (item.reason !== undefined && (typeof item.reason !== "string" || item.reason.length > 128)) ||
    (item.acceptedAt !== undefined && !isoTimestamp(item.acceptedAt)) ||
    (item.retries !== undefined && (!Number.isInteger(item.retries) || item.retries < 0 || item.retries > 1000))
  ) return undefined;
  return item as DispatchLedgerEntry;
}

/** Read trusted private metadata without throwing; legacy/bad JSON is ignored. */
export function parseDispatchLedger(raw: string | undefined): DispatchLedgerEntry[] {
  if (!raw || raw.length > 16_384) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const record = parsed as { schemaVersion?: unknown; entries?: unknown };
      if (record.schemaVersion !== undefined || record.entries !== undefined) {
        if (record.schemaVersion !== DISPATCH_LEDGER_VERSION || !Array.isArray(record.entries)) return [];
        return record.entries.slice(-DISPATCH_LEDGER_LIMIT).map(parseLedgerEntry).filter(Boolean) as DispatchLedgerEntry[];
      }
    }
    // Migrate the one-entry cache used by the earlier implementation. It stays
    // private and is only useful when it contains a valid explicit descriptor.
    const entry = parseLedgerEntry(parsed);
    return entry ? [entry] : [];
  } catch {
    return [];
  }
}

export function formatDispatchLedger(entries: readonly DispatchLedgerEntry[]): string {
  const bounded = entries.slice(-DISPATCH_LEDGER_LIMIT).filter((entry) => parseLedgerEntry(entry));
  return JSON.stringify({ schemaVersion: DISPATCH_LEDGER_VERSION, entries: bounded });
}

/** Monotonic upsert keyed by the same identity used for Gateway idempotency. */
export function updateDispatchLedger(
  raw: string | undefined,
  next: DispatchLedgerEntry,
): string {
  const entries = parseDispatchLedger(raw);
  const index = entries.findIndex((entry) => entry.id === next.id);
  if (index >= 0) {
    const current = entries[index]!;
    if (current.state === "sent") return formatDispatchLedger(entries);
    entries[index] = { ...current, ...next, retries: (current.retries ?? 0) + (next.state === "pending" ? 1 : 0) };
  } else {
    entries.push(next);
  }
  return formatDispatchLedger(entries);
}

const ORDER_PREFIX = /^progress\s*:\s*control\s*:\s*order\s*:\s*/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TOKEN = /^[^\s=]+$/;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const KINDS = new Set<string>(ORDER_KINDS);
const CLASSES = new Set<string>(PROMPT_CLASSES);
const INITIATORS = new Set<string>(PROMPT_INITIATORS);
const PROMPT_PREFIX = /^PROGRESS\s*:\s*PROMPT\s*:/i;
const NAME_ENCODED_MAX = PROMPT_NAME_MAX_LENGTH * 12;

/** Encode a display name as one whitespace/`=`-free token; undefined if invalid. */
export function encodePromptName(name: string): string | undefined {
  if (typeof name !== "string") return undefined;
  const trimmed = name.trim();
  if (!trimmed || [...trimmed].length > PROMPT_NAME_MAX_LENGTH) return undefined;
  if (/[\u0000-\u001f\u007f:]/.test(trimmed)) return undefined;
  try {
    const encoded = encodeURIComponent(trimmed);
    return encoded.length <= NAME_ENCODED_MAX ? encoded : undefined;
  } catch {
    return undefined;
  }
}

function decodePromptName(encoded: string): string | undefined {
  if (encoded.length > NAME_ENCODED_MAX) return undefined;
  try {
    const name = decodeURIComponent(encoded);
    // Canonical form only, so one name has one encoding.
    return encodePromptName(name) === encoded && name === name.trim() ? name : undefined;
  } catch {
    return undefined;
  }
}

/** Validate a descriptor without throwing. */
export function isPromptDescriptor(value: unknown): value is PromptDescriptor {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Partial<PromptDescriptor>;
  return (
    typeof v.promptClass === "string" &&
    CLASSES.has(v.promptClass) &&
    typeof v.initiator === "string" &&
    INITIATORS.has(v.initiator) &&
    typeof v.name === "string" &&
    encodePromptName(v.name) !== undefined &&
    (v.hash === undefined || (typeof v.hash === "string" && PROMPT_HASH_PATTERN.test(v.hash)))
  );
}

/** Exact, single-line public audit grammar. Invalid input never throws. */
export function formatPromptComment(value: unknown): string | undefined {
  try {
    if (!isPromptDescriptor(value)) return undefined;
    return `PROGRESS: PROMPT: ${value.promptClass}: ${value.initiator}: ${value.name.trim()}`;
  } catch {
    return undefined;
  }
}

/** Parse one exact public record without throwing or accepting extra fields. */
export function parsePromptCommentLine(text: string): Pick<
  PromptRecord,
  "promptClass" | "initiator" | "name"
> | undefined {
  try {
    const source = progressMarkerSource(text);
    if (!source) return undefined;
    const match = /^PROGRESS: PROMPT: ([A-Z]+): (user|system): (.+)$/.exec(source);
    if (!match) return undefined;
    const value = { promptClass: match[1]!, initiator: match[2]!, name: match[3]! };
    if (!isPromptDescriptor(value) || value.name !== value.name.trim()) return undefined;
    return value as Pick<PromptRecord, "promptClass" | "initiator" | "name">;
  } catch {
    return undefined;
  }
}

/** Reserve malformed PROMPT lines for audit; never render them as prose. */
export function isPromptCommentLine(text: string): boolean {
  const source = progressMarkerSource(text);
  return Boolean(source && PROMPT_PREFIX.test(source));
}

export function parsePromptComments(
  comments: readonly unknown[],
  trusted: string | { readonly trustedActor: string },
): PromptRecord[] {
  const trustedActor = typeof trusted === "string" ? trusted : trusted.trustedActor;
  const records: PromptRecord[] = [];
  for (const candidate of comments) {
    if (typeof candidate !== "object" || candidate === null) continue;
    const comment = candidate as Partial<OrderComment>;
    if (typeof comment.text !== "string") continue;
    const parsed = parsePromptCommentLine(comment.text);
    if (!parsed) continue;
    records.push({
      ...parsed,
      trusted: comment.author === trustedActor,
      ...(comment.author !== undefined ? { author: comment.author } : {}),
      ...(comment.createdAt !== undefined ? { createdAt: comment.createdAt } : {}),
      ...(comment.id !== undefined ? { commentId: comment.id } : {}),
    });
  }
  return records;
}

/**
 * Parse the optional descriptor fields. Returns null when the line is
 * malformed (partial, unknown class, bad name or hash) and undefined when it
 * is a legacy line that carries none of them.
 */
function parsePrompt(fields: ReadonlyMap<string, string>): PromptDescriptor | null | undefined {
  const cls = fields.get("class");
  const encodedName = fields.get("name");
  const hash = fields.get("hash");
  const initiator = fields.get("initiator");
  if (cls === undefined && encodedName === undefined && hash === undefined) return undefined;
  if (cls === undefined || !CLASSES.has(cls) || encodedName === undefined) return null;
  const name = decodePromptName(encodedName);
  if (name === undefined) return null;
  if (hash !== undefined && !PROMPT_HASH_PATTERN.test(hash)) return null;
  // Historical CONTROL records predate the initiator contract. Keep their
  // technical order readable, but never reclassify them as public prompts.
  if (initiator === undefined) return undefined;
  if (!INITIATORS.has(initiator)) return null;
  return {
    promptClass: cls as PromptClass,
    initiator: initiator as PromptInitiator,
    name,
    ...(hash !== undefined ? { hash } : {}),
  };
}

const LEGACY_CLASS: Partial<Record<OrderKind, PromptClass>> = {
  start: "START",
  resume: "RESUME",
  unblock: "UNBLOCK",
  action: "ACTION",
  nudge: "NUDGE",
};

/**
 * Display classification for a record. Legacy records get a clearly marked
 * `source: "legacy"` hint derived only from their order kind; it is never
 * treated as an explicit claim by summaries.
 */
export function promptDisplay(record: Pick<OrderRecord, "kind" | "prompt">): PromptDisplay {
  if (record.prompt) {
    return {
      promptClass: record.prompt.promptClass,
      initiator: record.prompt.initiator,
      name: record.prompt.name,
      source: "explicit",
    };
  }
  const legacy = LEGACY_CLASS[record.kind];
  return { ...(legacy ? { promptClass: legacy } : {}), name: record.kind, source: "legacy" };
}

/** Keep the episode grammar in one place for every dispatch path. */
export function episodeOf(phase: string, revision: string): string {
  return `${phase}@${revision}`;
}

/** True for a line in the reserved order-record namespace, even when malformed. */
export function isOrderCommentLine(text: string): boolean {
  const source = progressMarkerSource(text);
  return Boolean(source && ORDER_PREFIX.test(source));
}

/**
 * True when every non-empty line is an order marker. Such a comment belongs
 * to the dispatch-order view, never the untagged Comments tab. A malformed
 * order is still reserved: rendering it as an ordinary report could forge one.
 */
export function isOrderOnlyComment(text: string): boolean {
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== "");
  return lines.length > 0 && lines.every(isOrderCommentLine);
}

function token(value: string | undefined): value is string {
  return value !== undefined && TOKEN.test(value);
}

function isoTimestamp(value: string | undefined): value is string {
  if (!token(value)) return false;
  return ISO_TIMESTAMP.test(value) && Number.isFinite(Date.parse(value));
}

function parseFields(body: string): Map<string, string> | undefined {
  const fields = new Map<string, string>();
  let index = 0;
  const field = /([A-Za-z][A-Za-z0-9_.-]*)\s*=\s*([^\s=]+)/g;
  while (index < body.length) {
    while (/\s/.test(body[index] ?? "")) index += 1;
    if (index >= body.length) break;
    field.lastIndex = index;
    const match = field.exec(body);
    if (!match || match.index !== index) return undefined;
    const key = match[1]!.toLowerCase();
    const value = match[2]!;
    const previous = fields.get(key);
    if (previous !== undefined && previous !== value) return undefined;
    fields.set(key, value);
    index = field.lastIndex;
  }
  return fields;
}

interface ParsedLine {
  readonly kind: "intent" | "outcome";
  readonly fields: ReadonlyMap<string, string>;
}

function parseOrderLine(text: string): ParsedLine | undefined {
  const source = progressMarkerSource(text);
  if (!source) return undefined;
  const match = ORDER_PREFIX.exec(source);
  if (!match) return undefined;
  const fields = parseFields(source.slice(match[0].length));
  if (!fields) return undefined;

  const id = fields.get("id");
  const state = fields.get("state");
  if (!token(id) || !UUID.test(id) || !state) return undefined;

  if (state === "pending") {
    const kind = fields.get("kind");
    const phase = fields.get("phase");
    const episode = fields.get("episode");
    const sessionKey = fields.get("session");
    const from = fields.get("from");
    const at = fields.get("at");
    if (
      !kind ||
      !KINDS.has(kind) ||
      !token(phase) ||
      !token(episode) ||
      !episode.startsWith(`${phase}@`) ||
      episode.length === phase.length + 1 ||
      !token(sessionKey) ||
      !token(from) ||
      !isoTimestamp(at)
    ) {
      return undefined;
    }
    if (parsePrompt(fields) === null) return undefined;
    return { kind: "intent", fields };
  }

  if (state === "sent" || state === "failed") {
    if (state === "failed" && !token(fields.get("reason"))) return undefined;
    return { kind: "outcome", fields };
  }
  return undefined;
}

/** Parse one comment line without ever throwing. */
export function parseOrderCommentLine(text: string):
  | { readonly kind: "intent"; readonly intent: OrderIntent }
  | { readonly kind: "outcome"; readonly outcome: OrderOutcome }
  | undefined {
  try {
    const parsed = parseOrderLine(text);
    if (!parsed) return undefined;
    const fields = parsed.fields;
    if (parsed.kind === "intent") {
      const prompt = parsePrompt(fields);
      return {
        kind: "intent",
        intent: {
          ...(prompt ? { prompt } : {}),
          id: fields.get("id")!,
          kind: fields.get("kind") as OrderKind,
          phase: fields.get("phase")!,
          episode: fields.get("episode")!,
          sessionKey: fields.get("session")!,
          from: fields.get("from")!,
          at: fields.get("at")!,
        },
      };
    }
    const state = fields.get("state") as "sent" | "failed";
    if (state === "failed") {
      return {
        kind: "outcome",
        outcome: {
          id: fields.get("id")!,
          state,
          reason: fields.get("reason")!,
        },
      };
    }
    return {
      kind: "outcome",
      outcome: {
        id: fields.get("id")!,
        state,
      },
    };
  } catch {
    return undefined;
  }
}

/**
 * Format a pending intent. A descriptor that fails validation is dropped from
 * the line only if absent; an invalid one throws so no unlabeled record is
 * written by mistake (callers check `isPromptDescriptor` first).
 */
export function formatOrderIntent(intent: OrderIntent): string {
  const prompt: string[] = [];
  if (intent.prompt !== undefined) {
    const name = isPromptDescriptor(intent.prompt) ? encodePromptName(intent.prompt.name) : undefined;
    if (name === undefined) throw new TypeError("Invalid prompt descriptor");
    prompt.push(
      `class=${intent.prompt.promptClass}`,
      `initiator=${intent.prompt.initiator}`,
      `name=${name}`,
    );
    if (intent.prompt.hash !== undefined) prompt.push(`hash=${intent.prompt.hash}`);
  }
  return [
    "PROGRESS: CONTROL: ORDER:",
    `id=${intent.id}`,
    `kind=${intent.kind}`,
    `phase=${intent.phase}`,
    `episode=${intent.episode}`,
    `session=${intent.sessionKey}`,
    `from=${intent.from}`,
    `at=${intent.at}`,
    ...prompt,
    "state=pending",
  ].join(" ");
}

export function formatOrderOutcome(outcome: OrderOutcome): string {
  const reason = outcome.state === "failed" ? ` reason=${outcome.reason}` : "";
  return `PROGRESS: CONTROL: ORDER: id=${outcome.id} state=${outcome.state}${reason}`;
}

interface Accumulator {
  intent?: OrderIntent;
  trusted: boolean;
  author?: string;
  commentAt?: string;
  contradictoryIntent: boolean;
  outcomes: Set<"sent" | "failed">;
  reason?: string;
}

function sameIntent(left: OrderIntent, right: OrderIntent): boolean {
  return (
    left.id === right.id &&
    left.kind === right.kind &&
    left.phase === right.phase &&
    left.episode === right.episode &&
    left.sessionKey === right.sessionKey &&
    left.from === right.from &&
    left.at === right.at &&
    left.prompt?.promptClass === right.prompt?.promptClass &&
    left.prompt?.initiator === right.prompt?.initiator &&
    left.prompt?.name === right.prompt?.name &&
    left.prompt?.hash === right.prompt?.hash
  );
}

function newestTime(previous: string | undefined, candidate: string | undefined): string | undefined {
  if (!isoTimestamp(candidate)) return previous;
  if (!previous) return candidate;
  return Date.parse(candidate) >= Date.parse(previous) ? candidate : previous;
}

/**
 * Parse and collapse comments by order id. Only lines written by `trustedActor`
 * participate in a trusted record; a matching id written by a foreign actor
 * cannot replace or contradict that record.
 */
export function parseOrderComments(
  comments: readonly unknown[],
  trusted: string | { readonly trustedActor: string },
): OrderRecord[] {
  const orders = new Map<string, Accumulator>();
  const trustedActor = typeof trusted === "string" ? trusted : trusted.trustedActor;

  for (const candidate of comments) {
    if (typeof candidate !== "object" || candidate === null) continue;
    const comment = candidate as Partial<OrderComment>;
    if (typeof comment.text !== "string") continue;
    const trusted = comment.author === trustedActor;
    for (const line of comment.text.split(/\r?\n/)) {
      const parsed = parseOrderCommentLine(line);
      if (!parsed) continue;
      const id = parsed.kind === "intent" ? parsed.intent.id : parsed.outcome.id;
      let order = orders.get(id);

      // Trusted records are authoritative for a duplicated id. Foreign data
      // with the same id is audit-only and cannot mutate a trusted order.
      if (order && order.trusted && !trusted) continue;
      if (order && !order.trusted && trusted) {
        order = {
          trusted,
          author: comment.author,
          contradictoryIntent: false,
          outcomes: new Set(),
        };
        orders.set(id, order);
      }
      if (!order) {
        order = {
          trusted,
          author: comment.author,
          contradictoryIntent: false,
          outcomes: new Set(),
        };
        orders.set(id, order);
      }
      order.commentAt = newestTime(order.commentAt, comment.createdAt);
      if (parsed.kind === "intent") {
        if (order.intent && !sameIntent(order.intent, parsed.intent)) order.contradictoryIntent = true;
        else if (!order.intent) order.intent = parsed.intent;
      } else {
        order.outcomes.add(parsed.outcome.state);
        if (parsed.outcome.state === "failed") order.reason = parsed.outcome.reason;
      }
    }
  }

  const records: OrderRecord[] = [];
  for (const order of orders.values()) {
    if (!order.intent) continue;
    const contradictory = order.contradictoryIntent || order.outcomes.size > 1;
    const state: OrderState = contradictory
      ? "unknown"
      : order.outcomes.has("sent")
        ? "sent"
        : order.outcomes.has("failed")
          ? "failed"
          : "pending";
    records.push({
      ...order.intent,
      state,
      trusted: order.trusted,
      ...(order.author !== undefined ? { author: order.author } : {}),
      ...(order.reason !== undefined ? { reason: order.reason } : {}),
      ...(order.commentAt !== undefined ? { commentAt: order.commentAt } : {}),
    });
  }
  return records;
}

function matches(record: OrderRecord, query: OrderIdentity): boolean {
  return (
    record.episode === query.episode &&
    record.kind === query.kind &&
    record.sessionKey === query.sessionKey
  );
}

function newest(
  records: readonly OrderRecord[],
  query: OrderIdentity,
  state: OrderState,
): OrderRecord | undefined {
  let result: OrderRecord | undefined;
  for (const record of records) {
    if (!record.trusted || record.state !== state || !matches(record, query)) continue;
    if (!result) {
      result = record;
      continue;
    }
    const nextTime = Date.parse(record.commentAt ?? record.at);
    const resultTime = Date.parse(result.commentAt ?? result.at);
    if (nextTime > resultTime) result = record;
  }
  return result;
}

/** Newest trusted delivery confirmation for this exact episode/action/session. */
export function latestReceipt(
  records: readonly OrderRecord[],
  query: OrderIdentity,
): OrderRecord | undefined {
  return newest(records, query, "sent");
}

/** Pending work is deliberately separate from a confirmed delivery receipt. */
export function latestPending(
  records: readonly OrderRecord[],
  query: OrderIdentity,
): OrderRecord | undefined {
  return newest(records, query, "pending");
}

/** Per-state totals. `sent` is exact; other states never feed into it. */
export interface PromptCounts {
  readonly sent: number;
  readonly pending: number;
  readonly failed: number;
  readonly uncertain: number;
}

export interface PromptSummaryQuery {
  readonly promptClass?: PromptClass;
  readonly initiator?: PromptInitiator;
  readonly name?: string;
  readonly sessionKey?: string;
  readonly episode?: string;
  /** Inclusive ISO bounds on the intent timestamp. Invalid bounds match nothing. */
  readonly since?: string;
  readonly until?: string;
}

export interface PromptSummary {
  readonly totals: PromptCounts;
  /** Explicit classes only; legacy records are not assigned a class. */
  readonly byClass: ReadonlyMap<PromptClass, PromptCounts>;
  readonly byInitiator: ReadonlyMap<PromptInitiator, PromptCounts>;
  readonly byName: ReadonlyMap<string, PromptCounts>;
  readonly bySession: ReadonlyMap<string, PromptCounts>;
  readonly byEpisode: ReadonlyMap<string, PromptCounts>;
  /** Trusted records without a descriptor, kept separate and never class-attributed. */
  readonly legacy: PromptCounts;
  /** Foreign-author records seen and excluded from every count. */
  readonly ignoredUntrusted: number;
}

interface MutableCounts {
  sent: number;
  pending: number;
  failed: number;
  uncertain: number;
}

function emptyCounts(): MutableCounts {
  return { sent: 0, pending: 0, failed: 0, uncertain: 0 };
}

function bump(map: Map<string, MutableCounts>, key: string, state: OrderState): void {
  let counts = map.get(key);
  if (!counts) {
    counts = emptyCounts();
    map.set(key, counts);
  }
  add(counts, state);
}

function add(counts: MutableCounts, state: OrderState): void {
  if (state === "sent") counts.sent += 1;
  else if (state === "pending") counts.pending += 1;
  else if (state === "failed") counts.failed += 1;
  else counts.uncertain += 1;
}

/**
 * Pure, dependency-free summary over parsed records. Only trusted records are
 * counted; the same retry id collapses to one record in `parseOrderComments`,
 * so retries and duplicate outcomes cannot inflate totals, and contradictory
 * outcomes are `uncertain`, never `sent`.
 */
export function summarizePrompts(
  records: readonly OrderRecord[],
  query: PromptSummaryQuery = {},
): PromptSummary {
  const totals = emptyCounts();
  const legacy = emptyCounts();
  const byClass = new Map<string, MutableCounts>();
  const byInitiator = new Map<string, MutableCounts>();
  const byName = new Map<string, MutableCounts>();
  const bySession = new Map<string, MutableCounts>();
  const byEpisode = new Map<string, MutableCounts>();
  let ignoredUntrusted = 0;

  const boundsValid =
    (query.since === undefined || isoTimestamp(query.since)) &&
    (query.until === undefined || isoTimestamp(query.until));
  const since = query.since !== undefined ? Date.parse(query.since) : undefined;
  const until = query.until !== undefined ? Date.parse(query.until) : undefined;

  for (const record of records) {
    if (!record.trusted) {
      ignoredUntrusted += 1;
      continue;
    }
    if (!boundsValid) continue;
    if (query.sessionKey !== undefined && record.sessionKey !== query.sessionKey) continue;
    if (query.episode !== undefined && record.episode !== query.episode) continue;
    if (query.promptClass !== undefined && record.prompt?.promptClass !== query.promptClass) continue;
    if (query.initiator !== undefined && record.prompt?.initiator !== query.initiator) continue;
    if (query.name !== undefined && record.prompt?.name !== query.name) continue;
    const time = Date.parse(record.at);
    if (since !== undefined && !(time >= since)) continue;
    if (until !== undefined && !(time <= until)) continue;

    add(totals, record.state);
    bump(bySession, record.sessionKey, record.state);
    bump(byEpisode, record.episode, record.state);
    if (record.prompt) {
      bump(byClass, record.prompt.promptClass, record.state);
      bump(byInitiator, record.prompt.initiator, record.state);
      bump(byName, record.prompt.name, record.state);
    } else {
      add(legacy, record.state);
    }
  }

  return {
    totals,
    byClass: byClass as ReadonlyMap<PromptClass, PromptCounts>,
    byInitiator: byInitiator as ReadonlyMap<PromptInitiator, PromptCounts>,
    byName,
    bySession,
    byEpisode,
    legacy,
    ignoredUntrusted,
  };
}

export interface PublicPromptSummary {
  readonly sent: number;
  readonly byClass: ReadonlyMap<PromptClass, number>;
  readonly byInitiator: ReadonlyMap<PromptInitiator, number>;
  readonly byName: ReadonlyMap<string, number>;
  readonly ignoredUntrusted: number;
}

/** Counts only exact, trusted public records; technical states never enter. */
export function summarizePromptComments(
  records: readonly PromptRecord[],
  query: Pick<PromptSummaryQuery, "promptClass" | "initiator" | "name" | "since" | "until"> = {},
): PublicPromptSummary {
  const byClass = new Map<PromptClass, number>();
  const byInitiator = new Map<PromptInitiator, number>();
  const byName = new Map<string, number>();
  let sent = 0;
  let ignoredUntrusted = 0;
  const boundsValid =
    (query.since === undefined || isoTimestamp(query.since)) &&
    (query.until === undefined || isoTimestamp(query.until));
  const since = query.since === undefined ? undefined : Date.parse(query.since);
  const until = query.until === undefined ? undefined : Date.parse(query.until);
  for (const record of records) {
    if (!record.trusted) {
      ignoredUntrusted += 1;
      continue;
    }
    if (!boundsValid) continue;
    if (query.promptClass !== undefined && record.promptClass !== query.promptClass) continue;
    if (query.initiator !== undefined && record.initiator !== query.initiator) continue;
    if (query.name !== undefined && record.name !== query.name) continue;
    const time = record.createdAt === undefined ? Number.NaN : Date.parse(record.createdAt);
    if (since !== undefined && !(time >= since)) continue;
    if (until !== undefined && !(time <= until)) continue;
    sent += 1;
    byClass.set(record.promptClass, (byClass.get(record.promptClass) ?? 0) + 1);
    byInitiator.set(record.initiator, (byInitiator.get(record.initiator) ?? 0) + 1);
    byName.set(record.name, (byName.get(record.name) ?? 0) + 1);
  }
  return { sent, byClass, byInitiator, byName, ignoredUntrusted };
}
