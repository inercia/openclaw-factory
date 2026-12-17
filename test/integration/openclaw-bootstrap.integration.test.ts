import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  assertEphemeralFixturePaths,
  ephemeralTempRoot,
  OpenClawBootstrapError,
  startOpenClawFactoryBootstrap,
  type OpenClawFactoryFixture,
} from "../../src/factory/test-support/openclaw-bootstrap.test-support.ts";

let fixture: OpenClawFactoryFixture | undefined;

afterEach(async ({ task }) => {
  const failure = task.result?.state === "fail"
    ? task.result.errors?.[0] ?? new Error(`Integration test failed: ${task.name}`)
    : undefined;
  await fixture?.close({ failure });
  fixture = undefined;
});

describe("ephemeral OpenClaw and Factory bootstrap", () => {
  it("loads the tested backend and serves every tested Control UI asset", async () => {
    fixture = await startOpenClawFactoryBootstrap();
    expect(fixture.pluginRoot.startsWith(`${fixture.rootDir}/`)).toBe(true);
    expect(realpathSync(fixture.pluginRoot)).not.toBe(realpathSync(fixture.packageRoot));
    expect(realpathSync(join(fixture.pluginRoot, "dist", "index.js"))).not.toBe(
      realpathSync(join(fixture.packageRoot, "dist", "index.js")),
    );
    const workspaces = await fixture.call("factory.viewer.workspaces.list", {}) as {
      workspaces: unknown[];
    };
    expect(workspaces.workspaces).toEqual([]);

    const catalog = await fixture.call("plugins.controlUi.list", {}) as {
      revision: string;
      plugins: Array<{
        pluginId: string;
        revision: string;
        entryUrl: string;
        styles: string[];
      }>;
    };
    const factory = catalog.plugins.find((entry) => entry.pluginId === "factory");
    expect(factory).toBeDefined();
    expect(factory!.revision).toMatch(/^[a-f0-9]{64}$/);
    expect(factory!.entryUrl).toContain(`/__openclaw__/plugins/control-ui/factory/${factory!.revision}/`);

    const assetPrefix = new URL(factory!.entryUrl, fixture.baseUrl).pathname.replace(/\/[^/]+$/, "/");
    for (const expected of fixture.artifact.files.controlUi) {
      const url = `${assetPrefix}${basename(expected.path)}`;
      const bytes = await fixture.readControlUiAsset(url);
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(expected.sha256);
    }
    expect(await fixture.readControlUiAsset(factory!.entryUrl)).toEqual(
      readFileSync(join(fixture.packageRoot, factoryAssetPath(fixture, factory!.entryUrl))),
    );
    expect(fixture.logs()).toContain(
      `factory: plugin artifact revision is current (${fixture.artifact.revision})`,
    );

    const { port, rootDir } = fixture;
    await fixture.close();
    fixture = undefined;
    expect(existsSync(rootDir)).toBe(false);
    await expect(listenOnReleasedPort(port)).resolves.toBeUndefined();
  });

  it("rejects paths that resolve to production state or outside the temporary root", () => {
    const root = mkdtempSync(join(ephemeralTempRoot(), "openclaw-factory-isolation-"));
    try {
      const stateDir = join(root, "state");
      const configPath = join(root, "openclaw.json");
      expect(() => assertEphemeralFixturePaths({
        rootDir: root,
        stateDir,
        configPath,
        prohibitedRoots: [root],
      })).toThrow(/production state/);
      expect(() => assertEphemeralFixturePaths({
        rootDir: root,
        stateDir,
        configPath,
        workspaceRoots: { unsafe: realpathSync(process.cwd()) },
      })).toThrow(/outside the ephemeral root/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("releases the child process, port and temporary root after startup failure", async () => {
    let failed: OpenClawBootstrapError | undefined;
    try {
      await startOpenClawFactoryBootstrap({ startupTimeoutMs: 1, captureFailureArtifacts: false });
    } catch (error) {
      expect(error).toBeInstanceOf(OpenClawBootstrapError);
      failed = error as OpenClawBootstrapError;
    }
    expect(failed).toBeDefined();
    expect(existsSync(failed!.rootDir)).toBe(false);
    await expect(listenOnReleasedPort(failed!.port)).resolves.toBeUndefined();
  });
});

function factoryAssetPath(
  fixture: OpenClawFactoryFixture,
  entryUrl: string,
): string {
  const fileName = basename(new URL(entryUrl, fixture.baseUrl).pathname);
  const artifact = fixture.artifact.files.controlUi.find((entry) => basename(entry.path) === fileName);
  if (!artifact) throw new Error(`No artifact entry for ${entryUrl}`);
  return artifact.path;
}

async function listenOnReleasedPort(port: number): Promise<void> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}
