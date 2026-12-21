import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { BD_INSTALL_URL, DOLT_INSTALL_URL } from "../../shared/startup-preflight.ts";
import type { FactoryReadResult } from "./runner.ts";
import { FactoryReadError, FACTORY_MINIMUM_BD_VERSION } from "./runner.ts";
import type { FactoryStoreReader, WorkspaceRegistry } from "./workspaces.ts";
import { WorkspaceRegistry as Registry } from "./workspaces.ts";
import { DOLT_PINNED_VERSION, type DoltRunnerResult } from "./dolt-server.ts";
import { FactoryStartupPreflight } from "./startup-preflight.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(): { root: string; registry: WorkspaceRegistry; reader: FactoryStoreReader } {
  const root = mkdtempSync(join(tmpdir(), "factory-preflight-"));
  roots.push(root);
  const beads = join(root, ".beads");
  mkdirSync(beads);
  const registry = Registry.create({ executable: "bd", workspaces: { board: root } });
  const reader: FactoryStoreReader = {
    read: vi.fn(async (_workspaceId, request): Promise<FactoryReadResult<unknown>> => {
      if (request.command === "version") {
        return { ok: true, value: `bd version ${FACTORY_MINIMUM_BD_VERSION} (0123456)`, durationMs: 1 };
      }
      if (request.command === "where") {
        return { ok: true, value: { path: beads, database_path: join(beads, "dolt") }, durationMs: 1 };
      }
      if (request.command === "context") {
        return {
          ok: true,
          value: {
            bd_version: FACTORY_MINIMUM_BD_VERSION,
            beads_dir: beads,
            is_redirected: false,
            is_worktree: false,
            dolt_mode: "server",
            schema_version: 1,
            project_id: "abcd1234-5678-90ab-cdef-1234567890ab",
          },
          durationMs: 1,
        };
      }
      throw new Error(`Unexpected command ${request.command}`);
    }),
  };
  return { root, registry, reader };
}

function doltResult(stdout = `dolt version ${DOLT_PINNED_VERSION}`): DoltRunnerResult {
  return { exitCode: 0, stdout, stderr: "" };
}

function service(
  input: ReturnType<typeof fixture>,
  overrides: {
    dolt?: () => Promise<DoltRunnerResult>;
    reachable?: () => boolean | Promise<boolean>;
  } = {},
) {
  return new FactoryStartupPreflight({
    registry: input.registry,
    reader: input.reader,
    doltExecutable: "dolt",
    doltRunner: { run: overrides.dolt ?? (async () => doltResult()) },
    checkDoltReachable: overrides.reachable ?? (() => true),
  });
}

