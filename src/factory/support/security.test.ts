import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

import {
  registerFactoryViewerGateway,
  registerUnavailableViewerGateway,
  type FactoryViewerGatewayHost,
  type FactoryViewerRequest,
} from "../gateway/register.ts";
import { buildChildEnvironment } from "../store/runner.ts";
import type { WorkspaceRegistry } from "../store/workspaces.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const read = (relative: string): string => readFileSync(join(ROOT, relative), "utf8");

describe("read-only surface invariants", () => {
  it("exposes only read methods with operator.read", () => {
    const methods: { method: string; scope?: string }[] = [];
    const host: FactoryViewerGatewayHost = {
      registerGatewayMethod(method, _handler, options) {
        methods.push({ method, scope: options?.scope });
      },
    };
    registerUnavailableViewerGateway(host, "Factory is not configured");

    expect(methods).toHaveLength(22);
    for (const entry of methods) {
      expect(entry.method).toMatch(/^factory\.(viewer|stores)\.[A-Za-z.]+$/);
      expect(entry.method).not.toMatch(/create|update|delete|write|move|claim|close/);
      expect(entry.scope).toBe("operator.read");
    }
  });

  it("does not leak paths in a configuration failure", () => {
    let message = "";
    const host: FactoryViewerGatewayHost = {
      registerGatewayMethod(_method, handler) {
        void handler({
          params: {},
          client: { connect: { scopes: ["operator.read"] } },
          respond: (_ok, _payload, error) => {
            message = error?.message ?? "";
          },
        });
      },
    };
    registerUnavailableViewerGateway(host, "Factory is not configured: workspace dev must have an absolute root");
    expect(message).not.toContain("/home/");
    expect(message).not.toMatch(/\/srv\/|\/tmp\//);
  });

  it("keeps the child environment free of store overrides and credentials", () => {
    const env = buildChildEnvironment({
      PATH: "/bin",
      HOME: "/tmp/example-home",
      BEADS_DIR: "/srv/other/.beads",
      BEADS_ACTOR: "someone",
      OPENAI_API_KEY: "secret",
      GITHUB_TOKEN: "secret",
    });
    expect(env.BEADS_ACTOR).toBe("openclaw-factory-plugin");
    expect(env.HOME).toBe("/tmp/example-home");
    expect(env.PATH?.startsWith("/bin:")).toBe(true);
    expect(env.PATH).toContain("/usr/local/bin");
    expect(env.PATH).toContain("/tmp/example-home/.local/bin");
    expect(Object.keys(env).sort()).toEqual(["BEADS_ACTOR", "HOME", "PATH"]);
  });

  it("spawns without a shell and never writes to the store", () => {
    const runner = read("src/factory/store/runner.ts");
    expect(runner).toContain("shell: false");
    expect(runner).toContain("BEADS_ACTOR");
    expect(runner).not.toContain("execSync");
    expect(runner).not.toContain("execFileSync");

    const modules = readdirSync(join(ROOT, "src/factory/gateway"))
      .filter((name) => name.endsWith(".ts") && !name.includes(".test"));
    const gateway = modules.map((name) => read(`src/factory/gateway/${name}`)).join("\n");
    expect(gateway).not.toContain("node:child_process");
    expect(gateway).not.toContain("node:fs");
    expect(gateway).not.toContain("registerTool");
    expect(gateway).not.toContain("--global");
    expect(gateway).not.toContain("--database");
  });

  it("serializes rows without internal fields", () => {
    const snapshots = read("src/factory/gateway/snapshot-and-boards.ts");
    const publicRow = snapshots.match(/function publicRow\([^]*?\n}/)?.[0] ?? "";
    expect(publicRow).not.toBe("");
    expect(publicRow).not.toContain("revision");
    expect(publicRow).not.toContain("metadata");
    expect(publicRow).not.toContain("owner");
    expect(publicRow).not.toContain("createdBy");

    const issues = read("src/factory/gateway/issues-and-comments.ts");
    const publicIssue = issues.match(/function publicIssue\([^]*?\n}/)?.[0] ?? "";
    expect(publicIssue).not.toBe("");
    expect(publicIssue).not.toContain("revision");
    expect(publicIssue).not.toContain("issue.metadata");
    expect(publicIssue).not.toMatch(/\bmetadata:/);
  });

  it("never accepts caller-supplied store controls", () => {
    const gateway = read("src/factory/gateway/rpc.ts");
    for (const key of ["root", "path", "executable", "command", "actor", "metadata"]) {
      expect(gateway).toContain(key);
    }
    expect(gateway).toContain("STORE_CONTROL_KEYS");
    expect(gateway).toContain("is not accepted");
  });

  it("never advertises writes for a workspace that cannot be written", async () => {
    const handlers = new Map<string, (request: FactoryViewerRequest) => Promise<void> | void>();
    const api: FactoryViewerGatewayHost = {
      registerGatewayMethod(method, handler) {
        handlers.set(method, handler);
      },
    };
    registerFactoryViewerGateway({
      api,
      registry: {
        size: 1,
        ids: () => ["ws0"],
        resolve: (workspaceId: string) => ({ workspaceId, root: `/srv/${workspaceId}` }),
      } as unknown as WorkspaceRegistry,
      snapshots: {} as never,
      repository: {} as never,
      // Enabled globally, but the workspace list names nothing.
      writes: { enabled: true, allowDelete: true, workspaces: [] },
      writer: { write: async () => ({ ok: true, value: {}, durationMs: 1 }) } as never,
    });

    const payload = await new Promise((resolve) => {
      void handlers.get("factory.viewer.workspaces.list")!({
        params: {},
        client: { connect: { scopes: ["operator.read"] } },
        respond: (ok, data) => resolve(ok ? data : null),
      });
    });
    expect(payload).toMatchObject({ writes: { enabled: false, allowDelete: false, create: false, repairAssignees: false } });
  });

  it("requires current Gateway authority for multiple configured workspaces", async () => {
    const listed = (
      size: number,
      authority?: {
        scopes: readonly string[];
        assertCurrent(): void;
        revalidate(): Promise<void>;
      },
    ): Promise<unknown> => {
      const handlers = new Map<string, (request: FactoryViewerRequest) => Promise<void> | void>();
      const api: FactoryViewerGatewayHost = {
        registerGatewayMethod(method, handler) {
          handlers.set(method, handler);
        },
      };
      const ids = Array.from({ length: size }, (_, index) => `ws${index}`);
      registerFactoryViewerGateway({
        api,
        registry: {
          size,
          ids: () => ids,
          configuredIds: () => ids,
          resolve: (workspaceId: string) => ({
            workspaceId,
            root: `/srv/${workspaceId}`,
            shape: "store-root",
          }),
          verify: async (workspaceId: string) => ({
            workspaceId,
            root: `/srv/${workspaceId}`,
            shape: "store-root",
            identity: { databaseName: "fx" },
            verifiedAt: "2026-01-01T00:00:00.000Z",
          }),
        } as unknown as WorkspaceRegistry,
        snapshots: {} as never,
        repository: {} as never,
        ...(authority ? { readRequestAuthority: () => authority as never } : {}),
      });
      const handler = handlers.get("factory.viewer.workspaces.list")!;
      return new Promise((resolve) => {
        void handler({
          params: {},
          client: { connect: { scopes: ["operator.read"] } },
          respond: (ok, payload) => resolve(ok ? payload : null),
        });
      });
    };

    // The payload advertises the write capability, disabled unless configured.
    expect(await listed(1)).toEqual({
      schemaVersion: 1,
      workspaces: [{
        id: "ws0",
        name: "ws0",
        availability: "available",
        icon: "layers",
        shape: "store-root",
        linkPrefix: "fx",
        columns: { hideEmpty: true, autoCollapseEmpty: false },
      }],
      writes: { enabled: false, allowDelete: false, create: false, repairAssignees: false },
      sessions: {
        openAfterStart: true,
        worktree: { mode: "off" },
      },
      // The scheduler is off unless the operator enables it.
      scheduler: { enabled: false, capacity: 2, pollIntervalMs: 30_000 },
      snapshot: { pollIntervalMs: 30_000 },
      columns: { hidePinnedAndHookedWhenEmpty: true, autoCollapseEmpty: false },
      delivery: {
        requestReview: false,
        reviewDecision: false,
        reviewAgent: false,
        integration: false,
        evidence: false,
      },
      prompts: {},
    });
    expect(await listed(2)).toEqual({
      schemaVersion: 1,
      workspaces: [],
      writes: { enabled: false, allowDelete: false, create: false, repairAssignees: false },
      sessions: {
        openAfterStart: true,
        worktree: { mode: "off" },
      },
      scheduler: { enabled: false, capacity: 2, pollIntervalMs: 30_000 },
      snapshot: { pollIntervalMs: 30_000 },
      columns: { hidePinnedAndHookedWhenEmpty: true, autoCollapseEmpty: false },
      delivery: {
        requestReview: false,
        reviewDecision: false,
        reviewAgent: false,
        integration: false,
        evidence: false,
      },
      prompts: {},
    });

    const admitted = {
      scopes: ["operator.read"],
      assertCurrent: vi.fn(),
      revalidate: vi.fn(async () => undefined),
    };
    const authorized = await listed(2, admitted) as {
      workspaces: { id: string }[];
    };
    expect(authorized.workspaces.map(({ id }) => id)).toEqual(["ws0", "ws1"]);
    expect(admitted.revalidate).toHaveBeenCalledOnce();
    expect(admitted.assertCurrent).toHaveBeenCalledOnce();

    const revoked = await listed(2, {
      scopes: ["operator.read"],
      assertCurrent: () => { throw new Error("revoked"); },
      revalidate: async () => undefined,
    }) as { workspaces: unknown[] };
    expect(revoked.workspaces).toEqual([]);

    const wrongScope = await listed(2, {
      scopes: [],
      assertCurrent: () => undefined,
      revalidate: async () => undefined,
    }) as { workspaces: unknown[] };
    expect(wrongScope.workspaces).toEqual([]);
  });
});
