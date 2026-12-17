import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import { isActiveFactoryCard, nextFactoryCardPosition } from "../lib/workboard/card-state.ts";
import { loadFactory } from "../lib/workboard/loading.ts";
import { moveFactoryCard } from "../lib/workboard/mutations.ts";
import {
  getFactoryRuntime,
  getFactoryState,
  hasCurrentFactoryCards,
  invalidateFactoryLoads,
  subscribeFactory,
  factoryHasActiveWrites,
} from "../lib/workboard/runtime.ts";
import {
  FACTORY_CHANGED_EVENT,
  type FactoryCard,
  type FactoryStatus,
} from "../lib/workboard/types.ts";

export type FactoryWidgetRuntime = {
  owner: object;
  client: GatewayBrowserClient;
  connected: boolean;
  loading: boolean;
  listeners: Set<() => void>;
  refresh: () => Promise<void>;
  notify: () => void;
  dispose: () => void;
};

const runtimes = new WeakMap<ControlUiHost, FactoryWidgetRuntime>();

export function acquireWidgetRuntime(host: ControlUiHost, listener: () => void) {
  let runtime = runtimes.get(host);
  if (!runtime) {
    let disposed = false;
    let pending: { error: string | null } | null = null;
    let load: Promise<void> | null = null;
    async function runPendingRefresh(): Promise<void> {
      if (!pending || disposed || !current.connected) {
        return;
      }
      if (load) {
        return load;
      }
      const owner = current.owner;
      const state = getFactoryState(owner);
      const factoryRuntime = getFactoryRuntime(owner);
      if (factoryHasActiveWrites(state)) {
        return;
      }
      const isCurrent = () => !disposed && current.owner === owner;
      const run = (async () => {
        while (pending && isCurrent() && current.connected && !factoryHasActiveWrites(state)) {
          const request = pending;
          pending = null;
          await loadFactory({
            host: owner,
            client: current.client,
            force: true,
            preserveError:
              state.error !== request.error && state.error !== factoryRuntime.loadError,
          });
        }
      })();
      load = run;
      try {
        await run;
      } finally {
        if (load === run) {
          load = null;
          // A write can settle after the loop defers but before this promise detaches.
          // Its notification still saw the old load; resume the retained request here too.
          if (pending) {
            void runPendingRefresh();
          }
        }
      }
    }
    const current: FactoryWidgetRuntime = {
      owner: {},
      client: host,
      connected: host.connection.connected,
      get loading() {
        return getFactoryState(current.owner).loading;
      },
      listeners: new Set(),
      notify() {
        for (const notify of current.listeners) {
          notify();
        }
        if (pending && !load) {
          void runPendingRefresh();
        }
      },
      async refresh() {
        if (disposed || !current.connected) {
          return;
        }
        pending = { error: getFactoryState(current.owner).error };
        return runPendingRefresh();
      },
      dispose() {
        disposed = true;
        invalidateFactoryLoads(current.owner);
        stopHost();
        stopEvents();
        stopState();
        current.listeners.clear();
      },
    };
    let stopState = subscribeFactory(current.owner, () => current.notify());
    let canWrite = host.connection.canWrite;
    const stopHost = host.subscribe(() => {
      const connection = host.connection;
      const connectedChanged = current.connected !== connection.connected;
      const writeChanged = canWrite !== connection.canWrite;
      canWrite = connection.canWrite;
      if (connectedChanged) {
        current.connected = connection.connected;
        load = null;
        pending = null;
        invalidateFactoryLoads(current.owner);
        stopState();
        current.owner = {};
        stopState = subscribeFactory(current.owner, () => current.notify());
        if (current.connected) {
          void current.refresh();
        }
      }
      // Roster, selection, and theme updates do not change Factory data.
      // Locale has its own reactive binding; mutation checks read live authority.
      if (connectedChanged || writeChanged) {
        current.notify();
      }
    });
    const stopEvents = host.onEvent(FACTORY_CHANGED_EVENT, (payload) => {
      if (!hasCurrentFactoryCards(current.owner, payload)) {
        void current.refresh();
      }
    });
    runtime = current;
    runtimes.set(host, runtime);
  }
  const entry = runtime;
  entry.listeners.add(listener);
  if (!getFactoryState(entry.owner).loaded && !entry.loading) {
    void entry.refresh();
  }
  return {
    runtime: entry,
    release() {
      entry.listeners.delete(listener);
      if (entry.listeners.size === 0 && runtimes.get(host) === entry) {
        runtimes.delete(host);
        entry.dispose();
      }
    },
  };
}

export class FactoryWidgetModel {
  constructor(
    readonly host: ControlUiHost,
    readonly runtime: FactoryWidgetRuntime,
    public props: Readonly<Record<string, unknown>>,
    private readonly isActive: () => boolean,
    private readonly mutationAllowed: () => boolean,
  ) {}
  get canMutate() {
    return this.isActive() && this.mutationAllowed();
  }
  get connected() {
    return this.runtime.connected;
  }
  get factoryStateHost() {
    return this.runtime.owner;
  }
  get factoryClient() {
    return this.canMutate && this.runtime.connected ? this.host : null;
  }
  get cards() {
    return getFactoryState(this.runtime.owner).cards.filter(isActiveFactoryCard);
  }
  get hasMore() {
    return Boolean(getFactoryState(this.runtime.owner).nextCursor);
  }
  get loadedCardCount() {
    return getFactoryState(this.runtime.owner).cards.length;
  }
  get loading() {
    return this.runtime.loading;
  }
  async loadMore(): Promise<boolean> {
    if (this.isActive() && this.connected) {
      return loadFactory({
        host: this.runtime.owner,
        client: this.host,
        more: true,
      });
    }
    return false;
  }
  get statuses() {
    return getFactoryState(this.runtime.owner).statuses;
  }
  get loaded() {
    return getFactoryState(this.runtime.owner).loaded;
  }
  get error() {
    return getFactoryState(this.runtime.owner).error;
  }
  readStringProp(key: string) {
    const value = this.props[key];
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
  }
  readPositiveIntegerProp(key: string, fallback: number) {
    const value = this.props[key];
    return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;
  }
  retryLoad() {
    if (this.isActive()) {
      void this.runtime.refresh();
    }
  }
  async moveCard(card: FactoryCard, status: FactoryStatus) {
    const client = this.factoryClient;
    if (!client || !isActiveFactoryCard(card) || card.status === status) {
      return;
    }
    const owner = this.runtime.owner;
    await moveFactoryCard({
      host: owner,
      client,
      cardId: card.id,
      status,
      position: nextFactoryCardPosition(getFactoryState(owner).cards, card, status),
    });
  }
  async handleStatusChange(event: Event) {
    const card = this.cards.find((candidate) => candidate.id === this.readStringProp("cardId"));
    // SAFETY: The card renderer attaches this handler directly to its native status select.
    const selected = (event.currentTarget as HTMLSelectElement).value;
    const status = this.statuses.find((candidate) => candidate === selected);
    if (card && status) {
      await this.moveCard(card, status);
    }
  }
}
