import { createHash } from "node:crypto";

export const NATIVE_PR_AUTOMATION_OPTIONS = [
  "autoFix",
  "autoMerge",
  "autoArchive",
] as const;

export type NativePrAutomationOption = (typeof NATIVE_PR_AUTOMATION_OPTIONS)[number];
export type NativePrAutomationStatus = "absent" | "enabled" | "disabled" | "unknown";

export interface NativePrAutomationTarget {
  readonly agentId: string;
  readonly sessionKey: string;
  readonly sessionId?: string;
  readonly owner?: string;
  readonly repo?: string;
  readonly number?: number;
  readonly ticketId?: string;
  readonly workspaceId?: string;
  readonly status?: string;
  readonly assignee?: string;
  readonly pullRequestUrl?: string;
  readonly repositoryId?: string;
  readonly workspacePath?: string;
  readonly branch?: string;
  readonly evidenceRevision?: string;
}

export type NativePrAutomationJob = NativePrAutomationCronJob;

export interface NativePrAutomationCronJob {
  readonly id: string;
  readonly declarationKey?: string;
  readonly agentId?: string;
  readonly sessionKey?: string;
  readonly name?: string;
  readonly enabled?: boolean;
  readonly owner?: { readonly agentId?: string; readonly sessionKey?: string };
  readonly sessionTarget?: string;
  readonly payload?: { readonly kind?: string };
  readonly updatedAtMs?: number;
}

export interface NativePrAutomationCronService {
  list(options?: { readonly includeDisabled?: boolean }): Promise<readonly NativePrAutomationCronJob[]>;
}

export interface NativePrAutomationTicket {
  readonly id: string;
  readonly delivery?: {
    readonly primarySession?: {
      readonly agentId?: string;
      readonly sessionKey: string;
      readonly sessionId?: string;
    };
    readonly publication?: {
      readonly publishingSessionKey: string;
      readonly pullRequestUrl: string;
    };
  };
}

export interface NativePrAutomationOptionState {
  readonly state: NativePrAutomationStatus;
  readonly jobId?: string;
  readonly observedAt: string;
  readonly revision: string;
}

export interface NativePrAutomationState {
  readonly ticketId: string;
  readonly autoFix: NativePrAutomationOptionState;
  readonly autoMerge: NativePrAutomationOptionState;
  readonly autoArchive: NativePrAutomationOptionState;
}

export interface NativePrAutomationCronChangedEvent {
  readonly action: "added" | "updated" | "removed" | "started" | "finished" | "scheduled";
  readonly jobId: string;
  readonly job?: Pick<NativePrAutomationCronJob, "declarationKey" | "name">;
  readonly sessionKey?: string;
}

export type NativePrCronChangedEvent = NativePrAutomationCronChangedEvent;

type CronResolver = () => NativePrAutomationCronService | null;

interface CachedState {
  readonly identity: string;
  readonly ticket: NativePrAutomationTicket;
  readonly state: NativePrAutomationState;
}

export interface ParsedPullRequestUrl {
  readonly owner: string;
  readonly repo: string;
  readonly repository: string;
  readonly number: number;
}

export function parsePullRequestUrl(value: string): ParsedPullRequestUrl | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.hostname.toLowerCase() !== "github.com") return null;
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length !== 4 || parts[2] !== "pull" || !/^\d+$/.test(parts[3])) return null;
    const number = Number(parts[3]);
    if (!Number.isSafeInteger(number) || number <= 0) return null;
    const owner = decodeURIComponent(parts[0]);
    const repo = decodeURIComponent(parts[1]);
    return { owner, repo, repository: repo, number };
  } catch {
    return null;
  }
}

function targetCoordinates(target: NativePrAutomationTarget): ParsedPullRequestUrl | null {
  if (target.owner && target.repo && target.number) {
    return {
      owner: target.owner,
      repo: target.repo,
      repository: target.repo,
      number: target.number,
    };
  }
  return target.pullRequestUrl ? parsePullRequestUrl(target.pullRequestUrl) : null;
}
function targetOf(ticket: NativePrAutomationTicket): NativePrAutomationTarget | null {
  const primary = ticket.delivery?.primarySession;
  const publication = ticket.delivery?.publication;
  if (!primary?.agentId || !primary.sessionId || !publication ||
      publication.publishingSessionKey !== primary.sessionKey) return null;
  const coordinates = parsePullRequestUrl(publication.pullRequestUrl);
  return coordinates ? {
    agentId: primary.agentId,
    sessionKey: primary.sessionKey,
    sessionId: primary.sessionId,
    ...coordinates,
  } : null;
}

