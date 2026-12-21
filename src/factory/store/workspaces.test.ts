import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import { FactoryReadError, type FactoryReadRequest, type FactoryReadResult } from "./runner.ts";
import {
  WorkspaceError,
  WorkspaceRegistry,
  sameStore,
  type FactoryStoreReader,
} from "./workspaces.ts";

let scratch: string;

interface StoreFixture {
  readonly root: string;
  readonly ticketsDir: string;
}

function storeRoot(name: string): StoreFixture {
  const root = join(scratch, name);
  const ticketsDir = join(root, ".beads");
  mkdirSync(ticketsDir, { recursive: true });
  return { root, ticketsDir };
}

function checkoutRoot(name: string): StoreFixture {
  const fixture = storeRoot(name);
  mkdirSync(join(fixture.root, ".git"));
  return fixture;
}

function contextPayload(ticketsDir: string, overrides: Record<string, unknown> = {}) {
  return {
    bd_version: "1.3.4",
    beads_dir: ticketsDir,
    dolt_mode: "server",
    is_redirected: false,
    is_worktree: false,
    project_id: "11111111-1111-4111-8111-111111111111",
    schema_version: 1,
    ...overrides,
  };
}

/** A server-mode `bd where`: the store data belongs to the Dolt server. */
function wherePayload(ticketsDir: string, overrides: Record<string, unknown> = {}) {
  return {
    path: ticketsDir,
    prefix: "fx",
    schema_version: 1,
    ...overrides,
  };
}

function stubReader(
  resolve: (workspaceId: string, request: FactoryReadRequest) => unknown,
): FactoryStoreReader {
  return {
    read<T>(workspaceId: string, request: FactoryReadRequest): Promise<FactoryReadResult<T>> {
      try {
        return Promise.resolve({ ok: true, value: resolve(workspaceId, request) as T, durationMs: 1 });
      } catch (error) {
        return Promise.resolve({
          ok: false,
          error:
            error instanceof FactoryReadError
              ? error
              : new FactoryReadError("command_failed", "stub failure"),
          durationMs: 1,
        });
      }
    },
  };
}

function readerFor(entries: Record<string, { where: unknown; context: unknown }>): FactoryStoreReader {
  return stubReader((workspaceId, request) => {
    const entry = entries[workspaceId];
    if (!entry) throw new FactoryReadError("unknown_workspace", "missing stub workspace");
    return request.command === "where" ? entry.where : entry.context;
  });
}

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "factory-workspaces-"));
});

