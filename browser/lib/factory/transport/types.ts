import { type SessionWorkspacePolicy } from "../session-workspace.ts";
import type { StoreSettingsPatch, ViewerStoreDisplay, ViewerWorkspace } from "../types.ts";
import type { DeliveryPolicy } from "../../../../src/shared/delivery-policy.ts";
import type { DeliverySetupState } from "../../../../src/shared/delivery-setup.ts";
import type { PromptTemplateKey } from "../../../../src/shared/dashboard-prompt-keys.ts";

export type TransportRequest = (
  method: string,
  params?: unknown,
) => Promise<unknown>;

export const FACTORY_SNAPSHOT_CHANGED_EVENT = "plugin.factory.snapshot.changed";

export interface FactorySnapshotChangeEvent {
  readonly workspaceId: string;
  readonly generation: number;
  readonly capturedAt: string;
}

export interface SnapshotEventSource {
  subscribe(listener: (payload: unknown) => void): () => void;
  connected(): boolean;
  subscribeConnection(listener: () => void): () => void;
}

export interface SnapshotTransportOptions {
  /** Raw Gateway request, normally `host.request`. */
  readonly call: TransportRequest;
  /** Client-side snapshot cache lifetime. */
  readonly ttlMs?: number;
  /** Injectable clock for tests. */
  readonly now?: () => number;
  /** Per-store timeout for the optional aggregate view. */
  readonly aggregateTimeoutMs?: number;
  /** Bounds simultaneous delivery evidence reads; identical requests coalesce. */
  readonly deliveryConcurrency?: number;
  readonly deliveryQueueLimit?: number;
  /** Gateway event subscription; absent on hosts without native plugin events. */
  readonly events?: SnapshotEventSource;
}

export interface WriteCapability {
  readonly enabled: boolean;
  readonly allowDelete: boolean;
  readonly create: boolean;
  readonly repairAssignees?: boolean;
  readonly bootstrap?: { readonly available: boolean };
  /** Sidebar grouping and workspace policy for sessions started from a ticket. */
  readonly sessions?: {
    /** Resolved sidebar group for ticket-work sessions; absent means ungrouped. */
    readonly group?: string;
    readonly openAfterStart: boolean;
    readonly worktree?: SessionWorkspacePolicy;
  };
  /** Background scheduler; off unless the operator enabled it. */
  readonly scheduler?: {
    readonly enabled: boolean;
    readonly capacity: number;
    readonly pollIntervalMs: number;
  };
  /** Canonical cadence for passive browser reconciliation with the snapshot cache. */
  readonly snapshotPollIntervalMs: number;
  /** Effective prompt overrides; the UI falls back to its defaults. */
  readonly prompts?: Partial<Readonly<Record<PromptTemplateKey, string>>> & {
    readonly actions?: readonly {
      readonly icon?: string;
      readonly title: string;
      readonly text: string;
      readonly confirm: boolean;
    }[];
  };
  /** Board column behaviour. */
  readonly columns?: {
    readonly hidePinnedAndHookedWhenEmpty: boolean;
    readonly autoCollapseEmpty: boolean;
  };
  readonly delivery?: {
    readonly requestReview: boolean;
    readonly reviewDecision: boolean;
    readonly reviewAgent: boolean;
    readonly integration: boolean;
    readonly evidence: boolean;
  };
  readonly discoveryCandidates?: readonly {
    readonly workspaceId: string;
    readonly canonicalPath: string;
    readonly projectId: string;
    readonly prefix?: string;
    readonly fingerprint: string;
    readonly openTickets: number | null;
    readonly automaticDelivery: boolean;
    readonly firstSeen: string;
    readonly lastSeen: string;
    readonly state: "pending" | "adopted" | "ignored";
    readonly previouslyAutoAdopted: boolean;
    readonly warning: string;
  }[];
}

export interface SnapshotTransport {
  request(method: string, params?: unknown): Promise<unknown>;
  /** Reads the capability the gateway advertises; disabled when unknown. */
  capabilities(): Promise<WriteCapability>;
  /**
   * Stores this caller may use, in the gateway's order. Reading the list does
   * not choose one: a page with several stores must select explicitly.
   */
  workspaces(options?: { readonly refresh?: boolean }): Promise<readonly ViewerWorkspace[]>;
  /**
   * Makes `workspaceId` the store every later RPC is scoped to. Cached data from
   * the previous store is dropped before anything else can read it (ob-gqo.4).
   */
  selectWorkspace(workspaceId: string): void;
  /** Drops the cached snapshot so the next read refetches. */
  invalidate(): void;
  /** Observes accepted live invalidations and reconnect recovery for this page mount. */
  subscribeSnapshotChanges(listener: (change?: FactorySnapshotChangeEvent) => void): () => void;
  delivery(): Promise<DeliverySetupState>;
  saveDelivery(
    policy: DeliveryPolicy,
    expectedRevision?: string | null,
  ): Promise<DeliverySetupState>;
  /** Saves store display metadata; a null field restores the inherited value. */
  saveStore(patch: StoreSettingsPatch): Promise<ViewerStoreDisplay>;
  /** Raw per-dashboard settings payload for the active store. */
  dashboardSettings(): Promise<unknown>;
  saveDashboardSettings(
    patch: import("../dashboard-settings.ts").DashboardSettingsPatch,
  ): Promise<unknown>;
  /** Workspace this transport resolved to, once chosen. */
  workspaceId(): string | undefined;
}
