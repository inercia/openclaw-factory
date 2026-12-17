import { FACTORY_ALL_BOARDS_FILTER } from "../../lib/workboard/board-filter.ts";

/**
 * factory: canonical link to this plugin's Settings editor, relative to the host
 * base path. `view=settings` selects the editor tabs instead of the plugin
 * overview. Settings access stays with the host: the board only links to the
 * existing editor, it never mutates configuration itself.
 */
export function factorySettingsHref(host: { basePath: string; pluginId: string }): string {
  const basePath = host.basePath.replace(/\/+$/, "");
  return `${basePath}/settings/plugins/${encodeURIComponent(host.pluginId)}?view=settings`;
}

export function factoryPageTarget(
  boardId?: string,
  deepLink?: { readonly workspaceId?: string; readonly ticketId?: string },
) {
  return {
    id: "factory",
    path: boardId && boardId !== FACTORY_ALL_BOARDS_FILTER ? [boardId] : [],
    ...((deepLink?.workspaceId || deepLink?.ticketId)
      ? {
          params: {
            ...(deepLink.workspaceId ? { workspaceId: deepLink.workspaceId } : {}),
            ...(deepLink.ticketId ? { ticketId: deepLink.ticketId } : {}),
          },
        }
      : {}),
  };
}