describe("workspace registry configuration", () => {
  it("rejects a non-plain executable", () => {
    expect(() => WorkspaceRegistry.create({ executable: "", workspaces: {} })).toThrowError(
      expect.objectContaining({ code: "invalid_config" }),
    );
    expect(() =>
      WorkspaceRegistry.create({ executable: "bd; rm -rf /", workspaces: {} }),
    ).toThrowError(expect.objectContaining({ code: "invalid_config" }));
  });

  it("rejects invalid IDs, relative roots and file roots", () => {
    const { root } = storeRoot("ok");
    expect(() =>
      WorkspaceRegistry.create({ executable: "bd", workspaces: { "Bad ID": root } }),
    ).toThrowError(expect.objectContaining({ code: "invalid_config" }));
    expect(() =>
      WorkspaceRegistry.create({ executable: "bd", workspaces: { ws: "relative/path" } }),
    ).toThrowError(expect.objectContaining({ code: "invalid_config" }));

    const file = join(scratch, "file.txt");
    writeFileSync(file, "not a directory");
    expect(() =>
      WorkspaceRegistry.create({ executable: "bd", workspaces: { ws: file } }),
    ).toThrowError(expect.objectContaining({ code: "not_a_directory" }));
  });

  it("retains an unavailable root and recovers when its store returns", async () => {
    const root = join(scratch, "temporarily-missing");
    const registry = WorkspaceRegistry.create({ executable: "bd", workspaces: { ws: root } });
    expect(registry.resolve("ws").root).toBe(root);

    await expect(registry.verify("ws", stubReader(() => {
      throw new Error("reader must not run before the store exists");
    }))).rejects.toMatchObject({ code: "invalid_store_payload" });

    const ticketsDir = join(root, ".beads");
    mkdirSync(ticketsDir, { recursive: true });
    await expect(registry.verify("ws", readerFor({
      ws: { where: wherePayload(ticketsDir), context: contextPayload(ticketsDir) },
    }))).resolves.toMatchObject({ workspaceId: "ws" });
  });

  it("canonicalizes symlinked roots and rejects duplicates", () => {
    const { root } = storeRoot("real");
    const alias = join(scratch, "alias");
    symlinkSync(root, alias);

    const registry = WorkspaceRegistry.create({
      executable: "/usr/local/bin/bd",
      workspaces: { ws: alias },
    });
    expect(registry.resolve("ws").root).toBe(join(scratch, "real"));

    expect(() =>
      WorkspaceRegistry.create({
        executable: "bd",
        workspaces: { one: root, two: alias },
      }),
    ).toThrowError(expect.objectContaining({ code: "duplicate_root" }));
  });

  it("rejects nested workspace roots", () => {
    const outer = storeRoot("outer");
    const inner = join(outer.root, "inner");
    mkdirSync(join(inner, ".beads"), { recursive: true });

    expect(() =>
      WorkspaceRegistry.create({
        executable: "bd",
        workspaces: { outer: outer.root, inner },
      }),
    ).toThrowError(expect.objectContaining({
      code: "overlapping_root",
      message: expect.stringContaining("overlapping roots"),
    }));
  });

  it("resolves only configured IDs", () => {
    const { root } = storeRoot("only");
    const registry = WorkspaceRegistry.create({ executable: "bd", workspaces: { ws: root } });

    expect(registry.ids()).toEqual(["ws"]);
    expect(() => registry.resolve("other")).toThrowError(
      expect.objectContaining({ code: "unknown_workspace" }),
    );
  });
});

