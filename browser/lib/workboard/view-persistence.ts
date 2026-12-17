/**
 * ticket: the viewer remembers how the person left it (ob-3i5.24).
 *
 * This is personal UI state, not board configuration: which board was open,
 * which assignee, which filters, which layout. It lives in the browser, keyed
 * by profile and workspace, and it is validated on the way in: a saved board
 * that no longer exists, an agent that was removed or a status this build does
 * not know fall back to the default instead of producing an empty board.
 *
 * Everything here is a pure function over strings and plain values, so the
 * rules are testable without a browser.
 */

export const VIEW_STORAGE_VERSION = 1;
export const MAX_QUERY_CHARS = 200;
/** Bounds keep stale or hostile browser state from growing without limit. */
export const MAX_COLLAPSED_EPIC_BOARDS = 32;
export const MAX_COLLAPSED_EPICS_PER_BOARD = 250;

/** Explicit epic choices by board filter; the view itself is already workspace-scoped. */
export type PersistedEpicChoices = Readonly<Record<string, readonly string[]>>;

export interface PersistedBoardView {
  readonly version: number;
  readonly boardFilter?: string;
  readonly agentFilter?: string;
  readonly query?: string;
  readonly priorityFilter?: readonly string[];
  readonly statusFilter?: readonly string[];
  readonly attentionFilter?: readonly string[];
  readonly donePeriod?: string;
  readonly layout?: string;
  readonly viewMode?: string;
  readonly presentation?: string;
  readonly graphMode?: boolean;
  readonly emptyColumnMode?: string;
  /**
   * The person chose the empty-column mode themselves; only then does it
   * outrank the store setting on restore. Older records never set it, so a
   * historical always-written mode cannot pin a board to a retired value.
   */
  readonly emptyColumnModeExplicit?: boolean;
  /** Personal switch for the per-epic accent colour; on when absent. */
  readonly epicColors?: boolean;
  /** Columns the person collapsed explicitly, by status key. */
  readonly collapsedColumns?: readonly string[];
  /** Empty columns the person expanded explicitly, overriding auto-collapse. */
  readonly expandedColumns?: readonly string[];
  /** Epics the person collapsed, remembered per board. */
  readonly collapsedEpics?: PersistedEpicChoices;
  /** Epics the person expanded over a default collapse, remembered per board. */
  readonly expandedEpics?: PersistedEpicChoices;
}

export interface ViewScope {
  readonly pluginId?: string;
  readonly profile?: string | null;
  readonly workspace?: string | null;
  readonly surface?: string;
}

/** One key per person, workspace and surface; unrelated contexts never collide. */
export function viewStorageKey(scope: ViewScope): string {
  const part = (value: string | null | undefined, fallback: string) => {
    const text = typeof value === "string" ? value.trim() : "";
    return text && /^[A-Za-z0-9._:@/-]{1,64}$/.test(text) ? text : fallback;
  };
  return [
    "factory.view",
    part(scope.pluginId, "factory"),
    part(scope.profile, "default"),
    part(scope.workspace, "default"),
    part(scope.surface, "default"),
  ].join(":");
}

function stringList(value: unknown, limit: number): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const seen: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const text = entry.trim();
    if (!text || text.length > 64 || seen.includes(text)) continue;
    seen.push(text);
    if (seen.length >= limit) break;
  }
  return seen.length ? seen : undefined;
}

function text(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= limit ? trimmed : undefined;
}

function oneOf(value: unknown, allowed: readonly string[]): string | undefined {
  return typeof value === "string" && allowed.includes(value) ? value : undefined;
}

function epicChoices(value: unknown): PersistedEpicChoices | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const result: Record<string, string[]> = {};
  let boards = 0;
  for (const [entry, ids] of Object.entries(value)) {
    const board = text(entry, 120);
    const list = stringList(ids, MAX_COLLAPSED_EPICS_PER_BOARD);
    if (!board || !list) continue;
    result[board] = list;
    boards += 1;
    if (boards >= MAX_COLLAPSED_EPIC_BOARDS) break;
  }
  return boards ? result : undefined;
}

