/** Pure parser and reducer for comment-based delivery records. */

import { progressMarkerSource } from "./progress-marker.ts";
import { parseDeliveryActor } from "./delivery-actors.ts";

export type DeliveryRecordKind = "check" | "review";
export type DeliveryRecordResult = "OK" | "FAILED";

export interface DeliveryCommentInput {
  readonly id: string;
  readonly text: string;
  readonly created_at: string;
  readonly author?: string;
}

export interface DeliveryRecord {
  readonly kind: DeliveryRecordKind;
  readonly sha: string;
  readonly result: DeliveryRecordResult;
  readonly text: string;
  readonly commentId: string;
  readonly createdAt: string;
  readonly author?: string;
}

export interface DeliveryRecordDiagnostic {
  readonly code: "record_malformed" | "record_sha_unresolved" | "comments_unavailable";
  readonly message: string;
  readonly commentId?: string;
  readonly kind?: DeliveryRecordKind;
  readonly author?: string;
}

export interface DeliveryRecordParseResult {
  readonly records: readonly DeliveryRecord[];
  readonly diagnostics: readonly DeliveryRecordDiagnostic[];
}

export type FinalDeliveryOutcome = "INTEGRATED" | "VERIFIED";

export interface FinalDeliveryRecordBase {
  readonly outcome: FinalDeliveryOutcome;
  readonly commentId: string;
  readonly createdAt: string;
  readonly author?: string;
  readonly limitations: string;
}

export interface IntegratedDeliveryRecord extends FinalDeliveryRecordBase {
  readonly outcome: "INTEGRATED";
  readonly source: string;
  readonly targetBranch: string;
  readonly resultingSha: string;
  readonly checks: string;
}

export interface VerifiedDeliveryRecord extends FinalDeliveryRecordBase {
  readonly outcome: "VERIFIED";
  readonly result: string;
}

export type FinalDeliveryRecord = IntegratedDeliveryRecord | VerifiedDeliveryRecord;

export interface FinalDeliveryDiagnostic {
  readonly code: "delivery_record_malformed";
  readonly message: string;
  readonly commentId: string;
  readonly author?: string;
}

export interface FinalDeliveryParseResult {
  readonly records: readonly FinalDeliveryRecord[];
  readonly diagnostics: readonly FinalDeliveryDiagnostic[];
}

const RECORD_START = /^PROGRESS\s*:\s*(CHECK|REVIEW)\s*:/i;
const RECORD = /^\s*PROGRESS\s*:\s*(CHECK|REVIEW)\s*:\s*([0-9a-f]{7,40})\s*:\s*(OK|FAILED)\s*:\s*(\S(?:[\s\S]*\S)?|\S?)\s*$/i;
const FINAL_DELIVERY_START = /^PROGRESS\s*:\s*DELIVERY\s*:/i;
const FINAL_INTEGRATED = /^\s*PROGRESS\s*:\s*DELIVERY\s*:\s*INTEGRATED\s*:\s*source=([0-9a-f]{7,64})\s*:\s*target=([^\s:@]+)@([0-9a-f]{7,64})\s*:\s*checks=(.+?)\s*:\s*limitations=(.+)\s*$/i;
const FINAL_VERIFIED = /^\s*PROGRESS\s*:\s*DELIVERY\s*:\s*VERIFIED\s*:\s*result=(.+?)\s*:\s*limitations=(.+)\s*$/i;
const MAX_DELIVERY_FIELD = 1000;

function deliveryField(value: string): string | undefined {
  const text = value.trim();
  return text && text.length <= MAX_DELIVERY_FIELD && !/[\u0000-\u001f\u007f]/.test(text)
    ? text
    : undefined;
}

