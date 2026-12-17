/** @jsxImportSource @solidjs/web */
import { render } from "@solidjs/web";
import type { ControlUiAccessory } from "openclaw/plugin-sdk/control-ui";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { createMemo, createSignal, Show } from "solid-js";
import { ticketLinkOfRow, type TicketSessionLink } from "../src/shared/session-link.ts";
import type { ViewerSnapshot } from "../src/shared/viewer-types.ts";
import { icons } from "./components/icons.tsx";
import { t } from "./i18n/index.ts";
import { toListResult } from "./lib/factory/adapter.ts";
import { isAllStoresWorkspace } from "./lib/store-identity.ts";
import { factoryCardBoardId } from "./lib/workboard/board-filter.ts";
import { isActiveFactoryCard } from "./lib/workboard/card-state.ts";
import { normalizeFactoryChange } from "./lib/workboard/change-payload.ts";
import { normalizeCardsPayload } from "./lib/workboard/normalization.ts";
import { findFactorySessionCard } from "./lib/workboard/session-links.ts";
import { createFactorySessionResolver } from "./lib/workboard/session-resolution.ts";
import { FACTORY_CHANGED_EVENT, type FactoryCard } from "./lib/workboard/types.ts";
import { matchesAgentScope } from "./pages/workboard/agent-filter.ts";
import { factoryPageTarget } from "./pages/workboard/page-target.ts";