describe("effective-store validation", () => {
  it("verifies a server store and exposes a stable identity", async () => {
    const { root, ticketsDir } = storeRoot("good");
    const registry = WorkspaceRegistry.create({ executable: "bd", workspaces: { ws: root } });
    const verified = await registry.verify(
      "ws",
      readerFor({ ws: { where: wherePayload(ticketsDir), context: contextPayload(ticketsDir) } }),
    );

    expect(verified.workspaceId).toBe("ws");
    expect(verified.root).toBe(join(scratch, "good"));
    expect(verified.shape).toBe("store-root");
    expect(verified.identity).toMatchObject({
      projectId: "11111111-1111-4111-8111-111111111111",
      schemaVersion: 1,
      doltMode: "server",
      ticketsDir,
      databaseName: "fx",
    });
  });

  it("names a server database from dolt_database when bd where has no prefix", async () => {
    const { root, ticketsDir } = storeRoot("server-named");
    const registry = WorkspaceRegistry.create({ executable: "bd", workspaces: { ws: root } });
    const verified = await registry.verify(
      "ws",
      readerFor({
        ws: {
          where: wherePayload(ticketsDir, { prefix: undefined }),
          context: contextPayload(ticketsDir, { dolt_database: "ops" }),
        },
      }),
    );

    expect(verified.identity.databaseName).toBe("ops");
  });

  it("rejects a store that reports an embedded database path", async () => {
    const { root, ticketsDir } = storeRoot("mode-mismatch");
    const registry = WorkspaceRegistry.create({ executable: "bd", workspaces: { ws: root } });
    const reader = readerFor({
      ws: {
        where: wherePayload(ticketsDir, { database_path: join(ticketsDir, "embeddeddolt") }),
        context: contextPayload(ticketsDir),
      },
    });

    await expect(registry.verify("ws", reader)).rejects.toMatchObject({
      code: "invalid_store_payload",
      message: expect.stringContaining("embedded database_path"),
    });
  });

  it("verifies a checkout-owned store with checkout shape", async () => {
    const { root, ticketsDir } = checkoutRoot("checkout");
    const registry = WorkspaceRegistry.create({ executable: "bd", workspaces: { ws: root } });
    const verified = await registry.verify(
      "ws",
      readerFor({ ws: { where: wherePayload(ticketsDir), context: contextPayload(ticketsDir) } }),
    );

    expect(verified).toMatchObject({ root, shape: "checkout" });
    expect(registry.resolve("ws")).toMatchObject({ root, shape: "checkout" });
  });

  it("fails a root without a direct .beads directory without invoking bd", async () => {
    const root = join(scratch, "empty");
    mkdirSync(root);
    const registry = WorkspaceRegistry.create({ executable: "bd", workspaces: { ws: root } });
    const reader = stubReader(() => {
      throw new Error("reader must not run");
    });

    await expect(registry.verify("ws", reader)).rejects.toMatchObject({
      code: "invalid_store_payload",
      shape: "store-root",
      message: expect.stringContaining("<root>/.beads"),
    });
  });

  it("treats a different path for the same project as the same store", async () => {
    const { root, ticketsDir } = storeRoot("alias");
    const registry = WorkspaceRegistry.create({ executable: "bd", workspaces: { ws: root } });
    const host = await registry.verify(
      "ws",
      readerFor({ ws: { where: wherePayload(ticketsDir), context: contextPayload(ticketsDir) } }),
    );

    const bind = {
      ...host.identity,
      ticketsDir: "/factory/.beads",
    };
    expect(sameStore(host.identity, bind)).toBe(true);
    expect(sameStore(host.identity, { ...bind, projectId: "different" })).toBe(false);
  });

  it.each([
    { label: "redirected", over: { is_redirected: true }, code: "store_redirected" },
    { label: "worktree", over: { is_worktree: true }, code: "store_worktree" },
    { label: "embedded", over: { dolt_mode: "embedded" }, code: "store_not_embedded" },
    { label: "proxied", over: { dolt_mode: "proxied" }, code: "store_not_embedded" },
    {
      label: "proxied-server",
      over: { dolt_mode: "proxied-server" },
      code: "store_not_embedded",
    },
    { label: "unknown mode", over: { dolt_mode: "shared" }, code: "store_not_embedded" },
    { label: "schema", over: { schema_version: 2 }, code: "unsupported_identity" },
    { label: "old version", over: { bd_version: "1.3.3" }, code: "version_mismatch" },
    { label: "malformed version", over: { bd_version: "future" }, code: "version_mismatch" },
    { label: "project", over: { project_id: "" }, code: "invalid_store_payload" },
    { label: "identity", over: { project_id: "!!" }, code: "unsupported_identity" },
  ])("fails closed for $label", async ({ over, code }) => {
    const { root, ticketsDir } = storeRoot("bad");
    const registry = WorkspaceRegistry.create({ executable: "bd", workspaces: { ws: root } });
    const reader = readerFor({
      ws: { where: wherePayload(ticketsDir), context: contextPayload(ticketsDir, over) },
    });

    await expect(registry.verify("ws", reader)).rejects.toMatchObject({ code });
  });

  it.each(["1.3.4", "1.4.0", "2.1.0"])("accepts compatible bd context version %s", async (bdVersion) => {
    const { root, ticketsDir } = storeRoot(`compatible-${bdVersion}`);
    const registry = WorkspaceRegistry.create({ executable: "bd", workspaces: { ws: root } });

    await expect(registry.verify("ws", readerFor({
      ws: { where: wherePayload(ticketsDir), context: contextPayload(ticketsDir, { bd_version: bdVersion }) },
    }))).resolves.toMatchObject({ workspaceId: "ws" });
  });

  it("names the store-root shape for redirected stores", async () => {
    const { root, ticketsDir } = storeRoot("shaped-failure");
    const registry = WorkspaceRegistry.create({ executable: "bd", workspaces: { ws: root } });

    await expect(
      registry.verify(
        "ws",
        readerFor({
          ws: {
            where: wherePayload(ticketsDir),
            context: contextPayload(ticketsDir, { is_redirected: true }),
          },
        }),
      ),
    ).rejects.toMatchObject({ code: "store_redirected", shape: "store-root" });
  });

  it("names the checkout shape while rejecting a worktree root", async () => {
    const { root, ticketsDir } = checkoutRoot("worktree-checkout");
    const registry = WorkspaceRegistry.create({ executable: "bd", workspaces: { ws: root } });

    await expect(
      registry.verify(
        "ws",
        readerFor({
          ws: {
            where: wherePayload(ticketsDir),
            context: contextPayload(ticketsDir, { is_worktree: true }),
          },
        }),
      ),
    ).rejects.toMatchObject({ code: "store_worktree", shape: "checkout" });
  });

  it("reports a missing bd executable instead of blaming the store", async () => {
    const { root } = storeRoot("no-bd");
    const registry = WorkspaceRegistry.create({
      executable: "/nonexistent/bd",
      workspaces: { ws: root },
    });
    const reader = stubReader(() => {
      throw new FactoryReadError("missing_executable", "bd not found");
    });

    await expect(registry.verify("ws", reader)).rejects.toMatchObject({
      code: "missing_executable",
      message: expect.stringContaining("executable"),
    });
  });

  it.each([
    { failedCommand: "where", code: "timeout" },
    { failedCommand: "context", code: "timeout" },
    { failedCommand: "where", code: "store_locked" },
  ] as const)(
    "preserves a $code failure from bd $failedCommand",
    async ({ failedCommand, code }) => {
      const { root, ticketsDir } = storeRoot(`transient-${failedCommand}`);
      const registry = WorkspaceRegistry.create({ executable: "bd", workspaces: { ws: root } });
      const reader: FactoryStoreReader = {
        async read<T>(workspaceId: string, request: FactoryReadRequest): Promise<FactoryReadResult<T>> {
          if (request.command === failedCommand) {
            return {
              ok: false,
              error: new FactoryReadError(code, `bd ${failedCommand} failed transiently`),
              durationMs: 1,
            };
          }
          return {
            ok: true,
            value: (request.command === "where"
              ? wherePayload(ticketsDir)
              : contextPayload(ticketsDir)) as T,
            durationMs: 1,
          };
        },
      };

      await expect(registry.verify("ws", reader)).rejects.toMatchObject({
        code,
        shape: "store-root",
        message: expect.stringContaining(failedCommand),
      });
    },
  );

  it("rejects a beads_dir outside the configured root", async () => {
    const { root } = storeRoot("inside");
    const outside = storeRoot("outside");
    const registry = WorkspaceRegistry.create({ executable: "bd", workspaces: { ws: root } });
    const reader = readerFor({
      ws: {
        where: wherePayload(outside.ticketsDir),
        context: contextPayload(outside.ticketsDir),
      },
    });

    await expect(registry.verify("ws", reader)).rejects.toMatchObject({ code: "beads_dir_outside_root" });
  });

  it("rejects where/context disagreement", async () => {
    const { root, ticketsDir } = storeRoot("mismatch");
    const other = storeRoot("mismatch-other");
    const registry = WorkspaceRegistry.create({ executable: "bd", workspaces: { ws: root } });
    const reader = readerFor({
      ws: { where: wherePayload(other.ticketsDir), context: contextPayload(ticketsDir) },
    });

    await expect(registry.verify("ws", reader)).rejects.toMatchObject({ code: "beads_dir_outside_root" });
  });

  it("reports failures per workspace and rejects duplicated authority", async () => {
    const first = storeRoot("first");
    const second = storeRoot("second");
    const registry = WorkspaceRegistry.create({
      executable: "bd",
      workspaces: { alpha: first.root, beta: second.root },
    });

    const duplicate = readerFor({
      alpha: { where: wherePayload(first.ticketsDir), context: contextPayload(first.ticketsDir) },
      beta: { where: wherePayload(second.ticketsDir), context: contextPayload(second.ticketsDir) },
    });
    const result = await registry.verifyAll(duplicate);
    expect(result.verified.map((entry) => entry.workspaceId)).toEqual(["alpha"]);
    expect(result.failures).toEqual([
      expect.objectContaining({ workspaceId: "beta", code: "duplicate_project" }),
    ]);

    const healthy = readerFor({
      alpha: {
        where: wherePayload(first.ticketsDir),
        context: contextPayload(first.ticketsDir, { project_id: "aaaaaaaa-1111-4111-8111-111111111111" }),
      },
      beta: {
        where: wherePayload(second.ticketsDir),
        context: contextPayload(second.ticketsDir, { project_id: "bbbbbbbb-1111-4111-8111-111111111111" }),
      },
    });
    const both = await registry.verifyAll(healthy);
    expect(both.verified.map((entry) => entry.workspaceId)).toEqual(["alpha", "beta"]);
    expect(both.failures).toEqual([]);
  });

  it("preserves a failed reader code without inventing a store", async () => {
    const { root } = storeRoot("broken");
    const registry = WorkspaceRegistry.create({ executable: "bd", workspaces: { ws: root } });
    const reader = stubReader(() => {
      throw new FactoryReadError("command_failed", "bd returned no payload");
    });

    await expect(registry.verify("ws", reader)).rejects.toMatchObject({
      code: "command_failed",
    });
  });

  it("never accepts a caller-supplied root", () => {
    const { root } = storeRoot("authority");
    const registry = WorkspaceRegistry.create({ executable: "bd", workspaces: { ws: root } });
    expect(() => registry.resolve(root)).toThrowError(WorkspaceError);
  });
});