/** Canonical final evidence for repository-changing delivery. */
export function formatIntegratedDeliveryRecord(input: {
  readonly source: string;
  readonly targetBranch: string;
  readonly resultingSha: string;
  readonly checks: string;
  readonly limitations: string;
}): string {
  const source = deliveryField(input.source);
  const targetBranch = deliveryField(input.targetBranch);
  const resultingSha = deliveryField(input.resultingSha);
  const checks = deliveryField(input.checks);
  const limitations = deliveryField(input.limitations);
  if (!source || !/^[0-9a-f]{7,64}$/i.test(source) ||
      !targetBranch || /[\s:@]/.test(targetBranch) ||
      !resultingSha || !/^[0-9a-f]{7,64}$/i.test(resultingSha) ||
      !checks || /\blimitations=/i.test(checks) || !limitations) {
    throw new TypeError("Invalid integrated delivery record fields");
  }
  return `PROGRESS: DELIVERY: INTEGRATED: source=${source.toLowerCase()}: target=${targetBranch}@${resultingSha.toLowerCase()}: checks=${checks}: limitations=${limitations}`;
}

/** Canonical final evidence for work that requires no integration. */
export function formatVerifiedDeliveryRecord(input: {
  readonly result: string;
  readonly limitations: string;
}): string {
  const result = deliveryField(input.result);
  const limitations = deliveryField(input.limitations);
  if (!result || /\blimitations=/i.test(result) || !limitations) {
    throw new TypeError("Invalid verified delivery record fields");
  }
  return `PROGRESS: DELIVERY: VERIFIED: result=${result}: limitations=${limitations}`;
}

function finalDeliverySource(lines: readonly string[], index: number): string | undefined {
  const line = lines[index];
  const source = line === undefined ? undefined : progressMarkerSource(line);
  return source && FINAL_DELIVERY_START.test(source) ? source : undefined;
}

/** Parse one validated final-delivery event per comment. */
export function parseFinalDeliveryRecords(comments: readonly DeliveryCommentInput[]): FinalDeliveryParseResult {
  const records: FinalDeliveryRecord[] = [];
  const diagnostics: FinalDeliveryDiagnostic[] = [];
  for (const comment of [...comments].toSorted(compareComments)) {
    const lines = comment.text.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const source = finalDeliverySource(lines, index);
      if (!source) continue;
      const continuation: string[] = [];
      for (let next = index + 1; next < lines.length; next += 1) {
        if (finalDeliverySource(lines, next)) break;
        continuation.push(lines[next] ?? "");
      }
      const combined = [source, ...continuation].join("\n").trim();
      const integrated = FINAL_INTEGRATED.exec(combined);
      const verified = integrated ? undefined : FINAL_VERIFIED.exec(combined);
      const base = {
        commentId: comment.id,
        createdAt: comment.created_at,
        ...(typeof comment.author === "string" && comment.author ? { author: comment.author } : {}),
      };
      if (integrated) {
        const checks = deliveryField(integrated[4] ?? "");
        const limitations = deliveryField(integrated[5] ?? "");
        if (!checks || !limitations || /\blimitations=/i.test(checks)) {
          // Fall through to the single malformed diagnostic below.
        } else {
          records.push({
            ...base,
            outcome: "INTEGRATED",
            source: integrated[1]!.toLowerCase(),
            targetBranch: integrated[2]!,
            resultingSha: integrated[3]!.toLowerCase(),
            checks,
            limitations,
          });
          break;
        }
      } else if (verified) {
        const result = deliveryField(verified[1] ?? "");
        const limitations = deliveryField(verified[2] ?? "");
        if (!result || !limitations || /\blimitations=/i.test(result)) {
          // Fall through to the single malformed diagnostic below.
        } else {
          records.push({ ...base, outcome: "VERIFIED", result, limitations });
          break;
        }
      }
      diagnostics.push({
        code: "delivery_record_malformed",
        commentId: comment.id,
        message: `Comment ${comment.id} contains a malformed final delivery record`,
        ...(typeof comment.author === "string" && comment.author ? { author: comment.author } : {}),
      });
      break;
    }
  }
  return { records, diagnostics };
}

