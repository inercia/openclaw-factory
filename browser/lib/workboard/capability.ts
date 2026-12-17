import { setFactoryCards } from "./card-state.ts";
import {
  getFactoryRuntime,
  getFactoryState,
  notifyFactory,
  resetFactoryConnectionState,
  stopFactoryLiveRefresh,
  subscribeFactory,
} from "./runtime.ts";
import type { FactoryUiState } from "./types.ts";

export type FactoryCapability = {
  readonly state: FactoryUiState;
  readonly boardsReady: boolean;
  notify: () => void;
  setBoardsReady: (ready: boolean) => void;
  clearCatalog: () => void;
  subscribe: (listener: () => void) => () => void;
  dispose: () => void;
};

export function createFactoryCapability(): FactoryCapability {
  let disposed = false;
  let boardsReady = false;
  const capability: FactoryCapability = {
    get state() {
      return getFactoryState(capability);
    },
    get boardsReady() {
      return boardsReady;
    },
    notify() {
      if (disposed) {
        return;
      }
      notifyFactory(capability);
    },
    setBoardsReady(ready) {
      boardsReady = ready;
    },
    clearCatalog() {
      const hadRows = capability.state.boards.length > 0 || capability.state.cards.length > 0;
      const wasReady = boardsReady;
      boardsReady = false;
      capability.state.boards = [];
      setFactoryCards(capability.state, []);
      capability.state.loaded = false;
      capability.state.loadAttempted = false;
      if (hadRows || wasReady) {
        capability.notify();
      }
    },
    subscribe(listener) {
      return subscribeFactory(capability, listener);
    },
    dispose() {
      disposed = true;
      stopFactoryLiveRefresh(capability);
      resetFactoryConnectionState(capability);
      getFactoryRuntime(capability).listeners?.clear();
    },
  };
  return capability;
}
