import { isOrderCommentLine, isPromptCommentLine } from "./order-record.ts";
import { parseDeliveryRecords, parseFinalDeliveryRecords } from "./delivery-records.ts";
import { progressMarkerSource } from "./progress-marker.ts";

/**
 * The progress convention: agents report how a ticket is going through ordinary
 * comments, with a marker at the start. bd stores plain text, so this is a
 * convention in the text, never a schema; nothing enforces it.
 *
 * Recognised forms, case-insensitive, after arbitrary same-line prefixes:
 *
 *   PROGRESS: <body>
 *   PROGRESS: TEXT: <body>
 *   PROGRESS: BLOCKED: TEXT: <body>
 *   PROGRESS: BLOCKED: QUESTION: <body>
 *   PROGRESS: BLOCKED: ANSWER: <n>: <body>
 *
 * The longest matching prefix is stripped and the rest is the readable body.
 * A comment without a recognised marker is not a progress report.
 */

export type ProgressKind =
  | "progress"
  | "blocked-text"
  | "blocked-question"
  | "blocked-answer"
  | "check"
  | "review"
  | "delivery"
  | "delivery-legacy"
  | "malformed-record";

export interface ProgressEntry {
  readonly kind: ProgressKind;
  /** The marker removed, trimmed. Empty bodies are not entries. */
  readonly body: string;
  /** Question number for `blocked-answer`, taken from the comment. */
  readonly number?: number;
  readonly sha?: string;
  readonly result?: "OK" | "FAILED";
  readonly deliveryOutcome?: "INTEGRATED" | "VERIFIED";
  readonly source?: string;
  readonly targetBranch?: string;
  readonly resultingSha?: string;
  readonly checks?: string;
  readonly limitations?: string;
  readonly verificationResult?: string;
}

interface Rule {
  readonly kind: ProgressKind;
  readonly pattern: RegExp;
  readonly numbered?: boolean;
}

const INLINE_BLOCKED_MARKER =
  /progress:\s*blocked:\s*(?:answer:\s*\d+\s*:|text:|question:)\s*/gi;

// Ordered longest-first: the answer form carries a number before its body.
const RULES: readonly Rule[] = [
  {
    kind: "blocked-answer",
    pattern: /^progress:\s*blocked:\s*answer:\s*(\d+)\s*:\s*/i,
    numbered: true,
  },
  { kind: "blocked-text", pattern: /^progress:\s*blocked:\s*text:\s*/i },
  { kind: "blocked-question", pattern: /^progress:\s*blocked:\s*question:\s*/i },
  { kind: "progress", pattern: /^progress:\s*text:\s*/i },
  { kind: "progress", pattern: /^progress:\s*/i },
];

/** Marker match for one text, with everything the body would keep. */
function matchMarker(text: string): { rule: Rule; match: RegExpExecArray; source: string } | undefined {
  const source = progressMarkerSource(text);
  if (!source) return undefined;
  // CONTROL and PROMPT are reserved sibling namespaces, not agent progress.
  // Their own grammars own malformed and partial records even with a prefix.
  if (isOrderCommentLine(source) || isPromptCommentLine(source)) return undefined;
  for (const rule of RULES) {
    const match = rule.pattern.exec(source);
    if (!match) continue;
    // A marker-shaped suffix is not a plain progress body. This keeps
    // unsupported kinds such as PROGRESS: UNKNOWN: ... from becoming a
    // generic report while retaining ordinary prose bodies.
    if (rule.kind === "progress" && rule === RULES[RULES.length - 1]) {
      const body = source.slice(match[0].length);
      if (/^\s*(?!PROGRESS\s*:)[A-Z][A-Z0-9_-]*\s*:/i.test(body)) continue;
    }
    return { rule, match, source };
  }
  return undefined;
}

/** One comment text to a progress entry, or undefined when it is not one. */
export function parseProgressComment(text: string): ProgressEntry | undefined {
  const found = matchMarker(text);
  if (!found) return undefined;
  const source = found.source;
  const body = source.slice(found.match[0].length).trim();
  if (!body) return undefined;
  const number = found.rule.numbered ? Number(found.match[1]) : undefined;
  return {
    kind: found.rule.kind,
    body,
    ...(number !== undefined && Number.isFinite(number) ? { number } : {}),
  };
}

