import { createHash } from "node:crypto";

export type NativePrAutomationOption = "autoFix" | "autoMerge" | "autoArchive";

export interface NativePrAutomationJob {
  readonly id: string;
  readonly declarationKey?: string;
  readonly agentId?: string;
  readonly sessionKey?: string;
  readonly owner?: { readonly agentId?: string; readonly sessionKey?: string };
  readonly name?: string;
  readonly enabled?: boolean;
  readonly sessionTarget?: string;
  readonly updatedAtMs?: number;
  readonly payload?: { readonly kind?: string };
}

export interface NativePrAutomationTarget {
  readonly ticketId: string;
  readonly workspaceId: string;
  readonly status: string;
  readonly assignee: string;
  readonly agentId: string;
  readonly sessionKey: string;
  readonly pullRequestUrl: string;
  readonly repositoryId: string;
  readonly workspacePath: string;
  readonly branch?: string;
  readonly sessionId?: string;
  readonly evidenceRevision?: string;
}

export interface NativeAutoFixGuidanceInput extends NativePrAutomationTarget {
  readonly actor: string;
}

export interface NativePrAutomationCronService {
  list(options?: { readonly includeDisabled?: boolean }): Promise<readonly NativePrAutomationJob[]>;
}

export interface NativePrCronChangedEvent {
  readonly action: "added" | "updated" | "removed" | "started" | "finished" | "scheduled";
  readonly jobId: string;
  readonly sessionKey?: string;
}

export interface NativePrAutomationMatch {
  readonly ticket: NativePrAutomationTarget;
  readonly job: NativePrAutomationJob;
  readonly option: NativePrAutomationOption;
}

function targetIdentity(target: NativePrAutomationTarget, option: NativePrAutomationOption): string {
  const parsed = parsePullRequestUrl(target.pullRequestUrl);
  if (!parsed || (option === "autoArchive" && !target.sessionId)) return "";
  return JSON.stringify([
    target.agentId,
    target.sessionKey,
    option === "autoArchive" ? target.sessionId : null,
    parsed.owner.toLowerCase(),
    parsed.repository.toLowerCase(),
    parsed.number,
  ]);
}

export function nativePrAutomationDeclarationKey(
  target: NativePrAutomationTarget,
  option: NativePrAutomationOption,
): string | undefined {
  const identity = targetIdentity(target, option);
  if (!identity) return undefined;
  return `session-pr:v1:${createHash("sha256").update(identity).digest("hex")}:${option}`;
}

export function parsePullRequestUrl(
  value: string,
): { readonly owner: string; readonly repository: string; readonly number: number } | undefined {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.hostname.toLowerCase() !== "github.com") return undefined;
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length !== 4 || parts[2] !== "pull" || !/^\d+$/.test(parts[3]!)) return undefined;
    const number = Number(parts[3]);
    if (!Number.isSafeInteger(number) || number <= 0) return undefined;
    return { owner: decodeURIComponent(parts[0]!), repository: decodeURIComponent(parts[1]!), number };
  } catch {
    return undefined;
  }
}

function executionTarget(target: NativePrAutomationTarget, option: NativePrAutomationOption): string {
  return option === "autoArchive" ? "isolated" : `session:${target.sessionKey}`;
}

export function nativePrAutomationJobMatches(
  job: NativePrAutomationJob,
  target: NativePrAutomationTarget,
  option: NativePrAutomationOption,
): boolean {
  return job.declarationKey === nativePrAutomationDeclarationKey(target, option) &&
    job.agentId === target.agentId &&
    job.sessionKey === target.sessionKey &&
    job.owner?.agentId === target.agentId &&
    job.owner.sessionKey === target.sessionKey &&
    job.sessionTarget === executionTarget(target, option) &&
    job.payload?.kind === "agentTurn";
}

function uniqueMatches(
  jobs: readonly NativePrAutomationJob[],
  tickets: readonly NativePrAutomationTarget[],
  jobId: string,
): NativePrAutomationMatch[] {
  const job = jobs.find((candidate) => candidate.id === jobId);
  if (!job || job.enabled !== true) return [];
  const matches: NativePrAutomationMatch[] = [];
  for (const ticket of tickets) {
    for (const option of ["autoFix", "autoMerge"] as const) {
      if (nativePrAutomationJobMatches(job, ticket, option)) matches.push({ job, ticket, option });
    }
  }
  return matches.length === 1 ? matches : [];
}