export function nativePrAutomationSessionTarget(
  target: Pick<NativePrAutomationTarget, "sessionKey">,
  option: NativePrAutomationOption,
): string {
  return option === "autoArchive" ? "isolated" : `session:${target.sessionKey}`;
}

/** Byte-identical to OpenClaw's ciAutomationDeclarationKey. */
export function nativePrAutomationDeclarationKey(
  target: NativePrAutomationTarget,
  option: NativePrAutomationOption,
): string | undefined {
  const coordinates = targetCoordinates(target);
  if (!coordinates || (option === "autoArchive" && !target.sessionId)) return undefined;
  const identity = JSON.stringify([
    target.agentId,
    target.sessionKey,
    option === "autoArchive" ? target.sessionId : null,
    targetCoordinates(target)!.owner.toLowerCase(),
    targetCoordinates(target)!.repo.toLowerCase(),
    targetCoordinates(target)!.number,
  ]);
  return `session-pr:v1:${createHash("sha256").update(identity, "utf8").digest("hex")}:${option}`;
}

/** Pure exact-match rule mirroring OpenClaw's ciAutomationJobMatches. */
export function nativePrAutomationJobMatches(
  job: NativePrAutomationCronJob,
  target: NativePrAutomationTarget,
  option: NativePrAutomationOption,
): boolean {
  const declarationKey = nativePrAutomationDeclarationKey(target, option);
  return declarationKey !== undefined &&
    job.declarationKey === declarationKey &&
    job.agentId === target.agentId &&
    job.sessionKey === target.sessionKey &&
    job.owner?.agentId === target.agentId &&
    job.owner?.sessionKey === target.sessionKey &&
    job.sessionTarget === nativePrAutomationSessionTarget(target, option) &&
    job.payload?.kind === "agentTurn";
}

function looksRelated(
  job: NativePrAutomationCronJob,
  target: NativePrAutomationTarget,
  option: NativePrAutomationOption,
): boolean {
  if (job.declarationKey === nativePrAutomationDeclarationKey(target, option) &&
      !nativePrAutomationJobMatches(job, target, option)) return true;
  const declaration = job.declarationKey;
  if (declaration?.startsWith("session-pr:v1:") && declaration.endsWith(`:${option}`) &&
      job.sessionKey === target.sessionKey &&
      job.sessionTarget === nativePrAutomationSessionTarget(target, option)) return true;
  const declarationOption = declaration?.startsWith("session-pr:v1:")
    ? declaration.slice(declaration.lastIndexOf(":") + 1)
    : undefined;
  const coordinates = targetCoordinates(target);
  return Boolean(coordinates) &&
    (!declarationOption || declarationOption === option) &&
    (job.name ?? "").toLowerCase().endsWith(
      `${coordinates!.owner.toLowerCase()}/${coordinates!.repo.toLowerCase()}#${coordinates!.number}`,
    );
}

function revisionOf(jobs: readonly NativePrAutomationCronJob[]): string {
  const material = jobs
    .map((job) => ({ id: job.id, enabled: job.enabled, updatedAtMs: job.updatedAtMs }))
    .sort((left, right) => left.id.localeCompare(right.id));
  return createHash("sha256").update(JSON.stringify(material), "utf8").digest("hex");
}

function optionState(
  option: NativePrAutomationOption,
  target: NativePrAutomationTarget,
  jobs: readonly NativePrAutomationCronJob[],
  observedAt: string,
): NativePrAutomationOptionState {
  const exact = jobs.filter((job) => nativePrAutomationJobMatches(job, target, option));
  if (exact.length === 1) {
    const job = exact[0];
    return {
      state: job.enabled === false ? "disabled" : job.enabled === true ? "enabled" : "unknown",
      jobId: job.id,
      observedAt,
      revision: revisionOf(exact),
    };
  }
  const related = exact.length > 1
    ? exact
    : jobs.filter((job) => looksRelated(job, target, option));
  if (related.length > 0) {
    return {
      state: "unknown",
      ...(related.length === 1 ? { jobId: related[0].id } : {}),
      observedAt,
      revision: revisionOf(related),
    };
  }
  return { state: "absent", observedAt, revision: revisionOf([]) };
}

