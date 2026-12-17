import { describe, expect, it } from "vitest";

import {
  loadPersistedView,
  readPersistedView,
  resolvableView,
  savePersistedView,
  serializeView,
  viewFromState,
  viewStorageKey,
  VIEW_STORAGE_VERSION,
  type ViewStorage,
} from "./view-persistence.ts";

/** ticket: remembering the view must never resurrect an unusable board (ob-3i5.24). */
const known = {
  boards: ["openclaw-factory", "__all__"],
  agents: ["main", "writer"],
  statuses: ["open", "in_progress", "blocked", "deferred", "pinned", "hooked", "closed"],
  priorities: ["urgent", "high", "normal", "low"],
  attention: ["stale", "missingProof"],
};

function memoryStorage(seed: Record<string, string> = {}): ViewStorage & { data: Map<string, string> } {
  const data = new Map(Object.entries(seed));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
  };
}

describe("view storage key", () => {
  it("isolates profiles, workspaces and surfaces", () => {
    const base = { pluginId: "factory", profile: "alice", workspace: "proj", surface: "/app" };
    const key = viewStorageKey(base);
    expect(key).toBe("factory.view:factory:alice:proj:/app");
    expect(viewStorageKey({ ...base, profile: "bob" })).not.toBe(key);
    expect(viewStorageKey({ ...base, workspace: "other" })).not.toBe(key);
    expect(viewStorageKey({ ...base, surface: "/other" })).not.toBe(key);
  });

  it("refuses identifiers that could break the key", () => {
    expect(viewStorageKey({ pluginId: "be ads", profile: "a\u0000b" })).toBe(
      "factory.view:factory:default:default:default",
    );
  });
});

describe("reading a saved view", () => {
  it("round-trips what it wrote", () => {
    const view = viewFromState({
      boardFilter: "openclaw-factory",
      agentFilter: "writer",
      query: " parser ",
      priorityFilter: new Set(["high", "urgent"]),
      statusFilter: new Set(["open"]),
      attentionFilter: new Set(["stale"]),
      donePeriod: "week",
      layout: "compact",
      viewMode: "list",
      graphMode: true,
      emptyColumnMode: "collapse",
      emptyColumnModeTouched: true,
      epicColors: false,
      collapsedStatuses: new Set(["closed"]),
      expandedEmptyStatuses: new Set(["blocked"]),
    }, {
      collapsedEpics: { "openclaw-factory": ["epic-a"] },
      expandedEpics: { __all__: ["epic-b"] },
    });
    const raw = serializeView(view);
    expect(readPersistedView(raw)).toEqual({
      version: VIEW_STORAGE_VERSION,
      boardFilter: "openclaw-factory",
      agentFilter: "writer",
      query: "parser",
      priorityFilter: ["high", "urgent"],
      statusFilter: ["open"],
      attentionFilter: ["stale"],
      donePeriod: "week",
      layout: "compact",
      viewMode: "list",
      presentation: "graph",
      emptyColumnMode: "collapse",
      emptyColumnModeExplicit: true,
      epicColors: false,
      collapsedColumns: ["closed"],
      expandedColumns: ["blocked"],
      collapsedEpics: { "openclaw-factory": ["epic-a"] },
      expandedEpics: { __all__: ["epic-b"] },
    });
  });

  it("keeps only bounded epic choice lists", () => {
    const parsed = readPersistedView(JSON.stringify({
      version: 1,
      collapsedEpics: {
        "openclaw-factory": ["epic-a", "epic-a", "x".repeat(80), 7],
        " ": ["ignored"],
        broken: "not a list",
        empty: [],
      },
      expandedEpics: { open: ["epic-b"] },
    }));

    expect(parsed?.collapsedEpics).toEqual({ "openclaw-factory": ["epic-a"] });
    expect(parsed?.expandedEpics).toEqual({ open: ["epic-b"] });
  });

  it("persists hide only after an explicit personal choice", () => {
    const base = {
      boardFilter: "__all__",
      agentFilter: "all",
      query: "",
      priorityFilter: new Set<string>(),
      statusFilter: new Set<string>(),
      attentionFilter: new Set<string>(),
      donePeriod: "all",
      layout: "comfortable",
      viewMode: "board",
      emptyColumnMode: "hide",
      epicColors: true,
      collapsedStatuses: new Set<string>(),
      expandedEmptyStatuses: new Set<string>(),
    };
    const untouched = viewFromState({ ...base, emptyColumnModeTouched: false });
    expect(untouched).not.toHaveProperty("emptyColumnMode");
    expect(untouched).not.toHaveProperty("emptyColumnModeExplicit");

    const chosen = viewFromState({ ...base, emptyColumnModeTouched: true });
    expect(chosen.emptyColumnMode).toBe("hide");
    const restored = resolvableView(readPersistedView(serializeView(chosen)), {
      boards: [],
      agents: [],
      statuses: [],
      priorities: [],
      attention: [],
    });
    expect(restored?.emptyColumnMode).toBe("hide");
    expect(restored?.emptyColumnModeExplicit).toBe(true);
  });

  it("does not let a pre-flag saved mode override the store setting", () => {
    const legacy = readPersistedView(
      JSON.stringify({ version: 1, emptyColumnMode: "collapse" }),
    );
    expect(legacy?.emptyColumnMode).toBe("collapse");
    const applied = resolvableView(legacy, {
      boards: [],
      agents: [],
      statuses: [],
      priorities: [],
      attention: [],
    });
    expect(applied?.emptyColumnMode).toBeUndefined();
  });

  it("rejects anything it cannot trust", () => {
    expect(readPersistedView(null)).toBeNull();
    expect(readPersistedView("not json")).toBeNull();
    expect(readPersistedView("[]")).toBeNull();
    // A different schema version is not this build's business.
    expect(readPersistedView(JSON.stringify({ version: 99, boardFilter: "x" }))).toBeNull();
    // Unknown enums are dropped one by one, not accepted.
    const partial = readPersistedView(
      JSON.stringify({ version: 1, layout: "huge", viewMode: "board", query: "  " }),
    );
    expect(partial).toEqual({ version: 1, viewMode: "board" });
    // The epic-colour switch is a boolean or nothing at all.
    expect(readPersistedView(JSON.stringify({ version: 1, epicColors: "on" }))).toEqual({
      version: 1,
    });
    expect(readPersistedView(JSON.stringify({ version: 1, graphMode: "on" }))).toEqual({
      version: 1,
    });
  });

  it("migrates the legacy graph preference and prefers the presentation field", () => {
    const legacy = readPersistedView(JSON.stringify({ version: 1, graphMode: true }));
    expect(resolvableView(legacy, known)?.graphMode).toBe(true);
    const migrated = readPersistedView(JSON.stringify({
      version: 1,
      presentation: "kanban",
      graphMode: true,
    }));
    expect(resolvableView(migrated, known)?.graphMode).toBe(false);
    expect(readPersistedView(JSON.stringify({ version: 1, presentation: "timeline" }))).toEqual({
      version: 1,
    });
  });

  it("survives a storage that throws", () => {
    const broken: ViewStorage = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("full");
      },
    };
    expect(loadPersistedView(broken, "k")).toBeNull();
    expect(() =>
      savePersistedView(broken, "k", { version: VIEW_STORAGE_VERSION }),
    ).not.toThrow();
  });
});