export function createFactorySessionAccessory(
  request: (method: string, params?: unknown) => Promise<unknown>,
): ControlUiAccessory["mount"] {
  return (container, initialContext) => {
    let context = initialContext;
    let disposed = false;
    const host = context.host;
    const [revision, setRevision] = createSignal(0);
    const publish = () => setRevision((value) => value + 1);
    let sessionKey: string | null = null;
    let sessionLink: TicketSessionLink | null = null;
    let cards: FactoryCard[] = [];
    let cardsWorkspaceId: string | undefined;
    let cardsGeneration: number | undefined;
    let load: object | null = null;
    let pending = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    function clearRetry() {
      clearTimeout(retry);
      retry = undefined;
    }
    async function refresh() {
      if (!sessionKey) {
        return;
      }
      if (load) {
        pending = true;
        return;
      }
      const token = {};
      load = token;
      const link = sessionLink;
      try {
        do {
          pending = false;
          let workspaceId = link?.workspaceId;
          if (!workspaceId) {
            const payload = await request("factory.viewer.workspaces.list", {});
            if (load !== token) {
              return;
            }
            const workspaces = isRecord(payload) && Array.isArray(payload.workspaces)
              ? payload.workspaces
              : [];
            const only = workspaces.length === 1 ? workspaces[0] : null;
            workspaceId = isRecord(only) && typeof only.id === "string" ? only.id : undefined;
            if (!workspaceId) return;
          }
          const payload = await request("factory.viewer.snapshot.read", { workspaceId });
          if (load !== token) {
            return;
          }
          if (
            !isRecord(payload) ||
            payload.schemaVersion !== 1 ||
            payload.workspaceId !== workspaceId ||
            !Array.isArray(payload.boards) ||
            !Array.isArray(payload.unfiled)
          ) {
            throw new Error("Invalid Factory session response");
          }
          const page = normalizeCardsPayload(toListResult(payload as unknown as ViewerSnapshot));
          cards = page.cards;
          cardsWorkspaceId = workspaceId;
          cardsGeneration = typeof payload.generation === "number" ? payload.generation : undefined;
          clearRetry();
          publish();
        } while (pending);
      } catch {
        if (load === token && retry === undefined) {
          retry = setTimeout(() => {
            retry = undefined;
            void refresh();
          }, 2_000);
        }
      } finally {
        if (load === token) {
          load = null;
        }
      }
    }
    const resolver = createFactorySessionResolver(host, () => {
      const resolution = resolver.resolution;
      const nextLink = resolution?.status === "resolved"
        ? ticketLinkOfRow(resolution.session)
        : null;
      const changed = nextLink?.workspaceId !== sessionLink?.workspaceId ||
        nextLink?.ticketId !== sessionLink?.ticketId ||
        nextLink?.boardId !== sessionLink?.boardId;
      if (changed) {
        sessionLink = nextLink;
        cards = [];
        cardsWorkspaceId = undefined;
        cardsGeneration = undefined;
        load = null;
        pending = false;
        clearRetry();
        void refresh();
      }
      publish();
    });
    function sync() {
      const key =
        context.presented && !context.signal.aborted && host.connection.connected
          ? host.sessions.normalizeKey(context.props.sessionKey)
          : "";
      const next = key && key !== "global" && key !== "unknown" ? key : null;
      const sessionChanged = next !== sessionKey;
      if (sessionChanged) {
        sessionKey = next;
        sessionLink = null;
        cards = [];
        cardsWorkspaceId = undefined;
        cardsGeneration = undefined;
        load = null;
        pending = false;
        clearRetry();
      }
      resolver.sync(next ?? undefined, next !== null);
      if (sessionChanged && sessionKey && !sessionLink) void refresh();
      publish();
    }
    function linkedTicket(card: FactoryCard): {
      workspaceId: string;
      ticketId: string;
      boardId?: string;
    } | null {
      const link = sessionLink;
      if (link) {
        const qualifiedId = `${link.workspaceId}/${link.ticketId}`;
        if (card.id !== link.ticketId && card.id !== qualifiedId) return null;
        return {
          workspaceId: link.workspaceId,
          ticketId: link.ticketId,
          ...(link.boardId ? { boardId: link.boardId } : {}),
        };
      }
      if (cardsWorkspaceId && !isAllStoresWorkspace(cardsWorkspaceId)) {
        const prefix = `${cardsWorkspaceId}/`;
        return {
          workspaceId: cardsWorkspaceId,
          ticketId: card.id.startsWith(prefix) ? card.id.slice(prefix.length) : card.id,
        };
      }
      if (isAllStoresWorkspace(cardsWorkspaceId)) {
        const separator = card.id.indexOf("/");
        const workspaceId = card.id.slice(0, separator);
        const prefix = `${workspaceId}/`;
        if (separator > 0 && card.id.startsWith(prefix)) {
          return { workspaceId, ticketId: card.id.slice(prefix.length) };
        }
      }
      return null;
    }
    function sessionCard(): FactoryCard | null {
      const link = sessionLink;
      if (link) {
        const exact = cards.find((card) =>
          card.id === link.ticketId || card.id === `${link.workspaceId}/${link.ticketId}`,
        );
        if (exact) return exact;
      }
      return sessionKey ? findFactorySessionCard(cards, sessionKey) : null;
    }
    const displayTicketId = (card: FactoryCard) => {
      const linked = linkedTicket(card);
      if (linked) return linked.ticketId;
      const separator = isAllStoresWorkspace(cardsWorkspaceId) ? card.id.indexOf("/") : -1;
      return separator > 0 ? card.id.slice(separator + 1) : card.id;
    };
    function pageTarget(card: FactoryCard) {
      const linked = linkedTicket(card);
      let boardId = linked?.boardId ?? factoryCardBoardId(card);
      if (linked && boardId.startsWith(`${linked.workspaceId}/`)) {
        boardId = boardId.slice(linked.workspaceId.length + 1);
      }
      return factoryPageTarget(boardId, linked ?? undefined);
    }
    function SessionAccessory() {
      const card = createMemo(() => {
        revision();
        const current = context.presented && host.connection.connected ? sessionCard() : null;
        return current && isActiveFactoryCard(current) ? current : null;
      });
      const ticketId = () => card() ? displayTicketId(card()!) : "";
      const target = () => pageTarget(card()!);
      return (
        <Show when={card()}>
          {(current) => (
            <a
              class="factory-session-chip"
              href={host.navigation.pageHref(target())}
              aria-label={`${ticketId()} ${current().title} — ${t(`factory.status.${current().status}`)}`}
              onClick={(event: MouseEvent) => {
                if (
                  event.button !== 0 ||
                  event.metaKey ||
                  event.ctrlKey ||
                  event.shiftKey ||
                  event.altKey
                ) {
                  return;
                }
                event.preventDefault();
                if (
                  disposed ||
                  !context.presented ||
                  context.signal.aborted ||
                  !host.connection.connected
                ) {
                  return;
                }
                const activeCard = findFactorySessionCard(cards, context.props.sessionKey);
                if (!activeCard || !isActiveFactoryCard(activeCard)) {
                  return;
                }
                if (
                  !matchesAgentScope(
                    activeCard,
                    host.agents.defaultId ?? host.connection.assistantAgentId,
                    host.agents.scopeId,
                  )
                ) {
                  host.agents.setScope(null);
                }
                host.navigation.openPage(pageTarget(activeCard));
              }}
            >
              {icons.kanban}
              <span class="factory-session-chip__id">{ticketId()}</span>
              <span class="factory-session-chip__title">{current().title}</span>
              <span class="factory-session-chip__status">
                {t(`factory.status.${current().status}`)}
              </span>
            </a>
          )}
        </Show>
      );
    }
    const disposeRoot = render(() => <SessionAccessory />, container);
    const stopHost = host.subscribe(sync);
    const stopEvents = host.onEvent(FACTORY_CHANGED_EVENT, (payload) => {
      const change = normalizeFactoryChange(payload);
      if (change?.cardsRevision !== undefined && change.cardsRevision === cardsGeneration) {
        return;
      }
      void refresh();
    });
    sync();
    return {
      update(next) {
        context = next;
        sync();
      },
      dispose() {
        disposed = true;
        stopHost();
        resolver.dispose();
        load = null;
        sessionKey = null;
        sessionLink = null;
        clearRetry();
        stopEvents();
        disposeRoot();
      },
    };
  };
}