function identityOf(ticket: NativePrAutomationTicket): string {
  const target = targetOf(ticket);
  return target ? JSON.stringify(target) : JSON.stringify({
    id: ticket.id,
    primary: ticket.delivery?.primarySession ?? null,
    publication: ticket.delivery?.publication ?? null,
  });
}

function unknownState(ticketId: string, now: number): NativePrAutomationState {
  const observedAt = new Date(now).toISOString();
  const option = (): NativePrAutomationOptionState => ({
    state: "unknown",
    observedAt,
    revision: revisionOf([]),
  });
  return {
    ticketId,
    autoFix: option(),
    autoMerge: option(),
    autoArchive: option(),
  };
}

function stateFromJobs(
  ticket: NativePrAutomationTicket,
  jobs: readonly NativePrAutomationCronJob[],
  now: number,
): NativePrAutomationState {
  const target = targetOf(ticket);
  if (!target) return unknownState(ticket.id, now);
  const observedAt = new Date(now).toISOString();
  return {
    ticketId: ticket.id,
    autoFix: optionState("autoFix", target, jobs, observedAt),
    autoMerge: optionState("autoMerge", target, jobs, observedAt),
    autoArchive: optionState("autoArchive", target, jobs, observedAt),
  };
}

export class NativePrAutomationObserver {
  private readonly cache = new Map<string, CachedState>();
  private cron: CronResolver = () => null;

  configure(resolveCron: CronResolver): void {
    this.cron = resolveCron;
  }

  reset(): void {
    this.cache.clear();
    this.cron = () => null;
  }

  read(ticket: NativePrAutomationTicket, now = Date.now()): NativePrAutomationState {
    const identity = identityOf(ticket);
    const cached = this.cache.get(ticket.id);
    if (cached?.identity === identity) return cached.state;
    const state = unknownState(ticket.id, now);
    this.cache.set(ticket.id, { identity, ticket, state });
    return state;
  }

  async fresh(ticket: NativePrAutomationTicket, now = Date.now()): Promise<NativePrAutomationState> {
    return (await this.freshMany([ticket], now)).get(ticket.id) ?? unknownState(ticket.id, now);
  }

  async freshMany(
    tickets: readonly NativePrAutomationTicket[],
    now = Date.now(),
  ): Promise<ReadonlyMap<string, NativePrAutomationState>> {
    const live = [...tickets.values()];
    let jobs: readonly NativePrAutomationCronJob[] | undefined;
    try {
      const cron = this.cron();
      if (cron) {
        const listed: unknown = await cron.list({ includeDisabled: true });
        if (!Array.isArray(listed) || listed.some((job) =>
          typeof job !== "object" || job === null || typeof (job as { id?: unknown }).id !== "string"
        )) throw new Error("cron inventory is malformed");
        jobs = listed as NativePrAutomationCronJob[];
      }
    } catch {
      jobs = undefined;
    }
    for (const ticket of live) {
      const identity = identityOf(ticket);
      const state = jobs ? stateFromJobs(ticket, jobs, now) : unknownState(ticket.id, now);
      this.cache.set(ticket.id, { identity, ticket, state });
    }
    return new Map(live.map((ticket) => [ticket.id, this.cache.get(ticket.id)!.state]));
  }

  async refreshCronChange(event: NativePrAutomationCronChangedEvent, now = Date.now()): Promise<void> {
    const relevant = cachedTicketForEvent(this.cache, event);
    if (!relevant) return;
    await this.freshMany([...relevant], now);
  }
}