function deliveryRecordSource(lines: readonly string[], index: number): string | undefined {
  const line = lines[index];
  const source = line === undefined ? undefined : progressMarkerSource(line);
  return source && RECORD_START.test(source) ? source : undefined;
}

function compareComments(left: DeliveryCommentInput, right: DeliveryCommentInput): number {
  const byTime = left.created_at.localeCompare(right.created_at);
  return byTime !== 0 ? byTime : left.id.localeCompare(right.id);
}

/** One valid record per comment; continuation lines follow the first marker. */
export function parseDeliveryRecords(comments: readonly DeliveryCommentInput[]): DeliveryRecordParseResult {
  const records: DeliveryRecord[] = [];
  const diagnostics: DeliveryRecordDiagnostic[] = [];
  for (const comment of [...comments].toSorted(compareComments)) {
    const lines = comment.text.split(/\r?\n/);
    let marker = -1;
    let recorded = false;
    for (let index = 0; index < lines.length; index += 1) {
      const source = deliveryRecordSource(lines, index);
      if (!source) continue;
      marker = index;
      recorded = true;
      const continuation: string[] = [];
      for (let next = index + 1; next < lines.length; next += 1) {
        if (deliveryRecordSource(lines, next)) break;
        continuation.push(lines[next] ?? "");
      }
      const combined = [source, ...continuation].join("\n").trim();
      const match = RECORD.exec(combined);
      if (!match || !match[4]?.trim()) {
        const markerMatch = RECORD_START.exec(source);
        diagnostics.push({
          code: "record_malformed",
          commentId: comment.id,
          message: `Comment ${comment.id} contains a malformed delivery record`,
          ...(markerMatch?.[1] ? { kind: markerMatch[1].toLowerCase() as DeliveryRecordKind } : {}),
          ...(typeof comment.author === "string" && comment.author ? { author: comment.author } : {}),
        });
      } else {
        records.push({
          kind: match[1]!.toLowerCase() as DeliveryRecordKind,
          sha: match[2]!.toLowerCase(),
          result: match[3]!.toUpperCase() as DeliveryRecordResult,
          text: match[4]!.trim(),
          commentId: comment.id,
          createdAt: comment.created_at,
          ...(typeof comment.author === "string" && comment.author ? { author: comment.author } : {}),
        });
      }
      break;
    }
    if (!recorded && marker >= 0) {
      // Unreachable guard retained for clarity: non-record comments are ignored.
    }
  }
  return { records, diagnostics };
}

export interface ResolvedDeliveryRecord extends DeliveryRecord {
  readonly resolvedSha: string;
}

export interface ResolveDeliveryRecordsResult {
  readonly records: readonly ResolvedDeliveryRecord[];
  readonly diagnostics: readonly DeliveryRecordDiagnostic[];
}

/** Resolve untrusted record revisions through a host-owned Git callback. */
export async function resolveDeliveryRecords(
  records: readonly DeliveryRecord[],
  resolveCommit: (revision: string) => Promise<string>,
): Promise<ResolveDeliveryRecordsResult> {
  const resolved: ResolvedDeliveryRecord[] = [];
  const diagnostics: DeliveryRecordDiagnostic[] = [];
  for (const record of records) {
    try {
      const resolvedSha = (await resolveCommit(record.sha)).toLowerCase();
      if (!/^[0-9a-f]{40,64}$/.test(resolvedSha)) throw new Error("invalid object id");
      resolved.push({ ...record, resolvedSha });
    } catch {
      diagnostics.push({
        code: "record_sha_unresolved",
        commentId: record.commentId,
        message: `Comment ${record.commentId} names an unknown or ambiguous Git revision`,
        kind: record.kind,
        ...(record.author ? { author: record.author } : {}),
      });
    }
  }
  return { records: resolved, diagnostics };
}

