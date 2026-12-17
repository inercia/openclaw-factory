export const SCHEDULER_LAUNCH_RECEIPT_LIMIT = 50;
export const SCHEDULER_LAUNCH_TITLE_LIMIT = 240;
export const SCHEDULER_LAUNCH_REASON_LIMIT = 320;

/** One accepted automatic launch, safe to expose to the page notification feed. */
export interface SchedulerLaunchReceipt {
  readonly id: string;
  readonly sequence: number;
  readonly workspaceId: string;
  readonly ticketId: string;
  readonly title: string;
  readonly reason?: string;
  /** Launch receipts omit this; delivery phases identify themselves explicitly. */
  readonly kind?: "launch" | "integration";
  readonly sessionKey: string;
  readonly schedulerToken: string;
  readonly acceptedAt: string;
}

export interface SchedulerLaunchConfirmation {
  readonly id: string;
  readonly workspaceId: string;
  readonly ticketId: string;
  readonly title: string;
  readonly reason?: string;
  readonly sessionKey: string;
  readonly schedulerToken: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function boundedText(value: unknown, limit: number): string {
  return typeof value === "string" ? value.trim().slice(0, limit) : "";
}

/** Durable journal parser: malformed or oversized fields are dropped, never guessed. */
export function readSchedulerLaunchReceipts(raw: unknown): SchedulerLaunchReceipt[] {
  if (!Array.isArray(raw)) return [];
  const receipts = new Map<string, SchedulerLaunchReceipt>();
  for (const value of raw) {
    if (!isRecord(value)) continue;
    const id = boundedText(value.id, 512);
    const workspaceId = boundedText(value.workspaceId, 64);
    const ticketId = boundedText(value.ticketId, 128);
    const title = boundedText(value.title, SCHEDULER_LAUNCH_TITLE_LIMIT);
    const sessionKey = boundedText(value.sessionKey, 512);
    const schedulerToken = boundedText(value.schedulerToken, 200);
    const acceptedAt = boundedText(value.acceptedAt, 64);
    const reason = boundedText(value.reason, SCHEDULER_LAUNCH_REASON_LIMIT);
    const kind = value.kind === "integration" ? "integration" as const : undefined;
    if (!id || !workspaceId || !ticketId || !title || !sessionKey || !schedulerToken || !acceptedAt) continue;
    if (typeof value.sequence !== "number" || !Number.isSafeInteger(value.sequence) || value.sequence < 1) continue;
    if (!Number.isFinite(Date.parse(acceptedAt))) continue;
    receipts.set(id, {
      id,
      sequence: value.sequence,
      workspaceId,
      ticketId,
      title,
      ...(reason ? { reason } : {}),
      ...(kind ? { kind } : {}),
      sessionKey,
      schedulerToken,
      acceptedAt,
    });
  }
  return [...receipts.values()]
    .sort((a, b) => a.sequence - b.sequence)
    .slice(-SCHEDULER_LAUNCH_RECEIPT_LIMIT);
}

export function boundedSchedulerLaunchHistory(
  receipts: Iterable<SchedulerLaunchReceipt>,
): SchedulerLaunchReceipt[] {
  return [...receipts]
    .sort((a, b) => a.sequence - b.sequence)
    .slice(-SCHEDULER_LAUNCH_RECEIPT_LIMIT);
}
