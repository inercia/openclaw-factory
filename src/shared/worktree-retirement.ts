/**
 * Managed-worktree inventory row shared by the Gateway and the Control UI.
 *
 * `src/factory/scheduler/worktree-retirement.ts` reads the inventory and retires a
 * checkout; the browser only needs the row shape it inspects.
 */

export interface ManagedWorktreeInventoryEntry {
  readonly id: string;
  readonly name: string;
  readonly repoRoot: string;
  readonly baseRef?: string;
  readonly branch: string;
  readonly ownerKind: string;
  readonly ownerId?: string;
  readonly snapshotRef?: string;
  readonly removedAt?: number;
}