/**
 * `bd comment` is often invoked with one argument, so blocked entries that were
 * logically separate may still share one physical line. Split only recognized
 * blocked markers, and only after a blocked marker starts the line. Ordinary
 * progress prose containing marker-like text must remain one body.
 */
function splitInlineBlockedMarkers(line: string): string[] {
  const first = matchMarker(line);
  if (!first || !first.rule.kind.startsWith("blocked-")) return [line];

  const source = first.source;
  const markerPattern = new RegExp(INLINE_BLOCKED_MARKER.source, INLINE_BLOCKED_MARKER.flags);
  const markers = Array.from(source.matchAll(markerPattern));
  if (markers.length < 2 || markers[0]?.index !== 0) return [line];

  return markers.map((marker, index) => {
    const start = marker.index;
    const end = markers[index + 1]?.index ?? source.length;
    return source.slice(start, end).trim();
  });
}

/**
 * Every entry in one comment, line by line, in order. A single comment may carry
 * a block explanation and several questions.
 */
export function parseProgressEntries(text: string): ProgressEntry[] {
  const finalDelivery = parseFinalDeliveryRecords([{ id: "progress", created_at: "", text }]);
  if (finalDelivery.records.length > 0) {
    const record = finalDelivery.records[0]!;
    if (record.outcome === "INTEGRATED") {
      return [{
        kind: "delivery",
        body: record.checks,
        deliveryOutcome: record.outcome,
        source: record.source,
        targetBranch: record.targetBranch,
        resultingSha: record.resultingSha,
        checks: record.checks,
        limitations: record.limitations,
      }];
    }
    return [{
      kind: "delivery",
      body: record.result,
      deliveryOutcome: record.outcome,
      verificationResult: record.result,
      limitations: record.limitations,
    }];
  }
  if (finalDelivery.diagnostics.some((entry) => entry.code === "delivery_record_malformed")) {
    const marker = /PROGRESS\s*:\s*DELIVERY\s*:/i.exec(text);
    return [{ kind: "malformed-record", body: marker ? text.slice(marker.index).trim() : text.trim() }];
  }
  const delivery = parseDeliveryRecords([{ id: "progress", created_at: "", text }]);
  if (delivery.records.length > 0) {
    const record = delivery.records[0]!;
    return [{
      kind: record.kind,
      body: record.text,
      sha: record.sha,
      result: record.result,
    }];
  }
  if (delivery.diagnostics.some((entry) => entry.code === "record_malformed")) {
    const marker = /PROGRESS\s*:\s*(?:CHECK|REVIEW)\s*:/i.exec(text);
    return [{ kind: "malformed-record", body: marker ? text.slice(marker.index).trim() : text.trim() }];
  }
  const physicalLines = text.split(/\r?\n/);
  const lines = physicalLines.flatMap(splitInlineBlockedMarkers);
  const perLine = lines.map((line) => parseProgressComment(line)).filter(Boolean) as ProgressEntry[];
  // Several marked lines: one entry each, in order.
  if (perLine.length > 1) return perLine;
  if (perLine.length === 0) return [];
  // Empty inline blocked markers are still split boundaries; do not recover the
  // original marker text through the single-report continuation fallback.
  if (lines.length > physicalLines.length) return perLine;

  // Exactly one marked line means the comment is one report; continuation lines
  // that carry no marker belong to its body rather than being dropped.
  const found = matchMarker(text);
  if (!found) return perLine;
  const source = found.source;
  const body = source.slice(found.match[0].length).trim();
  if (!body) return perLine;
  const number = found.rule.numbered ? Number(found.match[1]) : undefined;
  return [
    {
      kind: found.rule.kind,
      body,
      ...(number !== undefined && Number.isFinite(number) ? { number } : {}),
    },
  ];
}

/**
 * Display-only compatibility for tickets closed before final delivery comments.
 * New code never emits this form; a valid DELIVERY comment always takes priority.
 */
export function parseLegacyDeliveryProgress(notes: string | undefined): ProgressEntry[] {
  if (!notes) return [];
  const entries: ProgressEntry[] = [];
  for (const line of notes.split(/\r?\n/)) {
    const match = /^\s*DELIVERY\s*:\s*(\S(?:.*\S)?|\S)$/i.exec(line);
    if (match?.[1]) entries.push({ kind: "delivery-legacy", body: match[1].trim() });
  }
  return entries;
}