describe("FactoryStartupPreflight", () => {
  it("reports a missing bd before checking Dolt", async () => {
    const input = fixture();
    vi.mocked(input.reader.read).mockResolvedValueOnce({
      ok: false,
      error: new FactoryReadError("missing_executable", "bd not found"),
      durationMs: 1,
    });
    const dolt = vi.fn(async () => doltResult());
    const result = await service(input, { dolt }).check("board");
    expect(result).toMatchObject({
      ok: false,
      error: { code: "bd_missing", helpUrl: BD_INSTALL_URL },
    });
    expect(result.ok ? "" : result.error.message).toContain(BD_INSTALL_URL);
    expect(dolt).not.toHaveBeenCalled();
  });

  it("reports a missing Dolt executable with the canonical installation URL", async () => {
    const result = await service(fixture(), {
      dolt: async () => ({ exitCode: null, stdout: "", stderr: "", spawnError: "ENOENT" }),
    }).check("board");
    expect(result).toEqual(expect.objectContaining({
      ok: false,
      error: expect.objectContaining({
        code: "dolt_missing",
        helpUrl: DOLT_INSTALL_URL,
        message: `Dolt is not installed. Please download it from ${DOLT_INSTALL_URL}`,
      }),
    }));
  });

  it("reports incompatible bd and Dolt versions with detected and required versions", async () => {
    const bdInput = fixture();
    vi.mocked(bdInput.reader.read).mockResolvedValueOnce({
      ok: true,
      value: "bd version 1.2.0 (0123456)",
      durationMs: 1,
    });
    const bd = await service(bdInput).check("board");
    expect(bd).toMatchObject({
      ok: false,
      error: {
        code: "bd_version_unsupported",
        detectedVersion: "1.2.0",
        requiredVersion: FACTORY_MINIMUM_BD_VERSION,
      },
    });

    const dolt = await service(fixture(), { dolt: async () => doltResult("dolt version 2.5.9") })
      .check("board");
    expect(dolt).toMatchObject({
      ok: false,
      error: {
        code: "dolt_version_unsupported",
        detectedVersion: "2.5.9",
        requiredVersion: DOLT_PINNED_VERSION,
      },
    });
  });

  it.each(["1.4.0 (Homebrew)", "2.1.0 (Buildkit)"])(
    "accepts compatible bd banner %s",
    async (banner) => {
      const input = fixture();
      vi.mocked(input.reader.read).mockResolvedValueOnce({
        ok: true,
        value: `bd version ${banner}`,
        durationMs: 1,
      });

      await expect(service(input).check("board")).resolves.toMatchObject({ ok: true });
    },
  );

  it("reports an older bd banner with minimum-version guidance", async () => {
    const input = fixture();
    vi.mocked(input.reader.read).mockResolvedValueOnce({
      ok: true,
      value: "bd version 1.3.3 (Homebrew)",
      durationMs: 1,
    });

    const result = await service(input).check("board");
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: "bd_version_unsupported",
        detectedVersion: "1.3.3",
        requiredVersion: FACTORY_MINIMUM_BD_VERSION,
      },
    });
    if (!result.ok) {
      expect(result.error.message).toContain("Detected 1.3.3");
      expect(result.error.message).toContain("1.3.4 or newer");
      expect(result.error.message).toContain("npm install -g @beads/bd@1.3.4");
    }
  });

  it("fails closed on a malformed bd version banner", async () => {
    const input = fixture();
    vi.mocked(input.reader.read).mockResolvedValueOnce({
      ok: true,
      value: "bd version 1.4.0",
      durationMs: 1,
    });

    expect(await service(input).check("board")).toMatchObject({
      ok: false,
      error: {
        code: "bd_version_unsupported",
        message: expect.stringContaining("version banner could not be parsed"),
      },
    });
  });

  it("distinguishes an unreachable Dolt server from store failures", async () => {
    const result = await service(fixture(), { reachable: () => false }).check("board");
    expect(result).toMatchObject({
      ok: false,
      error: { code: "dolt_unreachable" },
    });
  });

  it("reports an invalid configured store after prerequisites pass", async () => {
    const input = fixture();
    vi.mocked(input.reader.read).mockImplementation(async (_workspaceId, request) => {
      if (request.command === "version") {
        return { ok: true, value: `bd version ${FACTORY_MINIMUM_BD_VERSION} (0123456)`, durationMs: 1 };
      }
      if (request.command === "where") {
        return {
          ok: true,
          value: { path: join(input.root, ".beads"), database_path: join(input.root, ".beads", "dolt") },
          durationMs: 1,
        };
      }
      if (request.command === "context") {
        return {
          ok: true,
          value: {
            bd_version: FACTORY_MINIMUM_BD_VERSION,
            beads_dir: join(input.root, ".beads"),
            is_redirected: true,
            is_worktree: false,
            dolt_mode: "server",
            schema_version: 1,
            project_id: "abcd1234-5678-90ab-cdef-1234567890ab",
          },
          durationMs: 1,
        };
      }
      throw new Error(`Unexpected command ${request.command}`);
    });

    expect(await service(input).check("board")).toMatchObject({
      ok: false,
      error: { code: "store_invalid" },
    });
  });

  it("caches success, does not cache failure, and refreshes explicitly", async () => {
    const input = fixture();
    const dolt = vi.fn(async () => doltResult());
    let reachable = false;
    const preflight = service(input, { dolt, reachable: () => reachable });

    expect(await preflight.check("board")).toMatchObject({ ok: false });
    reachable = true;
    const recovered = await preflight.check("board");
    expect(recovered).toMatchObject({ ok: true, cached: false });
    expect(await preflight.check("board")).toMatchObject({ ok: true, cached: true });
    expect(await preflight.check("board", true)).toMatchObject({ ok: true, cached: false });
    expect(dolt).toHaveBeenCalledTimes(3);

    // A new service represents a plugin reload or Gateway restart and has no
    // successful result from the previous process-local generation.
    expect(await service(input, { dolt, reachable: () => true }).check("board"))
      .toMatchObject({ ok: true, cached: false });
    expect(dolt).toHaveBeenCalledTimes(4);
  });
});
