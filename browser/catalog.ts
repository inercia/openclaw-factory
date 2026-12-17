import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { GatewayBrowserClient } from "./api/gateway.ts";
import type { FactoryCapability } from "./lib/workboard/capability.ts";
import { normalizeFactoryChange } from "./lib/workboard/change-payload.ts";
import { normalizeCardsPayload } from "./lib/workboard/normalization.ts";
import { getFactoryState, invalidateFactoryLoads } from "./lib/workboard/runtime.ts";
import { FACTORY_CHANGED_EVENT, type FactoryBoardSummary } from "./lib/workboard/types.ts";

const RETRY_MS = 2_000;

export class FactoryCatalog {
  private client: GatewayBrowserClient | null = null;
  private connected = false;
  private disposed = false;
  private retryTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  private load: Promise<boolean> | null = null;
  private pending = false;
  private generation = 0;
  private lastChange: ReturnType<typeof normalizeFactoryChange> = null;

  constructor(
    private readonly onBoards: (boards: readonly FactoryBoardSummary[]) => void,
    private readonly host: FactoryCapability,
  ) {}

  sync(client: GatewayBrowserClient | null, connected: boolean): void {
    if (this.disposed) {
      return;
    }
    const reconnecting = connected && !this.connected && this.host.boardsReady;
    if (this.connected !== connected || this.client !== client) {
      this.invalidate();
    }
    this.connected = connected;
    if (!connected || !client) {
      this.clearRetry();
      return;
    }
    if (this.client !== client) {
      this.client = client;
      this.host.clearCatalog();
      this.publishCatalog([], false);
    }
    this.ensureAndRecover(reconnecting);
  }

  handleGatewayEvent(event: string, payload?: unknown): void {
    if (event !== FACTORY_CHANGED_EVENT || !this.connected || !this.client) {
      return;
    }
    const change = normalizeFactoryChange(payload);
    if (
      change &&
      this.lastChange?.epoch === change.epoch &&
      (change.revision <= this.lastChange.revision ||
        (change.cardsRevision !== undefined &&
          change.cardsRevision === this.lastChange.cardsRevision))
    ) {
      return;
    }
    this.lastChange = change;
    this.ensureAndRecover(true);
  }

  refresh(): void {
    this.invalidate();
    this.ensureAndRecover(true);
  }

  removeBoard(id: string): void {
    this.invalidate();
    const state = getFactoryState(this.host);
    state.boards = state.boards.filter((board) => board.id !== id);
    this.publishCatalog(state.boards, this.host.boardsReady);
    this.ensureAndRecover(true);
  }

  dispose(): void {
    this.disposed = true;
    this.clearRetry();
    this.invalidate();
    this.host.clearCatalog();
  }

  private ensureAndRecover(force: boolean): void {
    const client = this.client;
    if (this.disposed || !client || !this.connected) {
      return;
    }
    const generation = this.generation;
    void this.ensure(client, force).then((loaded) => {
      if (this.disposed || generation !== this.generation) {
        return;
      }
      if (loaded) {
        this.clearRetry();
        return;
      }
      if (!force && this.host.boardsReady) {
        return;
      }
      if (this.retryTimer === null) {
        this.retryTimer = globalThis.setTimeout(() => {
          this.retryTimer = null;
          this.ensureAndRecover(true);
        }, RETRY_MS);
      }
    });
  }

  private async ensure(client: GatewayBrowserClient, force: boolean): Promise<boolean> {
    if (this.load) {
      this.pending ||= force;
      return this.load;
    }
    if (!force && this.host.boardsReady) {
      return false;
    }
    const generation = this.generation;
    const load = Promise.resolve().then(async () => {
      try {
        do {
          this.pending = false;
          const payload = await client.request("factory.boards.list", {});
          if (
            generation !== this.generation ||
            !isRecord(payload) ||
            !Array.isArray(payload.boards)
          ) {
            return false;
          }
          const { boards } = normalizeCardsPayload({ boards: payload.boards });
          getFactoryState(this.host).boards = boards;
          this.publishCatalog(boards, true);
        } while (this.pending);
        return true;
      } catch {
        return false;
      } finally {
        if (this.load === load) {
          this.load = null;
        }
      }
    });
    this.load = load;
    return load;
  }

  private invalidate(): void {
    this.generation += 1;
    this.load = null;
    this.pending = false;
    this.lastChange = null;
    invalidateFactoryLoads(this.host);
  }

  private publishCatalog(boards: FactoryBoardSummary[], ready: boolean): void {
    this.host.setBoardsReady(ready);
    this.host.notify();
    this.onBoards(boards);
  }

  private clearRetry(): void {
    if (this.retryTimer !== null) {
      globalThis.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }
}
