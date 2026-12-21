import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  FactoryStoreBootstrap,
  FactoryStoreBootstrapError,
  resolveDefaultStoreRoot,
  type FactoryBootstrapCommandRunner,
} from "./bootstrap.ts";

const BD_VERSION = "bd version 1.3.4 (7ef2fd05e)";
const DOLT_VERSION = "dolt version 2.8.2";

function fixture(overrides: Partial<{
  configured: readonly string[];
  initFails: boolean;
  verifyFails: boolean;
  mutateFails: boolean;
  bdVersion: string;
}> = {}) {
  const stateRoot = mkdtempSync(join(tmpdir(), "factory-bootstrap-"));
  const commands: { executable: string; args: readonly string[]; cwd: string }[] = [];
  const verifyConfigured = vi.fn(async () => undefined);
  const verifyTarget = vi.fn(async () => {
    if (overrides.verifyFails) throw new FactoryStoreBootstrapError("store_invalid", "invalid fixture");
  });
  const mutateConfig = vi.fn(async () => {
    if (overrides.mutateFails) throw new FactoryStoreBootstrapError("configuration_unavailable", "write failed");
  });
  const runner: FactoryBootstrapCommandRunner = {
    run: vi.fn(async (executable, args, options) => {
      commands.push({ executable, args, cwd: options.cwd });
      if (executable === "bd" && args[0] === "--version") {
        return { stdout: `${overrides.bdVersion ?? BD_VERSION}\n`, stderr: "", exitCode: 0 };
      }
      if (executable === "dolt") {
        return { stdout: `${DOLT_VERSION}\n`, stderr: "", exitCode: 0 };
      }
      if (args[0] === "init") {
        if (overrides.initFails) return { stdout: "", stderr: "init failed", exitCode: 1 };
        mkdirSync(join(options.cwd, ".beads"));
        writeFileSync(join(options.cwd, ".beads", "fixture"), "ok");
        return { stdout: "initialized", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "unexpected command", exitCode: 1 };
    }),
  };
  const service = new FactoryStoreBootstrap({
    stateRoot,
    executable: "bd",
    doltExecutable: "dolt",
    configuredWorkspaceIds: () => overrides.configured ?? [],
    verifyConfigured,
    mutateConfig,
    runner,
    verifyTarget,
  });
  return { stateRoot, service, commands, verifyConfigured, verifyTarget, mutateConfig };
}

describe("FactoryStoreBootstrap", () => {
  it("initializes at the deterministic absolute root and verifies before configuration", async () => {
    const f = fixture();
    const result = await f.service.bootstrap();
    const root = resolveDefaultStoreRoot(f.stateRoot);

    expect(result).toEqual({
      ok: true,
      state: "created",
      workspaceId: "default",
      boardReadable: true,
    });
    expect(f.commands).toEqual(expect.arrayContaining([
      expect.objectContaining({ executable: "bd", args: ["--version"] }),
      expect.objectContaining({ executable: "dolt", args: ["version"] }),
      {
        executable: "bd",
        cwd: root,
        args: [
          "init", "--prefix", "default", "--server", "--non-interactive",
          "--skip-agents", "--skip-hooks",
        ],
      },
    ]));
    expect(f.commands.find((entry) => entry.args[0] === "init")?.args).not.toContain("--global");
    expect(f.commands.find((entry) => entry.args[0] === "init")?.args).not.toContain("--database");
    expect(f.commands.find((entry) => entry.args[0] === "init")?.args).not.toContain("--db");
    expect(f.verifyTarget).toHaveBeenCalledTimes(1);
    expect(f.verifyTarget.mock.invocationCallOrder[0]).toBeLessThan(
      f.mutateConfig.mock.invocationCallOrder[0]!,
    );
  });

  it("adopts an existing valid destination without reinitializing it", async () => {
    const f = fixture();
    const root = resolveDefaultStoreRoot(f.stateRoot);
    mkdirSync(join(root, ".beads"), { recursive: true });

    await expect(f.service.bootstrap()).resolves.toMatchObject({ ok: true, state: "adopted" });
    expect(f.commands.some((entry) => entry.args[0] === "init")).toBe(false);
    expect(f.mutateConfig).toHaveBeenCalledWith({ workspaceId: "default", root });
  });

  it("reads existing configured stores and never initializes another store", async () => {
    const f = fixture({ configured: ["alpha", "beta"] });

    await expect(f.service.bootstrap()).resolves.toMatchObject({
      ok: true,
      state: "configured",
      workspaceId: "alpha",
    });
    expect(f.verifyConfigured).toHaveBeenCalledTimes(2);
    expect(f.commands).toEqual([]);
    expect(f.mutateConfig).not.toHaveBeenCalled();
  });

  it("keeps a verified store for retry when config persistence fails", async () => {
    const f = fixture({ mutateFails: true });
    const root = resolveDefaultStoreRoot(f.stateRoot);

    await expect(f.service.bootstrap()).resolves.toMatchObject({
      ok: false,
      error: { code: "configuration_unavailable" },
    });
    expect(existsSync(join(root, ".beads"))).toBe(true);

    f.mutateConfig.mockImplementation(async () => undefined);
    await expect(f.service.bootstrap()).resolves.toMatchObject({ ok: true, state: "adopted" });
    expect(f.commands.filter((entry) => entry.args[0] === "init")).toHaveLength(1);
  });

  it("removes incomplete initialization artifacts without deleting a pre-existing root", async () => {
    const f = fixture({ initFails: true });
    const root = resolveDefaultStoreRoot(f.stateRoot);

    await expect(f.service.bootstrap()).resolves.toMatchObject({
      ok: false,
      error: { code: "bootstrap_failed" },
    });
    expect(existsSync(root)).toBe(false);
  });

  it("refuses a non-empty unrelated destination", async () => {
    const f = fixture();
    const root = resolveDefaultStoreRoot(f.stateRoot);
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "operator-data"), "keep");

    await expect(f.service.bootstrap()).resolves.toMatchObject({
      ok: false,
      error: { code: "invalid_destination" },
    });
    expect(existsSync(join(root, "operator-data"))).toBe(true);
    expect(f.commands.some((entry) => entry.args[0] === "init")).toBe(false);
  });

  it("reports missing bd and Dolt before creating the destination", async () => {
    for (const executable of ["bd", "dolt"] as const) {
      const f = fixture();
      const runner = f.service as unknown as { runner: FactoryBootstrapCommandRunner };
      runner.runner = {
        run: async (name, args, options) => {
          if (name === executable) return { stdout: "", stderr: "", exitCode: null, spawnError: "ENOENT" };
          if (name === "bd") return { stdout: BD_VERSION, stderr: "", exitCode: 0 };
          if (name === "dolt") return { stdout: DOLT_VERSION, stderr: "", exitCode: 0 };
          return { stdout: "", stderr: "", exitCode: 1, spawnError: "unexpected" };
        },
      };

      const result = await f.service.bootstrap();
      expect(result).toMatchObject({
        ok: false,
        error: { code: executable === "bd" ? "bd_missing" : "dolt_missing" },
      });
      expect(existsSync(resolveDefaultStoreRoot(f.stateRoot))).toBe(false);
    }
  });

  it.each(["1.4.0 (Homebrew)", "2.1.0 (Buildkit)"])(
    "accepts a compatible bd version %s",
    async (version) => {
      await expect(fixture({ bdVersion: `bd version ${version}` }).service.bootstrap())
        .resolves.toMatchObject({ ok: true });
    },
  );

  it("reports older bd versions with detected and minimum versions", async () => {
    const result = await fixture({ bdVersion: "bd version 1.3.3 (Homebrew)" }).service.bootstrap();

    expect(result).toMatchObject({
      ok: false,
      error: {
        code: "bd_version_unsupported",
        helpUrl: "https://github.com/steveyegge/beads/releases/tag/v1.3.4",
      },
    });
    if (!result.ok) {
      expect(result.error.message).toContain("Detected 1.3.3");
      expect(result.error.message).toContain("1.3.4 or newer");
      expect(result.error.message).toContain("npm install -g @beads/bd@1.3.4");
    }
  });

  it("deduplicates concurrent first-use actions", async () => {
    const f = fixture();
    const first = f.service.bootstrap();
    const second = f.service.bootstrap();

    expect(first).toBe(second);
    await first;
    expect(f.commands.filter((entry) => entry.args[0] === "init")).toHaveLength(1);
  });
});