export interface DeliveryRecordState {
  readonly sha: string;
  readonly result: DeliveryRecordResult;
  readonly text: string;
  readonly commentId: string;
  readonly createdAt: string;
  readonly author?: string;
  /** Registered human approval explicitly allowed to override an agent gate. */
  readonly override?: boolean;
}

export function latestDeliveryRecord(
  records: readonly ResolvedDeliveryRecord[],
  kind: DeliveryRecordKind,
  headSha: string,
): DeliveryRecordState | undefined {
  const candidates = records.filter(
    (record) => record.kind === kind && record.resolvedSha === headSha.toLowerCase(),
  );
  const record = candidates.at(-1);
  return record
    ? {
        sha: record.resolvedSha,
        result: record.result,
        text: record.text,
        commentId: record.commentId,
        createdAt: record.createdAt,
        ...(record.author ? { author: record.author } : {}),
      }
    : undefined;
}

export type RejectedDeliveryReviewReason =
  | "review_sha_stale"
  | "review_author_missing"
  | "review_agent_primary_session"
  | "review_agent_run_reused"
  | "review_agent_run_unverifiable"
  | "review_agent_actor_unverified"
  | "review_human_unregistered"
  | "review_author_unknown";

export interface RejectedDeliveryReview {
  readonly commentId: string;
  readonly sha: string;
  readonly author?: string;
  readonly result: DeliveryRecordResult;
  readonly reason: RejectedDeliveryReviewReason;
}

/** Host-owned proof that one exact comment was written through human review RPC. */
export interface RegisteredHumanReview {
  readonly commentId: string;
  /** Expected `openclaw-operator:<profileId>` comment author. */
  readonly operatorActor: string;
  /** Explicit authority to approve despite a missing or failed agent review. */
  readonly override?: boolean;
}

export interface DeliveryReviewAttribution {
  readonly primarySessionKey: string;
  readonly primaryActor: string;
  readonly primaryRunId?: string;
  readonly reviewerSessionKey: string;
  readonly reviewerActor: string;
  readonly reviewerAgentId?: string;
  readonly reviewerRunId?: string;
}

export interface ResolveDeliveryReviewsInput {
  readonly records: readonly ResolvedDeliveryRecord[];
  readonly headSha: string;
  readonly attribution?: DeliveryReviewAttribution;
  /** Registration is authoritative; operator-looking comment authors are not. */
  readonly registeredHumanReviews?: readonly RegisteredHumanReview[];
}

export interface ResolveDeliveryReviewsResult {
  readonly agentReview?: DeliveryRecordState;
  readonly humanReview?: DeliveryRecordState;
  readonly rejectedReviews: readonly RejectedDeliveryReview[];
}

function deliveryRecordState(record: ResolvedDeliveryRecord): DeliveryRecordState {
  return {
    sha: record.resolvedSha,
    result: record.result,
    text: record.text,
    commentId: record.commentId,
    createdAt: record.createdAt,
    ...(record.author ? { author: record.author } : {}),
  };
}

function rejectedReview(
  record: ResolvedDeliveryRecord,
  reason: RejectedDeliveryReviewReason,
): RejectedDeliveryReview {
  return {
    commentId: record.commentId,
    sha: record.resolvedSha,
    result: record.result,
    reason,
    ...(record.author ? { author: record.author } : {}),
  };
}

/**
 * Accepts review records by source without deciding policy composition.
 * Agent failure is sticky; human decisions remain explicitly latest-wins.
 */
