import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import type { FactoryIssueDto } from "../../shared/contracts.ts";
import { decodeListPayload } from "../store/decode.ts";
import {
  registerFactoryViewerGateway,
  type FactoryViewerGatewayHost,
  type FactoryViewerRequest,
} from "../gateway/register.ts";
import { projectBoards } from "../store/project.ts";
import { FactoryReadError, type FactoryReadRequest, type FactoryReadResult } from "../store/runner.ts";
import { FactorySnapshotService } from "../store/snapshots.ts";
import { repositoryFor } from "../test-support/repository.ts";
import { WorkspaceRegistry, type FactoryStoreReader } from "../store/workspaces.ts";

function issue(overrides: Partial<FactoryIssueDto> & { id: string }): FactoryIssueDto {
  return {
    title: overrides.id,
    issueType: "task",
    status: "open",
    priority: 1,
    labels: [],
    dependencyCount: 0,
    dependentCount: 0,
    commentCount: 0,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function board(id: string, key: string): FactoryIssueDto {
  return issue({ id, issueType: "epic", priority: 0, board: { key, schemaVersion: 1 } });
}

function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

describe("adversarial projection and decoding", () => {
  it("projects more than 50 rows across two boards and Unfiled", () => {
    const rows: FactoryIssueDto[] = [board("fx-a", "board-a"), board("fx-b", "board-b")];
    for (let index = 0; index < 28; index += 1) {
      rows.push(issue({ id: `fx-a.${index}`, parentId: "fx-a", priority: index % 5 }));
      rows.push(issue({ id: `fx-b.${index}`, parentId: "fx-b", priority: index % 4 }));
    }
    for (let index = 0; index < 4; index += 1) rows.push(issue({ id: `fx-u${index}` }));

    const projection = projectBoards(rows);
    expect(projection.diagnostics).toEqual([]);
    expect(projection.unfiled).toHaveLength(4);
    expect(projection.boards.map((entry) => entry.key)).toEqual(["board-a", "board-b"]);
    const counts = projection.boards.map((entry) => entry.issues.length);
    expect(counts).toEqual([28, 28]);
    expect(counts.reduce((sum, count) => sum + count, 0) + projection.unfiled.length).toBe(60);

    // Deterministic order: priority first, then id within a status column.
    const ordered = projection.boards[0]!.columns.find((column) => column.status === "open")!;
    const priorities = ordered.issues.map((entry) => entry.priority);
    expect(priorities).toEqual([...priorities].sort((left, right) => left - right));
    const replay = projectBoards([...rows].reverse());
    expect(replay.boards[0]!.issues.map((entry) => entry.id)).toEqual(
      projection.boards[0]!.issues.map((entry) => entry.id),
    );
  });

  it("never throws on random parent graphs and accounts for every row", () => {
    const random = lcg(42);
    for (let round = 0; round < 100; round += 1) {
      const rows: FactoryIssueDto[] = [board("fx-a", "board-a"), board("fx-b", "board-b")];
      const ids = Array.from({ length: 20 }, (_, index) => `fx-${round}-${index}`);
      for (const id of ids) {
        const parent = ids[Math.floor(random() * ids.length)]!;
        rows.push(issue({ id, parentId: random() < 0.8 ? parent : "fx-missing" }));
      }
      const projection = projectBoards(rows);
      const placed = new Set<string>([
        ...projection.boards.flatMap((entry) => entry.issues.map((row) => row.id)),
        ...projection.unfiled.map((row) => row.id),
        ...projection.quarantined.map((row) => row.id),
      ]);
      for (const id of ids) expect(placed.has(id), `missing ${id} in round ${round}`).toBe(true);
      for (const entry of projection.quarantined) {
        expect(projection.diagnostics.some((diagnostic) => diagnostic.issueId === entry.id)).toBe(true);
      }
    }
  });

  it("never throws on garbage payloads", () => {
    const random = lcg(7);
    const samples: unknown[] = [null, 1, "x", [], {}, { error: "x" }, [null], [{}], [[1, 2]]];
    for (let round = 0; round < 100; round += 1) {
      samples.push({ id: `fx-${round}`, priority: Math.floor(random() * 10), issue_type: random() < 0.5 ? "task" : 5 });
    }
    for (const sample of samples) {
      const decoded = decodeListPayload(sample);
      expect(Array.isArray(decoded.issues)).toBe(true);
      expect(Array.isArray(decoded.diagnostics)).toBe(true);
    }
  });
});

function fixtureWorkspace(): { root: string; ticketsDir: string } {
  const root = mkdtempSync(join(tmpdir(), "factory-adversarial-"));
  const ticketsDir = join(root, ".beads");
  mkdirSync(ticketsDir);
  return { root, ticketsDir };
}

function reader(
  list: () => unknown,
  ticketsDir: string,
): FactoryStoreReader {
  return {
    async read<T>(_workspaceId: string, request: FactoryReadRequest): Promise<FactoryReadResult<T>> {
      if (request.command === "where") {
        return { ok: true, value: { path: ticketsDir, prefix: "fx", schema_version: 1 } as T, durationMs: 1 };
      }
      if (request.command === "context") {
        return {
          ok: true,
          value: {
            bd_version: "1.3.4",
            beads_dir: ticketsDir,
            dolt_mode: "server",
            is_redirected: false,
            is_worktree: false,
            project_id: "abcdef01-1111-4111-8111-111111111111",
            schema_version: 1,
          } as T,
          durationMs: 1,
        };
      }
      if (request.command === "show") {
        return {
          ok: false,
          error: new FactoryReadError("invalid_output", "bd did not return valid JSON"),
          durationMs: 1,
        };
      }
      try {
        return { ok: true, value: list() as T, durationMs: 1 };
      } catch (error) {
        if (error instanceof FactoryReadError) return { ok: false, error, durationMs: 1 };
        return { ok: false, error: new FactoryReadError("command_failed", "stub"), durationMs: 1 };
      }
    },
  };
}

type Handlers = Map<string, (request: FactoryViewerRequest) => Promise<void> | void>;

function invoke(
  handlers: Handlers,
  method: string,
  params: Record<string, unknown>,
): Promise<{ ok: boolean; payload?: unknown; error?: { code: string; message: string } }> {
  const handler = handlers.get(method)!;
  return new Promise((resolve) => {
    void handler({
      params,
      client: { connect: { scopes: ["operator.read"] } },
      respond: (ok, payload, error) => resolve({ ok, payload, error }),
    });
  });
}

describe("adversarial gateway behaviour", () => {
  it("surfaces row-budget overflow as a visible error, not an empty board", async () => {
    const { root, ticketsDir } = fixtureWorkspace();
    const registry = WorkspaceRegistry.create({ executable: "bd", workspaces: { ws: root } });
    const store = reader(() => {
      throw new FactoryReadError("row_limit", "too many rows");
    }, ticketsDir);
    const snapshots = new FactorySnapshotService({ registry, reader: store });
    const handlers: Handlers = new Map();
    const host: FactoryViewerGatewayHost = {
      registerGatewayMethod(method, handler) {
        handlers.set(method, handler);
      },
    };
    registerFactoryViewerGateway({ api: host, registry, snapshots, repository: repositoryFor(store) });

    const response = await invoke(handlers, "factory.viewer.snapshot.read", { workspaceId: "ws" });
    expect(response.ok).toBe(true);
    expect(response.payload).toMatchObject({
      health: "error",
      boards: [],
      lastError: { code: "row_limit" },
    });
    await snapshots.stop();
  });

  it("reports malformed CLI output as an unavailable read without paths", async () => {
    const { root, ticketsDir } = fixtureWorkspace();
    const registry = WorkspaceRegistry.create({ executable: "bd", workspaces: { ws: root } });
    const store = reader(() => [], ticketsDir);
    const snapshots = new FactorySnapshotService({ registry, reader: store });
    const handlers: Handlers = new Map();
    registerFactoryViewerGateway({
      api: {
        registerGatewayMethod(method, handler) {
          handlers.set(method, handler);
        },
      },
      registry,
      snapshots,
      repository: repositoryFor(store),
    });

    const response = await invoke(handlers, "factory.viewer.issues.read", {
      workspaceId: "ws",
      issueId: "fx-1",
    });

    expect(response.ok).toBe(false);
    expect(response.error?.code).toBe("UNAVAILABLE");
    expect(response.error?.message).not.toContain(ticketsDir);
    await snapshots.stop();
  });
});
