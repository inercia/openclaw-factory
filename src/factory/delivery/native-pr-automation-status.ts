export type NativePrAutomationGateConcern = "autoMerge" | "autoArchive";

export interface NativePrAutomationBlockReason {
  readonly workspaceId: string;
  readonly ticketId: string;
  readonly concern: NativePrAutomationGateConcern;
  readonly reason: string;
}

const MAX_REASONS = 200;
const blockReasons = new Map<string, NativePrAutomationBlockReason>();

function keyOf(workspaceId: string, ticketId: string, concern: NativePrAutomationGateConcern): string {
  return `${workspaceId}\u0000${ticketId}\u0000${concern}`;
}

/** Retain only the latest bounded, process-local reason for each gate target. */
export function recordNativePrAutomationBlockReason(input: NativePrAutomationBlockReason): void {
  if (!input.workspaceId || !input.ticketId || !input.reason.trim()) return;
  const key = keyOf(input.workspaceId, input.ticketId, input.concern);
  blockReasons.delete(key);
  blockReasons.set(key, { ...input, reason: input.reason.trim() });
  while (blockReasons.size > MAX_REASONS) {
    const oldest = blockReasons.keys().next().value;
    if (typeof oldest !== "string") break;
    blockReasons.delete(oldest);
  }
}

export function readNativePrAutomationBlockReasons(
  workspaceId: string,
  ticketId: string,
): Partial<Record<NativePrAutomationGateConcern, string>> {
  const autoMerge = blockReasons.get(keyOf(workspaceId, ticketId, "autoMerge"))?.reason;
  const autoArchive = blockReasons.get(keyOf(workspaceId, ticketId, "autoArchive"))?.reason;
  return {
    ...(autoMerge ? { autoMerge } : {}),
    ...(autoArchive ? { autoArchive } : {}),
  };
}

export function resetNativePrAutomationBlockReasons(): void {
  blockReasons.clear();
}