export function resolveDeliveryReviews(
  input: ResolveDeliveryReviewsInput,
): ResolveDeliveryReviewsResult {
  const headSha = input.headSha.toLowerCase();
  const attribution = input.attribution;
  const registrations = new Map<string, RegisteredHumanReview>();
  const duplicateRegistrations = new Set<string>();
  for (const registered of input.registeredHumanReviews ?? []) {
    if (registrations.has(registered.commentId)) duplicateRegistrations.add(registered.commentId);
    else registrations.set(registered.commentId, registered);
  }
  const agentRecords: ResolvedDeliveryRecord[] = [];
  const humanRecords: ResolvedDeliveryRecord[] = [];
  const rejectedReviews: RejectedDeliveryReview[] = [];

  for (const record of input.records) {
    if (record.kind !== "review") continue;
    if (record.resolvedSha !== headSha) {
      rejectedReviews.push(rejectedReview(record, "review_sha_stale"));
      continue;
    }
    if (!record.author) {
      rejectedReviews.push(rejectedReview(record, "review_author_missing"));
      continue;
    }
    const parsedAuthor = parseDeliveryActor(record.author);
    if (parsedAuthor?.kind === "operator") {
      const registered = registrations.get(record.commentId);
      if (!registered || duplicateRegistrations.has(record.commentId) || registered.operatorActor !== record.author ||
          parseDeliveryActor(registered.operatorActor)?.kind !== "operator") {
        rejectedReviews.push(rejectedReview(record, "review_human_unregistered"));
        continue;
      }
      humanRecords.push(record);
      continue;
    }
    if (!parsedAuthor || parsedAuthor.kind !== "agent" || parsedAuthor.role !== "reviewer") {
      rejectedReviews.push(rejectedReview(record, record.author === attribution?.primaryActor
        ? "review_agent_primary_session"
        : "review_author_unknown"));
      continue;
    }
    if (!attribution || record.author !== attribution.reviewerActor ||
        parsedAuthor.sessionKey !== attribution.reviewerSessionKey ||
        (attribution.reviewerAgentId && parsedAuthor.agentId !== attribution.reviewerAgentId)) {
      rejectedReviews.push(rejectedReview(record, "review_agent_actor_unverified"));
      continue;
    }
    if (attribution.reviewerSessionKey === attribution.primarySessionKey ||
        attribution.reviewerActor === attribution.primaryActor) {
      rejectedReviews.push(rejectedReview(record, "review_agent_primary_session"));
      continue;
    }
    if (!attribution.reviewerRunId) {
      rejectedReviews.push(rejectedReview(record, "review_agent_run_unverifiable"));
      continue;
    }
    if (attribution.primaryRunId && attribution.reviewerRunId === attribution.primaryRunId) {
      rejectedReviews.push(rejectedReview(record, "review_agent_run_reused"));
      continue;
    }
    agentRecords.push(record);
  }

  const agentFailure = agentRecords.filter((record) => record.result === "FAILED").at(-1);
  const agent = agentFailure ?? agentRecords.at(-1);
  const humanRecord = humanRecords.at(-1);
  const human = humanRecord ? deliveryRecordState(humanRecord) : undefined;
  const humanOverride = humanRecord && registrations.get(humanRecord.commentId)?.override === true;
  return {
    ...(agent ? { agentReview: deliveryRecordState(agent) } : {}),
    ...(human ? { humanReview: { ...human, ...(humanOverride ? { override: true as const } : {}) } } : {}),
    rejectedReviews,
  };
}

export type DeliveryReviewPolicy = "agent" | "human" | "either" | "both";

/** Resolve only policy composition; record acceptance stays in resolveDeliveryReviews. */
export function resolveEffectiveDeliveryReview(input: {
  readonly reviewer: DeliveryReviewPolicy;
  readonly agentReview?: DeliveryRecordState;
  readonly humanReview?: DeliveryRecordState;
}): DeliveryRecordState | undefined {
  const human = input.humanReview;
  if (input.reviewer === "agent") {
    if (human?.result === "FAILED" || (human?.result === "OK" && human.override === true)) return human;
    return input.agentReview;
  }
  if (input.reviewer === "human") return human;
  if (input.reviewer === "both") {
    if (human?.result === "FAILED") return human;
    if (human?.result === "OK" && human.override === true) return human;
    if (input.agentReview?.result === "FAILED") return input.agentReview;
    return human?.result === "OK" && input.agentReview?.result === "OK" ? human : undefined;
  }
  return human ?? input.agentReview;
}

