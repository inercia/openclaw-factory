import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PUBLIC_PACKAGE_ALLOWLIST } from "../../../scripts/package-files.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

function read(relative: string): string {
  return readFileSync(join(ROOT, relative), "utf8");
}

function json(relative: string): Record<string, unknown> {
  return JSON.parse(read(relative)) as Record<string, unknown>;
}

describe("runtime cutover to the reused presentation", () => {
  it("enters only the new runtime", () => {
    const index = read("index.ts");
    expect(index).toContain('from "openclaw/plugin-sdk/plugin-entry"');
    expect(index).toContain('from "./src/factory/plugin/plugin.js"');
    for (const legacy of [
      "FactoryStore",
      "runtime-api",
      "registerTool",
      "registerCli",
      "registerHook",
      "src/tools",
      "src/dispatcher",
      "src/lifecycle-sync",
      "src/sessions-board",
      "src/command",
      "sqlite",
    ]) {
      expect(index, `index.ts still references ${legacy}`).not.toContain(legacy);
    }
    expect(index).not.toMatch(/registerGatewayMethod/);
  });

  it("wires the browser to the reused presentation over the read transport", () => {
    const browser = read("browser/index.ts");
    expect(browser).toContain("defineControlUiPlugin");
    // The presentation is the ported Workboard page; the data layer is the
    // snapshot transport, and writes stay pinned off.
    expect(browser).toContain("createLazyFactoryPage");
    expect(browser).toContain("createSnapshotTransport");
    // Writes are capability-driven: the page mounts read-only unless the gateway
    // advertises them, and the transport decides that.
    expect(browser).toContain("transport.capabilities()");
    expect(browser).toContain("canWrite: capability.enabled");
    expect(browser).toContain("./styles/workboard.css");
    expect(browser).toContain("host.request");
    expect(browser).toContain("registerPage");
    expect(browser).toContain("registerNavigation");
    expect(browser).toContain("registerAccessory");
    expect(browser).toContain("registerMarkdownLinkProvider");
    for (const legacy of [
      "catalog",
      "widgets",
      "registerWidget",
      "registerAction",
      
      "sessions-board",
    ]) {
      expect(browser, `browser entry still references ${legacy}`).not.toContain(legacy);
    }
  });

  it("declares no legacy runtime surface in the manifest", () => {
    const manifest = json("openclaw.plugin.json");
    expect(manifest).toMatchObject({
      id: "factory",
      name: "Factory",
      skills: ["./skills"],
      uiCapabilities: ["page", "navigation"],
    });
    for (const removed of [
      "contracts",
      "cliCommands",
      "commandAliases",
      "dashboard",
      "doctorContract",
      "backupResources",
    ]) {
      expect(manifest, `manifest still declares ${removed}`).not.toHaveProperty(removed);
    }
    expect(manifest.activation).toEqual({ onStartup: true });
    expect(Object.keys(manifest.configSchema as object).sort()).toEqual([
      "additionalProperties",
      "properties",
      "type",
    ]);
  });

  it("builds and ships only the current entry", () => {
    const pkg = json("package.json") as {
      openclaw: { extensions: string[]; build: Record<string, unknown> };
      files: string[];
      dependencies?: Record<string, string>;
      devDependencies: Record<string, string>;
      peerDependencies: Record<string, string>;
      scripts: Record<string, string>;
    };
    expect(pkg.openclaw.extensions).toEqual(["./dist/index.js"]);
    expect(pkg.openclaw.build).not.toHaveProperty("workerEntries");
    expect(pkg.openclaw.build).not.toHaveProperty("staticAssets");
    expect(pkg.files).toEqual(PUBLIC_PACKAGE_ALLOWLIST);

    // The bundle is self-contained; only reviewed runtime dependencies are direct.
    expect(pkg.dependencies ?? {}).toEqual({ handlebars: "^4.7.10" });
    expect(pkg.peerDependencies.openclaw).toBeTruthy();
    expect(pkg.devDependencies).toHaveProperty("esbuild");

    const build = read("scripts/build.mjs");
    expect(build).toContain('entryPoints: ["index.ts"]');
    expect(build).toContain('rm("dist", { recursive: true, force: true })');
    expect(read("scripts/build-ui.mjs")).toContain(
      'rm("dist/control-ui", { recursive: true, force: true })',
    );

    const pack = read("scripts/pack.mjs");
    expect(pack).toContain("Packed distribution");
    expect(pack).toContain("sha256");
    expect(pack).toContain("tar");
    expect(pkg.scripts["plugin:pack"]).toContain("scripts/pack.mjs");
  });

  it("keeps the retired runtime out of the tree, with git as the archive", () => {
    // The old tree stays available as `legacy-v1-runtime` and
    // `pre-sqlite-cleanup`; nothing of it may creep back into the working tree.
    for (const path of [
      "legacy",
      "src/sqlite-store.ts",
      "src/store.ts",
      "src/gateway.ts",
      "api.ts",
      "runtime-api.ts",
    ]) {
      expect(existsSync(join(ROOT, path)), path).toBe(false);
    }
  });
});
