/**
 * Empty-column handling is one tri-state, but the store keeps it as the two
 * legacy booleans `hideEmpty` and `autoCollapseEmpty`. The board already gives
 * collapse priority over hide, so deriving the mode with the same priority
 * shows the behaviour the board actually applies to a legacy pair that sets
 * both.
 */

export type EmptyColumnMode = "show" | "collapse" | "hide";

export interface EmptyColumnBooleans {
  readonly hideEmpty: boolean;
  readonly autoCollapseEmpty: boolean;
}

/** The mode a stored pair applies: collapse wins over a contradictory hide. */
export function emptyColumnModeFrom(columns: EmptyColumnBooleans): EmptyColumnMode {
  if (columns.autoCollapseEmpty) return "collapse";
  return columns.hideEmpty ? "hide" : "show";
}

/** The only boolean pair this mode may persist. */
export function emptyColumnBooleansFrom(mode: EmptyColumnMode): EmptyColumnBooleans {
  return {
    hideEmpty: mode === "hide",
    autoCollapseEmpty: mode === "collapse",
  };
}

/** Open is the board's permanent fallback column, even when it has no cards. */
export function isEmptyColumnVisible(
  status: string,
  cardCount: number,
  mode: EmptyColumnMode,
): boolean {
  return status === "open" || cardCount > 0 || mode !== "hide";
}

/** Automatic collapsing never folds away the Open fallback. */
export function shouldAutoCollapseEmptyColumn(
  status: string,
  cardCount: number,
  mode: EmptyColumnMode,
  explicitlyExpanded: boolean,
): boolean {
  return status !== "open" && cardCount === 0 && mode === "collapse" && !explicitlyExpanded;
}
