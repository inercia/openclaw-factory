import type { PassCard } from "../../shared/scheduler-pass.ts";
import type { SchedulerOrder } from "../../shared/scheduler-executor.ts";
import type { FactorySchedulerService } from "./scheduler-service-types.ts";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface SchedulerGenerationSlot {
  active?: FactorySchedulerService;
  /** The generation currently allowed to publish an active service. */
  candidate?: FactorySchedulerService;
}

const SCHEDULER_GENERATION_SLOT = Symbol.for("openclaw.factory.scheduler-generation");

export function schedulerGenerationSlot(): SchedulerGenerationSlot {
  const root = globalThis as unknown as Record<PropertyKey, SchedulerGenerationSlot>;
  return (root[SCHEDULER_GENERATION_SLOT] ??= {});
}

/** The order facts a launch reads, taken from the card exactly as dispatch does. */
export function schedulerOrderOf(card: PassCard): SchedulerOrder {
  return {
    id: card.id,
    title: card.title,
    ...(card.agentId ? { assignee: card.agentId } : {}),
    ...(card.repository ? { repository: card.repository } : {}),
    ...(card.worktree ? { worktree: card.worktree } : {}),
    ...(card.worktreeBranch ? { worktreeBranch: card.worktreeBranch } : {}),
    ...(card.worktreeMode ? { worktreeMode: card.worktreeMode } : {}),
    ...(card.worktreeBaseRef ? { worktreeBaseRef: card.worktreeBaseRef } : {}),
    ...(card.worktreeName ? { worktreeName: card.worktreeName } : {}),
    ...(card.workdir ? { workdir: card.workdir } : {}),
  };
}

/** Errors caused by a short plugin/Gateway generation handoff are retryable noise. */
export function isTransientSchedulerFailure(reason: string): boolean {
  return /UNAVAILABLE|PluginInstanceUnavailableError|timed?\s*out|timeout|temporarily unavailable|no active gateway|gateway is not available|active plugin runtime scope/i
    .test(reason);
}

export async function withLifecycleTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}
