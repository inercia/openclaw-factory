/**
 * Factory Control UI entry.
 *
 * Mounts the Workboard presentation that this plugin reuses, driven by a
 * transport that answers the ported loader from the native `factory.viewer.*`
 * reads. The Gateway advertises the authorized write surface described in
 * docs/reference/security.md; the UI renders mutation affordances only for the
 * capabilities actually enabled in the active store.
 */

import { defineControlUiPlugin } from "openclaw/plugin-sdk/control-ui";

import { bindFactoryHost } from "./host.ts";
import {
  FACTORY_SNAPSHOT_CHANGED_EVENT,
  createSnapshotTransport,
} from "./lib/factory/transport.ts";
import { createDashboardSettingsClient } from "./lib/factory/dashboard-settings.ts";
import { createFactoryCapability } from "./lib/workboard/capability.ts";
import {
  createFactoryMarkdownLinkProvider,
  type FactoryMarkdownLinkProvider,
} from "./lib/factory/ticket-links.ts";
import { createLazyFactoryPage } from "./pages/workboard/lazy-page.ts";
import { factoryPageTarget } from "./pages/workboard/page-target.ts";
import { createFactorySessionAccessory } from "./session-accessory.tsx";

import "./components/toast.css";
import "./styles/session-chip.css";
import "./styles/workboard.css";

// The graph view owns activation; exporting this loader makes the graph chunk
// reachable without evaluating Cytoscape on the ordinary board path.
export {
  loadFactoryGraphRenderer,
  loadFactoryGraphView,
} from "./pages/workboard/graph-renderer-loader.ts";

export default defineControlUiPlugin({
  id: "factory",
  activate(host) {
    const unbind = bindFactoryHost(host);
    const factory = createFactoryCapability();
    const transport = createSnapshotTransport({
      call: (method, params) =>
        host.request(method, (params ?? {}) as Record<string, unknown>),
      events: {
        subscribe: (listener) => host.onEvent(FACTORY_SNAPSHOT_CHANGED_EVENT, listener),
        connected: () => host.connection.connected,
        subscribeConnection: (listener) => host.subscribe(listener),
      },
    });

    const dashboardSettings = createDashboardSettingsClient(transport);
    const ticketLinkProvider = createFactoryMarkdownLinkProvider({
      workspaces: () => transport.workspaces(),
      request: (method, params) => host.request(method, (params ?? {}) as Record<string, unknown>),
      preferredWorkspace: () => transport.workspaceId(),
      pageTarget: (deepLink) => factoryPageTarget(undefined, deepLink),
      pageHref: (target) => host.navigation.pageHref(target),
      refresh: () => host.ui.invalidate(),
    });
    const markdownUi = host.ui as typeof host.ui & {
      registerMarkdownLinkProvider?: (provider: FactoryMarkdownLinkProvider) => () => void;
    };
    const unregisterTicketLinks = markdownUi.registerMarkdownLinkProvider?.(ticketLinkProvider);
    let ticketLinksConnected = false;
    const startTicketLinks = () => {
      if (host.connection.connected && !ticketLinksConnected) {
        ticketLinksConnected = true;
        ticketLinkProvider.invalidate();
        ticketLinkProvider.start();
      } else if (!host.connection.connected) {
        ticketLinksConnected = false;
      }
    };
    startTicketLinks();
    const stopTicketLinkConnection = host.subscribe(startTicketLinks);

    const registrations = [
      ...(unregisterTicketLinks ? [unregisterTicketLinks] : []),
      stopTicketLinkConnection,
      host.ui.registerPage({
        id: "factory",
        label: "Factory",
        mount: createLazyFactoryPage(async () => {
          const { createFactoryPage } = await import("./pages/workboard/workboard-page.tsx");
          // The gateway advertises whether mutations are enabled; the page only
          // renders write affordances when it says yes.
          const capability = await transport.capabilities();
          return createFactoryPage(factory, () => undefined, {
            requestTransport: transport,
            startupPreflight: {
              check: async (workspaceId, refresh) =>
                host.request("factory.viewer.startup.preflight", {
                  workspaceId,
                  ...(refresh ? { refresh: true } : {}),
                }) as Promise<import("../src/shared/startup-preflight.ts").FactoryStartupPreflightResult>,
            },
            ...(capability.bootstrap?.available
              ? {
                  storeBootstrap: {
                    create: () =>
                      host.request("factory.stores.bootstrap", {}) as Promise<
                        import("../src/shared/store-bootstrap.ts").FactoryStoreBootstrapResult
                      >,
                  },
                }
              : {}),
            refreshCapabilities: () => transport.capabilities(),
            canWrite: capability.enabled,
            canCreate: capability.create,
            canDelete: capability.allowDelete,
            canRepairAssignees: capability.repairAssignees === true,
            snapshotPollIntervalMs: capability.snapshotPollIntervalMs,
            // The operator decides whether a manual Start hands over the view
            // (ob-3i5.56); the scheduler never does.
            openAfterStart: capability.sessions?.openAfterStart !== false,
            // The Gateway advertises the configured prompt actions; without
            // this the card menu has nothing to render (ob-3i5.39).
            ...(capability.prompts?.actions?.length
              ? { promptActions: capability.prompts.actions }
              : {}),
            ...(capability.delivery ? { deliveryCapabilities: capability.delivery } : {}),
            ...(capability.discoveryCandidates
              ? { discoveryCandidates: capability.discoveryCandidates }
              : {}),
            ...(capability.scheduler?.enabled
              ? { scheduler: capability.scheduler }
              : {}),
            // One store at a time: the page owns the choice, the transport owns
            // the routing of every RPC to it (ob-gqo.4).
            stores: {
              list: (refresh) => transport.workspaces({ refresh }),
              select: (workspaceId) => transport.selectWorkspace(workspaceId),
            },
            delivery: {
              read: () => transport.delivery(),
              save: (policy, expectedRevision) =>
                transport.saveDelivery(policy, expectedRevision),
            },
            store: {
              save: (patch) => transport.saveStore(patch),
            },
            dashboardSettings: {
              read: () => dashboardSettings.read(),
              update: (patch) => dashboardSettings.update(patch),
            },
            // One group setting for every ticket-work session, including the
            // scheduler's; empty means the capability carried none.
            ...(capability.sessions?.group
              ? { sessionGroup: capability.sessions.group }
              : {}),
            // The scheduler's Next resolves the same managed-worktree plan as
            // a manual Start, so it needs the same advertised policy.
            ...(capability.sessions?.worktree
              ? { sessionWorktree: capability.sessions.worktree }
              : {}),
          });
        }),
      }),
      host.ui.registerNavigation({
        id: "factory",
        label: "Factory",
        page: factoryPageTarget(),
        icon: "kanban",
        order: 10,
      }),
      host.ui.registerAccessory({
        id: "linked-card",
        placement: "session-header",
        mount: createFactorySessionAccessory((method, params) =>
          host.request(method, (params ?? {}) as Record<string, unknown>)),
      }),
      factory.subscribe(host.ui.invalidate),
    ];

    return () => {
      for (const dispose of registrations.toReversed()) dispose();
      ticketLinkProvider.dispose();
      factory.dispose();
      unbind();
    };
  },
});