describe("resolving a saved view against the current board", () => {
  it("keeps what still exists and drops what does not", () => {
    const saved = readPersistedView(
      JSON.stringify({
        version: 1,
        boardFilter: "deleted-board",
        agentFilter: "gone-agent",
        query: "x",
        statusFilter: ["open", "invented"],
        priorityFilter: ["high", "extreme"],
        attentionFilter: ["stale", "nope"],
        layout: "compact",
      }),
    );
    expect(resolvableView(saved, known)).toEqual({
      query: "x",
      statusFilter: ["open"],
      priorityFilter: ["high"],
      attentionFilter: ["stale"],
      layout: "compact",
      collapsedColumns: [],
      expandedColumns: [],
    });
  });

  it("keeps All and Unassigned, and a known board", () => {
    const saved = readPersistedView(
      JSON.stringify({ version: 1, boardFilter: "__all__", agentFilter: "default" }),
    );
    expect(resolvableView(saved, known)).toMatchObject({
      boardFilter: "__all__",
      agentFilter: "default",
    });
  });

  it("keeps explicit column choices and drops columns this build no longer has", () => {
    const saved = readPersistedView(
      JSON.stringify({
        version: 1,
        collapsedColumns: ["closed", "retired"],
        expandedColumns: ["blocked", "gone"],
      }),
    );
    const applied = resolvableView(saved, known);
    expect(applied?.collapsedColumns).toEqual(["closed"]);
    expect(applied?.expandedColumns).toEqual(["blocked"]);
  });

  it("passes per-board epic choices through", () => {
    const applied = resolvableView(readPersistedView(JSON.stringify({
      version: 1,
      collapsedEpics: { "openclaw-factory": ["epic-a"] },
      expandedEpics: { __all__: ["epic-b"] },
    })), known);
    expect(applied?.collapsedEpics).toEqual({ "openclaw-factory": ["epic-a"] });
    expect(applied?.expandedEpics).toEqual({ __all__: ["epic-b"] });
  });

  it("has nothing to apply when nothing was saved", () => {
    expect(resolvableView(null, known)).toBeNull();
  });
});