export interface DeliveryReviewRoundContext {
  /** Retained for callers that also derive current policy composition. */
  readonly reviewer?: DeliveryReviewPolicy;
  readonly attribution?: DeliveryReviewAttribution;
  readonly registeredHumanReviews?: readonly RegisteredHumanReview[];
}

/**
 * Derive the current review round from resolved, attributable review records.
 * A round is one exact source SHA; only completed older failed rounds advance it.
 */
export function deliveryReviewRound(
  records: readonly ResolvedDeliveryRecord[],
  headSha: string,
  context: DeliveryReviewRoundContext,
): number {
  const currentSha = headSha.toLowerCase();
  const olderShas = new Set(
    records
      .filter((record) => record.kind === "review" && record.resolvedSha !== currentSha)
      .map((record) => record.resolvedSha),
  );
  let completedFailures = 0;
  for (const sha of olderShas) {
    const accepted = resolveDeliveryReviews({
      records,
      headSha: sha,
      ...(context.attribution ? { attribution: context.attribution } : {}),
      ...(context.registeredHumanReviews
        ? { registeredHumanReviews: context.registeredHumanReviews }
        : {}),
    });
    // A round's historical outcome follows the source precedence directly:
    // authoritative human decisions win, otherwise an accepted agent failure
    // closes the round. The current policy composition is evaluated separately
    // by readiness for the exact HEAD.
    const effective = accepted.humanReview ?? accepted.agentReview;
    if (effective?.result === "FAILED") completedFailures += 1;
  }
  return completedFailures + 1;
}

/**
 * Read the single completion CHECK for the current attempt. The integration
 * prompt asks for one record naming the merge commit and the checks that ran;
 * it must not name the source or base commit, so an older source CHECK cannot
 * be mistaken for a completed landing.
 */
export function latestIntegrationCheck(
  comments: readonly DeliveryCommentInput[],
  requestedAt: string,
  excludedShas: readonly string[],
): { readonly sha: string; readonly result: DeliveryRecordResult } | undefined {
  const excluded = new Set(excludedShas.map((sha) => sha.toLowerCase()));
  const reports = [...comments].filter((comment) => comment.created_at >= requestedAt).toSorted(compareComments);
  let latest: { sha: string; result: DeliveryRecordResult } | undefined;
  for (const comment of reports) {
    for (const line of comment.text.split(/\r?\n/)) {
      const source = progressMarkerSource(line);
      const match = source && /^PROGRESS\s*:\s*CHECK\s*:\s*([0-9a-f]{7,64})\s*:\s*(OK|FAILED)\s*:\s*\S/i.exec(source);
      if (!match || excluded.has(match[1]!.toLowerCase())) continue;
      latest = { sha: match[1]!.toLowerCase(), result: match[2]!.toUpperCase() as DeliveryRecordResult };
      break;
    }
  }
  return latest;
}

/** Read the latest recovery report for the current attempt, never a caller-supplied SHA. */
export function latestRecoveryReport(
  comments: readonly DeliveryCommentInput[],
  requestedAt: string,
): { readonly sha: string; readonly result: DeliveryRecordResult } | undefined {
  const reports = [...comments].filter((comment) => comment.created_at >= requestedAt).toSorted(compareComments);
  let latest: { sha: string; result: DeliveryRecordResult } | undefined;
  for (const comment of reports) {
    for (const line of comment.text.split(/\r?\n/)) {
      const source = progressMarkerSource(line);
      const match = source && /^PROGRESS\s*:\s*RECOVERY\s*:\s*([0-9a-f]{7,64})\s*:\s*(OK|FAILED)\s*:\s*\S/i.exec(source);
      if (match) {
        latest = { sha: match[1]!.toLowerCase(), result: match[2]!.toUpperCase() as DeliveryRecordResult };
        break;
      }
    }
  }
  return latest;
}
