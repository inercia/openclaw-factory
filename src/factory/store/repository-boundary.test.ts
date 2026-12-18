import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

/**
 * Every exception is a host adapter with a reason. The repository is the only
 * runtime seam exposed to gateway/services; these modules own the narrow
 * process or filesystem capability they adapt.
 */
const ALLOWED_HOST_CAPABILITIES: Readonly<Record<string, string>> = {
  "plugin/artifact-revision.ts": "reads packaged plugin artifacts for installation diagnostics, not Factory store data",
  "delivery/delivery-evidence-writer.ts": "Git host adapter invoked through named repository operations",
  "delivery/delivery-recovery.ts": "isolated Git recovery workspace adapter behind named repository operations",
  "delivery/delivery-integration-host.ts": "Git/GitHub host adapter owned by the delivery coordinator",
  "store/discovery.ts": "bounded workspace/store discovery adapter before a workspace is registered",
  "store/events-watch.ts": "durable journal checkpoint registry written atomically beside other plugin state, never inside a store; the SSE transport itself uses fetch",
  "store/http-store-protocol.ts": "binds the HTTP endpoint identity to the local in-root CLI context; canonicalizes only the configured root's .beads path",
  "store/dolt-server.ts": "the sole Dolt server process/filesystem adapter; composed by the plugin, never reached from services or the gateway",
  "store/bootstrap.ts": "the bounded first-use bd init adapter; accepts no caller paths or flags and verifies through the CLI transport before config persistence",
  "store/serve-server.ts": "the sole bd serve process/filesystem adapter; composed by the plugin, never reached from services or the gateway",
  "sessions/ticket-claim.ts": "O_EXCL lock files under plugin state serializing one ticket's session resolve+create; never reads store data",
  "store/outbox.ts": "durable write-ahead persistence for uncertain bd outcomes; verifies store state through the repository",
  "plugin/plugin.ts": "composition root checks the installed package shape before registering adapters",
  "plugin/service-composition.ts": "owns bounded custody process adapters shared by scheduler and gateway services",
  "store/repository-discovery.ts": "bounded repository chooser scans directory entries, not tickets or the Beads database",
  "store/runner.ts": "the sole bd process adapter composed behind the repository",
  "scheduler/scheduler-automation-dispatch.ts": "spawns the Gateway CLI for scheduling RPC, never accesses the Factory store",
  "store/store-adoption.ts": "plugin-owned atomic decision registry outside candidate stores; fingerprints only the verified store directory",
  "store/workspaces.ts": "configured-root authority canonicalizes roots and validates their shape before repository use",
  "scheduler/worktree.ts": "Git/filesystem worktree adapter invoked through named repository operations",
  "scheduler/worktree-retirement.ts": "Git host inspection for reversible managed-worktree retirement through repository operations",
};

const sourceFiles = (): string[] => readdirSync(ROOT, { recursive: true })
  .filter((path) => path.endsWith(".ts") && !/\.test[.-]/.test(path))
  .sort();

describe("repository architecture boundary", () => {
  it("allowlists every runtime filesystem/process adapter with a reviewed reason", () => {
    const violations: string[] = [];
    const observed: string[] = [];
    for (const file of sourceFiles()) {
      const source = readFileSync(join(ROOT, file), "utf8");
      const usesHostCapability = /from ["']node:(?:child_process|fs(?:\/promises)?)["']/.test(source);
      if (!usesHostCapability) continue;
      observed.push(file);
      if (!ALLOWED_HOST_CAPABILITIES[file]) violations.push(`${file} is not an allowlisted host adapter`);
    }
    expect(violations).toEqual([]);
    expect(observed.sort()).toEqual(Object.keys(ALLOWED_HOST_CAPABILITIES).sort());
  });

  it("keeps the bd runner out of services and the gateway", () => {
    const violations: string[] = [];
    for (const file of sourceFiles()) {
      const source = readFileSync(join(ROOT, file), "utf8");
      const importsRunnerAtRuntime = source
        .split("\n")
        .some((line) => /^import (?!type\b)/.test(line) && /from ["'](?:\.\/|\.\.\/store\/)runner\.(?:ts|js)["']/.test(line));
      if (
        importsRunnerAtRuntime &&
        file !== "store/store-client.ts" &&
        file !== "plugin/plugin.ts" &&
        file !== "plugin/scheduler-composition.ts" &&
        file !== "store/workspaces.ts"
      ) {
        violations.push(file);
      }
    }
    expect(violations).toEqual([]);
  });

  it("keeps the runner class inside the CLI transport adapter", () => {
    // The transport seam names the client, never the process runner. Only the
    // CLI adapter constructs it, so an HTTP adapter can replace it wholesale.
    const violations = sourceFiles().filter((file) => {
      if (file === "store/runner.ts" || file === "store/store-client.ts") return false;
      return /\bFactoryReadRunner\b/.test(readFileSync(join(ROOT, file), "utf8"));
    });
    expect(violations).toEqual([]);
  });
});