function eventLooksLikeSessionPrJob(event: NativePrAutomationCronChangedEvent): boolean {
  const key = event.job?.declarationKey;
  const name = event.job?.name?.toLowerCase() ?? "";
  return key?.startsWith("session-pr:v1:") === true ||
    name.includes("auto-fix ci") ||
    name.includes("auto-merge when ready") ||
    name.includes("auto-archive on merge or close");
}

function cachedTicketForEvent(
  cache: ReadonlyMap<string, CachedState>,
  event: NativePrAutomationCronChangedEvent,
): readonly NativePrAutomationTicket[] | null {
  const direct = [...cache.values()].filter(({ state }) =>
    NATIVE_PR_AUTOMATION_OPTIONS.some((option) => state[option].jobId === event.jobId));
  if (direct.length) return direct.map(({ ticket }) => ticket);
  if (!eventLooksLikeSessionPrJob(event) || cache.size === 0) return null;
  return [...cache.values()].map(({ ticket }) => ticket);
}

const observer = new NativePrAutomationObserver();

export function configureNativePrAutomations(resolveCron: CronResolver): void {
  observer.configure(resolveCron);
}

export function resetNativePrAutomations(): void {
  observer.reset();
}

export function readNativePrAutomations(ticket: NativePrAutomationTicket): NativePrAutomationState {
  return observer.read(ticket);
}

export async function freshNativePrAutomations(ticket: NativePrAutomationTicket): Promise<NativePrAutomationState> {
  return observer.fresh(ticket);
}

export async function freshNativePrAutomationsForTickets(
  tickets: readonly NativePrAutomationTicket[],
): Promise<ReadonlyMap<string, NativePrAutomationState>> {
  return observer.freshMany(tickets);
}

export async function refreshNativePrAutomationsOnCronChange(
  event: NativePrAutomationCronChangedEvent,
): Promise<void> {
  await observer.refreshCronChange(event);
}


export interface NativePrAutomationMatch {
  readonly ticket: NativePrAutomationTarget;
  readonly job: NativePrAutomationJob;
  readonly option: NativePrAutomationOption;
}

export interface NativeAutoFixGuidanceInput extends NativePrAutomationTarget {
  readonly actor: string;
  readonly ticketId: string;
  readonly workspaceId: string;
  readonly status: string;
  readonly assignee: string;
  readonly pullRequestUrl: string;
  readonly repositoryId: string;
  readonly workspacePath: string;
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
      if (nativePrAutomationJobMatches(job, ticket, option)) {
        matches.push({ job, ticket, option });
      }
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
    `  \`bd --actor '${input.actor}' comment ${input.ticketId} "PROGRESS: CHECK: <new-head-sha>: OK: <verified correction; limitations>"\``,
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
    const target = match.ticket;
    if (!target.ticketId || !target.workspaceId || !target.status || !target.assignee ||
        !target.pullRequestUrl || !target.repositoryId || !target.workspacePath) return undefined;
    return nativeAutoFixGuidance({
      ...target,
      ticketId: target.ticketId,
      workspaceId: target.workspaceId,
      status: target.status,
      assignee: target.assignee,
      pullRequestUrl: target.pullRequestUrl,
      repositoryId: target.repositoryId,
      workspacePath: target.workspacePath,
      actor: `openclaw-primary:${target.agentId}:${target.sessionKey}`,
    });
  }

  async handleCronChanged(event: NativePrCronChangedEvent): Promise<void> {
    if (this.options.isCurrent && !this.options.isCurrent()) return;
    if (event.action !== "finished" || !this.cron) return;
    const jobs = await this.readJobs();
    const matches = uniqueMatches(jobs, await this.options.readTickets(), event.jobId);
    if (!matches.length) return;
    const ticket = matches[0]!.ticket;
    if (!ticket.workspaceId || !ticket.ticketId || !ticket.pullRequestUrl) return;
    const key = `${ticket.workspaceId}:${ticket.ticketId}`;
    const now = this.options.now?.() ?? Date.now();
    const previous = this.lastDue.get(key);
    if (previous !== undefined && now - previous >= 0 && now - previous < DEBOUNCE_MS) return;
    this.lastDue.set(key, now);
    await this.options.markDue({
      workspaceId: ticket.workspaceId,
      ticketId: ticket.ticketId,
      pullRequestUrl: ticket.pullRequestUrl,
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
