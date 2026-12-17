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
  readonly sessionId: string;
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
}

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
  list(options?: { readonly includeDisabled?: boolean }): Promise<NativePrAutomationCronJob[]>;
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
}

type CronResolver = () => NativePrAutomationCronService | null;

interface CachedState {
  readonly identity: string;
  readonly ticket: NativePrAutomationTicket;
  readonly state: NativePrAutomationState;
}

function parsePullRequestUrl(value: string): Pick<NativePrAutomationTarget, "owner" | "repo" | "number"> | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.hostname.toLowerCase() !== "github.com") return null;
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length !== 4 || parts[2] !== "pull" || !/^\d+$/.test(parts[3])) return null;
    const number = Number(parts[3]);
    if (!Number.isSafeInteger(number) || number <= 0) return null;
    return { owner: parts[0], repo: parts[1], number };
  } catch {
    return null;
  }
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
): string {
  const identity = JSON.stringify([
    target.agentId,
    target.sessionKey,
    option === "autoArchive" ? target.sessionId : null,
    target.owner.toLowerCase(),
    target.repo.toLowerCase(),
    target.number,
  ]);
  return `session-pr:v1:${createHash("sha256").update(identity, "utf8").digest("hex")}:${option}`;
}

/** Pure exact-match rule mirroring OpenClaw's ciAutomationJobMatches. */
export function nativePrAutomationJobMatches(
  job: NativePrAutomationCronJob,
  target: NativePrAutomationTarget,
  option: NativePrAutomationOption,
): boolean {
  return job.declarationKey === nativePrAutomationDeclarationKey(target, option) &&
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
  return (!declarationOption || declarationOption === option) &&
    (job.name ?? "").toLowerCase().endsWith(
      `${target.owner.toLowerCase()}/${target.repo.toLowerCase()}#${target.number}`,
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