export function nativeAutoFixGuidance(input: NativeAutoFixGuidanceInput): string {
  const fields = [
    `Ticket: \`${input.ticketId}\``,
    `Primary actor: \`${input.actor}\``,
    `Bound PR: ${input.pullRequestUrl}`,
    `Retained publication workspace: \`${input.workspacePath}\``,
  ];
  return [
    "## Factory native Auto-fix obligations",
    ...fields,
    "- After a verified correction, commit it. Post exactly one current-HEAD record before publishing:",
    `  \`bd --actor '${input.actor}' comment ${input.ticketId} \"PROGRESS: CHECK: <new-head-sha>: OK: <verified correction; limitations>\"\``,
    "- Publish only with `github_publish` from this retained primary session, updating this PR. Never use `gh`, a replacement PR, another checkout or a force-push.",
    `- After the authoritative published receipt, update the existing Factory binding with \`factory.write.delivery.publication\` using workspaceId \`${input.workspaceId}\`, issueId \`${input.ticketId}\`, expectedStatus \`${input.status}\`, expectedAssignee \`${input.assignee}\`, the freshly read expectedEvidenceRevision, this same publishingSession, the broker requestId, this pullRequestUrl/repositoryId/workspacePath/branch, and sourceSha=the published head. Re-read on conflict; never write \`openclawDelivery\` directly.`,
    "- Do not change ticket status, post REVIEW, close or integrate. Factory reconciles those facts.",
    "- The native `prAutoFix` scratch receipt and `record_result` remain required; this guidance adds Factory obligations and does not replace them.",
  ].join("\n");
}

export interface NativePrAutomationCoordinatorOptions {
  readonly readTickets: () => Promise<readonly NativePrAutomationTarget[]>;
  readonly markDue: (input: {
    readonly workspaceId: string;
    readonly ticketId: string;
    readonly pullRequestUrl: string;
    readonly now: number;
  }) => Promise<void>;
  readonly requestPass: () => Promise<unknown>;
  readonly now?: () => number;
  readonly isCurrent?: () => boolean;
}

const DEBOUNCE_MS = 1_000;

/** Live native-job matching, prompt guidance and post-run observation wake-up. */
export class NativePrAutomationCoordinator {
  private cron?: NativePrAutomationCronService;
  private readonly lastDue = new Map<string, number>();
  private passQueue: Promise<void> = Promise.resolve();

  constructor(private readonly options: NativePrAutomationCoordinatorOptions) {}

  setCron(cron: NativePrAutomationCronService | null | undefined): void {
    this.cron = cron ?? undefined;
  }

  async autoFixGuidanceFor(context: {
    readonly trigger?: string;
    readonly jobId?: string;
    readonly sessionKey?: string;
  }): Promise<string | undefined> {
    if (this.options.isCurrent && !this.options.isCurrent()) return undefined;
    if (context.trigger !== "cron" || !context.jobId || !context.sessionKey || !this.cron) return undefined;
    const jobs = await this.readJobs();
    const tickets = await this.options.readTickets();
    const [match] = uniqueMatches(jobs, tickets, context.jobId);
    if (!match || match.option !== "autoFix" || match.ticket.sessionKey !== context.sessionKey) return undefined;
    return nativeAutoFixGuidance({
      ...match.ticket,
      actor: `openclaw-primary:${match.ticket.agentId}:${match.ticket.sessionKey}`,
    });
  }

  async handleCronChanged(event: NativePrCronChangedEvent): Promise<void> {
    if (this.options.isCurrent && !this.options.isCurrent()) return;
    if (event.action !== "finished" || !this.cron) return;
    const jobs = await this.readJobs();
    const matches = uniqueMatches(jobs, await this.options.readTickets(), event.jobId);
    if (!matches.length) return;
    const key = `${matches[0]!.ticket.workspaceId}:${matches[0]!.ticket.ticketId}`;
    const now = this.options.now?.() ?? Date.now();
    const previous = this.lastDue.get(key);
    if (previous !== undefined && now - previous >= 0 && now - previous < DEBOUNCE_MS) return;
    this.lastDue.set(key, now);
    await this.options.markDue({
      workspaceId: matches[0]!.ticket.workspaceId,
      ticketId: matches[0]!.ticket.ticketId,
      pullRequestUrl: matches[0]!.ticket.pullRequestUrl,
      now,
    });
    const pass = this.passQueue.then(() => this.options.requestPass()).then(() => undefined);
    this.passQueue = pass.catch(() => undefined);
    await pass;
  }

  private async readJobs(): Promise<readonly NativePrAutomationJob[]> {
    if (!this.cron) return [];
    try {
      return await this.cron.list({ includeDisabled: true });
    } catch {
      return [];
    }
  }
}