/** A stored value, accepted only when it is the shape this build understands. */
export function readPersistedView(raw: string | null | undefined): PersistedBoardView | null {
  if (typeof raw !== "string" || !raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (record.version !== VIEW_STORAGE_VERSION) return null;
  const collapsedEpics = epicChoices(record.collapsedEpics);
  const expandedEpics = epicChoices(record.expandedEpics);
  return {
    version: VIEW_STORAGE_VERSION,
    ...(text(record.boardFilter, 120) ? { boardFilter: text(record.boardFilter, 120)! } : {}),
    ...(text(record.agentFilter, 120) ? { agentFilter: text(record.agentFilter, 120)! } : {}),
    ...(text(record.query, MAX_QUERY_CHARS) ? { query: text(record.query, MAX_QUERY_CHARS)! } : {}),
    ...(stringList(record.priorityFilter, 4)
      ? { priorityFilter: stringList(record.priorityFilter, 4)! }
      : {}),
    ...(stringList(record.statusFilter, 8)
      ? { statusFilter: stringList(record.statusFilter, 8)! }
      : {}),
    ...(stringList(record.attentionFilter, 4)
      ? { attentionFilter: stringList(record.attentionFilter, 4)! }
      : {}),
    ...(oneOf(record.donePeriod, ["all", "week"]) ? { donePeriod: String(record.donePeriod) } : {}),
    ...(oneOf(record.layout, ["comfortable", "compact"])
      ? { layout: String(record.layout) }
      : {}),
    ...(oneOf(record.viewMode, ["board", "list"]) ? { viewMode: String(record.viewMode) } : {}),
    ...(oneOf(record.presentation, ["kanban", "graph"])
      ? { presentation: String(record.presentation) }
      : {}),
    ...(typeof record.graphMode === "boolean" ? { graphMode: record.graphMode } : {}),
    ...(oneOf(record.emptyColumnMode, ["show", "collapse", "hide"])
      ? { emptyColumnMode: String(record.emptyColumnMode) }
      : {}),
    ...(typeof record.emptyColumnModeExplicit === "boolean"
      ? { emptyColumnModeExplicit: record.emptyColumnModeExplicit }
      : {}),
    ...(typeof record.epicColors === "boolean" ? { epicColors: record.epicColors } : {}),
    ...(stringList(record.collapsedColumns, 8)
      ? { collapsedColumns: stringList(record.collapsedColumns, 8)! }
      : {}),
    ...(stringList(record.expandedColumns, 8)
      ? { expandedColumns: stringList(record.expandedColumns, 8)! }
      : {}),
    ...(collapsedEpics ? { collapsedEpics } : {}),
    ...(expandedEpics ? { expandedEpics } : {}),
  };
}

export function serializeView(view: PersistedBoardView): string {
  return JSON.stringify({ ...view, version: VIEW_STORAGE_VERSION });
}

/** What is worth remembering about the current board. */
export function viewFromState(state: {
  boardFilter: string;
  agentFilter: string;
  query: string;
  priorityFilter: ReadonlySet<string>;
  statusFilter: ReadonlySet<string>;
  attentionFilter: ReadonlySet<string>;
  donePeriod: string;
  layout: string;
  viewMode: string;
  graphMode?: boolean;
  emptyColumnMode: string;
  emptyColumnModeTouched: boolean;
  epicColors: boolean;
  collapsedStatuses: ReadonlySet<string>;
  expandedEmptyStatuses: ReadonlySet<string>;
}, epicChoices?: {
  readonly collapsedEpics?: PersistedEpicChoices;
  readonly expandedEpics?: PersistedEpicChoices;
}): PersistedBoardView {
  const list = (values: ReadonlySet<string>) => [...values].sort();
  return {
    version: VIEW_STORAGE_VERSION,
    boardFilter: state.boardFilter,
    agentFilter: state.agentFilter,
    ...(state.query.trim() ? { query: state.query.trim() } : {}),
    ...(state.priorityFilter.size ? { priorityFilter: list(state.priorityFilter) } : {}),
    ...(state.statusFilter.size ? { statusFilter: list(state.statusFilter) } : {}),
    ...(state.attentionFilter.size ? { attentionFilter: list(state.attentionFilter) } : {}),
    donePeriod: state.donePeriod,
    layout: state.layout,
    viewMode: state.viewMode,
    presentation: state.graphMode ? "graph" : "kanban",
    // Only an explicit personal choice is persisted: an untouched board keeps
    // following its store setting on the next load (ob-3i5.237).
    ...(state.emptyColumnModeTouched
      ? { emptyColumnMode: state.emptyColumnMode, emptyColumnModeExplicit: true }
      : {}),
    epicColors: state.epicColors,
    // Column choices are personal layout, so they belong with the saved view
    // and are keyed by status, never by position (ob-3i5.30).
    ...(state.collapsedStatuses.size
      ? { collapsedColumns: [...state.collapsedStatuses].sort() }
      : {}),
    ...(state.expandedEmptyStatuses.size
      ? { expandedColumns: [...state.expandedEmptyStatuses].sort() }
      : {}),
    ...(epicChoices?.collapsedEpics && Object.keys(epicChoices.collapsedEpics).length
      ? { collapsedEpics: epicChoices.collapsedEpics }
      : {}),
    ...(epicChoices?.expandedEpics && Object.keys(epicChoices.expandedEpics).length
      ? { expandedEpics: epicChoices.expandedEpics }
      : {}),
  };
}

export interface AppliedView {
  readonly boardFilter?: string;
  readonly agentFilter?: string;
  readonly query?: string;
  readonly priorityFilter: readonly string[];
  readonly statusFilter: readonly string[];
  readonly attentionFilter: readonly string[];
  readonly donePeriod?: string;
  readonly layout?: string;
  readonly viewMode?: string;
  readonly presentation?: string;
  readonly graphMode?: boolean;
  readonly emptyColumnMode?: string;
  readonly emptyColumnModeExplicit?: boolean;
  readonly epicColors?: boolean;
  readonly collapsedColumns?: readonly string[];
  readonly expandedColumns?: readonly string[];
  readonly collapsedEpics?: PersistedEpicChoices;
  readonly expandedEpics?: PersistedEpicChoices;
}

/**
 * The saved view as the current board can actually show it. A reference that no
 * longer exists becomes the default, never an unusable filter.
 */
export function resolvableView(
  saved: PersistedBoardView | null,
  known: {
    readonly boards: readonly string[];
    readonly agents: readonly string[];
    readonly statuses: readonly string[];
    readonly priorities: readonly string[];
    readonly attention: readonly string[];
  },
): AppliedView | null {
  if (!saved) return null;
  const board = saved.boardFilter && known.boards.includes(saved.boardFilter)
    ? saved.boardFilter
    : undefined;
  const agent =
    saved.agentFilter &&
    (saved.agentFilter === "all" ||
      saved.agentFilter === "default" ||
      known.agents.includes(saved.agentFilter))
      ? saved.agentFilter
      : undefined;
  const keep = (values: readonly string[] | undefined, allowed: readonly string[]) =>
    (values ?? []).filter((value) => allowed.includes(value));
  const graphMode = saved.presentation
    ? saved.presentation === "graph"
    : saved.graphMode;
  return {
    ...(board !== undefined ? { boardFilter: board } : {}),
    ...(agent !== undefined ? { agentFilter: agent } : {}),
    ...(saved.query ? { query: saved.query } : {}),
    priorityFilter: keep(saved.priorityFilter, known.priorities),
    statusFilter: keep(saved.statusFilter, known.statuses),
    attentionFilter: keep(saved.attentionFilter, known.attention),
    ...(saved.donePeriod ? { donePeriod: saved.donePeriod } : {}),
    ...(saved.layout ? { layout: saved.layout } : {}),
    ...(saved.viewMode ? { viewMode: saved.viewMode } : {}),
    ...(typeof graphMode === "boolean" ? { graphMode } : {}),
    ...(saved.emptyColumnMode && saved.emptyColumnModeExplicit === true
      ? { emptyColumnMode: saved.emptyColumnMode, emptyColumnModeExplicit: true }
      : {}),
    ...(typeof saved.epicColors === "boolean" ? { epicColors: saved.epicColors } : {}),
    // A column this build no longer has is ignored rather than resurrected.
    collapsedColumns: keep(saved.collapsedColumns, known.statuses),
    expandedColumns: keep(saved.expandedColumns, known.statuses),
    ...(saved.collapsedEpics && Object.keys(saved.collapsedEpics).length
      ? { collapsedEpics: saved.collapsedEpics }
      : {}),
    ...(saved.expandedEpics && Object.keys(saved.expandedEpics).length
      ? { expandedEpics: saved.expandedEpics }
      : {}),
  };
}

export interface ViewStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** Storage is best effort: a denied or full store must not break the viewer. */
export function loadPersistedView(storage: ViewStorage | undefined, key: string) {
  try {
    return readPersistedView(storage?.getItem(key) ?? null);
  } catch {
    return null;
  }
}

export function savePersistedView(
  storage: ViewStorage | undefined,
  key: string,
  view: PersistedBoardView,
): void {
  try {
    storage?.setItem(key, serializeView(view));
  } catch {
    // A full or denied store only costs the memory of the view.
  }
}
