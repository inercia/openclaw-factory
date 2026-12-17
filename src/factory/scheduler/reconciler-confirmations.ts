export interface ReconcilerKeyedStore {
  lookup(key: string): Promise<unknown>;
  register(key: string, value: unknown): Promise<void>;
}

export interface ReconcilerActivation { readonly activatedAt: string }
export interface ReconcilerConfirmation {
  readonly sha: string;
  readonly confirmedAt: string;
  readonly confirmedBy: string;
}
export interface ReconcilerConfirmationInput {
  readonly ticketId: string;
  readonly commentId: string;
  readonly sha: string;
}
export interface ReconcilerConfirmations {
  readActivation(workspaceId: string): Promise<ReconcilerActivation | undefined>;
  ensureActivation(workspaceId: string, now: Date | string | number): Promise<ReconcilerActivation>;
  isConfirmed(workspaceId: string, ticketId: string, commentId: string): Promise<boolean>;
  confirm(
    workspaceId: string,
    entries: readonly ReconcilerConfirmationInput[],
    options?: { readonly now?: Date | string | number; readonly confirmedBy?: string },
  ): Promise<number>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isActivation(value: unknown): value is ReconcilerActivation {
  return isRecord(value) && typeof value.activatedAt === "string" && Number.isFinite(Date.parse(value.activatedAt));
}
function isConfirmation(value: unknown): value is ReconcilerConfirmation {
  return isRecord(value) && typeof value.sha === "string" &&
    typeof value.confirmedAt === "string" && typeof value.confirmedBy === "string" &&
    Number.isFinite(Date.parse(value.confirmedAt));
}
function iso(value: Date | string | number): string {
  const parsed = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(parsed.getTime())) throw new TypeError("A valid time is required");
  return parsed.toISOString();
}
const activationKey = (workspaceId: string) => `activation:${workspaceId}`;
const confirmationKey = (workspaceId: string, ticketId: string, commentId: string) =>
  `confirm:${workspaceId}:${ticketId}:${commentId}`;

export function createReconcilerConfirmations(store: ReconcilerKeyedStore): ReconcilerConfirmations {
  const activationWrites = new Map<string, Promise<ReconcilerActivation>>();
  const readActivation = async (workspaceId: string) => {
    const value = await store.lookup(activationKey(workspaceId));
    return isActivation(value) ? value : undefined;
  };
  return {
    readActivation,
    async ensureActivation(workspaceId, now) {
      const pending = activationWrites.get(workspaceId);
      if (pending) return pending;
      const write = (async () => {
        const existing = await readActivation(workspaceId);
        if (existing) return existing;
        const value = { activatedAt: iso(now) };
        await store.register(activationKey(workspaceId), value);
        return value;
      })();
      activationWrites.set(workspaceId, write);
      try { return await write; } finally { activationWrites.delete(workspaceId); }
    },
    async isConfirmed(workspaceId, ticketId, commentId) {
      return isConfirmation(await store.lookup(confirmationKey(workspaceId, ticketId, commentId)));
    },
    async confirm(workspaceId, entries, options = {}) {
      const confirmedAt = iso(options.now ?? new Date());
      const confirmedBy = options.confirmedBy || "operator";
      for (const entry of entries) {
        await store.register(confirmationKey(workspaceId, entry.ticketId, entry.commentId), {
          sha: entry.sha, confirmedAt, confirmedBy,
        } satisfies ReconcilerConfirmation);
      }
      return entries.length;
    },
  };
}