describe("default store root", () => {
  it("expands a workspace configured by its bare id", () => {
    const base = mkdtempSync(join(tmpdir(), "factory-default-root-"));
    const store = join(base, "proj");
    mkdirSync(store, { recursive: true });
    const registry = WorkspaceRegistry.create({
      executable: "bd",
      workspaces: { proj: "proj" },
      defaultRoot: base,
    });
    expect(registry.size).toBe(1);
    expect(registry.resolve("proj").root).toBe(realpathSync(store));
    expect(registry.roots().get("proj")).toBe(realpathSync(store));
  });

  it("keeps checkout shape for a bare id expanded under the default root", () => {
    const base = mkdtempSync(join(tmpdir(), "beads-default-checkout-"));
    const store = join(base, "proj");
    mkdirSync(join(store, ".git"), { recursive: true });
    mkdirSync(join(store, ".beads"));
    const registry = WorkspaceRegistry.create({
      executable: "bd",
      workspaces: { proj: "proj" },
      defaultRoot: base,
    });

    expect(registry.resolve("proj")).toMatchObject({
      root: realpathSync(store),
      shape: "checkout",
    });
  });

  it("leaves an absolute root exactly as written", () => {
    const base = mkdtempSync(join(tmpdir(), "factory-absolute-root-"));
    const store = join(base, "explicit");
    mkdirSync(store);
    const registry = WorkspaceRegistry.create({
      executable: "bd",
      workspaces: { proj: store },
      defaultRoot: join(base, "ignored"),
    });
    expect(registry.resolve("proj").root).toBe(realpathSync(store));
  });

  it("rejects a bare id without a default root, and a relative default root", () => {
    expect(() =>
      WorkspaceRegistry.create({ executable: "bd", workspaces: { proj: "proj" } }),
    ).toThrow(/store.defaultRoot is not configured/);
    expect(() =>
      WorkspaceRegistry.create({
        executable: "bd",
        workspaces: { proj: "proj" },
        defaultRoot: "relative/dir",
      }),
    ).toThrow(/absolute path/);
  });

  it.each(["../outside", "child/path", ".", "..", "other"])(
    "rejects path-like or unrelated bare mapping %j",
    (root) => {
      const base = mkdtempSync(join(tmpdir(), "factory-default-root-"));
      expect(() =>
        WorkspaceRegistry.create({
          executable: "bd",
          workspaces: { proj: root },
          defaultRoot: base,
        }),
      ).toThrowError(expect.objectContaining({ code: "invalid_config" }));
    },
  );
});
