import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  DEFAULT_FIRST_OPEN_POLICY,
  readDeliverySetup,
  saveDeliverySetup,
  seedDeliveryDefaults,
} from "./delivery-setup.ts";
import { deliveryPolicyConfigEntries, deliveryPolicyRevision, parseDeliveryPolicy } from "./delivery-policy.ts";
import { createFactoryRepository, type FactoryRepository } from "../store/repository.ts";
import { FactoryReadError, type FactoryReadRequest, type FactoryReadResult, type FactoryWriteResult } from "../store/runner.ts";
import type { FactoryStoreReader } from "../store/workspaces.ts";
import { WorkspaceRegistry } from "../store/workspaces.ts";
import { buildWriteArguments, type FactoryWriteRequest } from "../store/write-commands.ts";
import { storeClientFor } from "../test-support/store-client.ts";

class DisposableStore implements FactoryStoreReader {
  readonly config: Record<string, string> = {};
  readonly writes: FactoryWriteRequest[] = [];
  failInitializeOnce = false;
  failFirstPhaseMessage: string | undefined;

  constructor(readonly root: string, readonly beadsDir: string) {}

  async read<T>(workspaceId: string, request: FactoryReadRequest): Promise<FactoryReadResult<T>> {
    const ok = (value: unknown): FactoryReadResult<T> => ({ ok: true, value: value as T, durationMs: 0 });
    if (workspaceId !== "fixture") return {
      ok: false,
      error: new FactoryReadError("unknown_workspace", "fixture only"),
      durationMs: 0,
    };
    switch (request.command) {
      case "where":
        return ok({ path: this.beadsDir });
      case "context":
        return ok({
          bd_version: "1.3.4",
          beads_dir: this.beadsDir,
          dolt_mode: "server",
          is_redirected: false,
          is_worktree: false,
          project_id: "aaaaaaaa-1111-4111-8111-111111111111",
          schema_version: 1,
        });
      case "config":
        return ok({ ...this.config });
      case "statuses":
        return ok({
          built_in_statuses: ["open", "in_progress", "blocked", "deferred", "closed", "pinned", "hooked"]
            .map((name) => ({ name })),
        });
      default:
        return { ok: false, error: new FactoryReadError("invalid_request", "unused"), durationMs: 0 };
    }
  }

  async write(_workspaceId: string, request: FactoryWriteRequest): Promise<FactoryWriteResult> {
    this.writes.push(request);
    buildWriteArguments(request);
    if (request.kind !== "delivery_setup") {
      return { ok: false, error: new FactoryReadError("invalid_request", "unused"), durationMs: 0 };
    }
    if (request.values["custom.delivery.initialized"] === "false" && this.failFirstPhaseMessage) {
      const message = this.failFirstPhaseMessage;
      this.failFirstPhaseMessage = undefined;
      return { ok: false, error: new FactoryReadError("command_failed", message), durationMs: 0 };
    }
    if (request.values["custom.delivery.initialized"] === "true" && this.failInitializeOnce) {
      this.failInitializeOnce = false;
      return { ok: false, error: new FactoryReadError("timeout", "fixture interrupted initialization"), durationMs: 0 };
    }
    Object.assign(this.config, request.values);
    return { ok: true, value: {}, durationMs: 0 };
  }
}

function fixture(initial: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "factory-delivery-setup-"));
  const beadsDir = join(root, ".beads");
  mkdirSync(beadsDir);
  const store = new DisposableStore(root, beadsDir);
  Object.assign(store.config, initial);
  const repository: FactoryRepository = createFactoryRepository({
    client: storeClientFor(store, (workspaceId, request) => store.write(workspaceId, request)),
  });
  const registry = WorkspaceRegistry.create({ executable: "bd", workspaces: { fixture: root } });
  return { store, dependencies: { registry, repository } };
}

function initializedConfig(): Record<string, string> {
  const policy = DEFAULT_FIRST_OPEN_POLICY;
  const config: Record<string, string> = {};
  for (const entry of deliveryPolicyConfigEntries(policy)) config[entry.key] = entry.value;
  return config;
}

describe("first-open delivery setup", () => {
  it("reports a fresh store without writing", async () => {
    const { store, dependencies } = fixture();
    expect(await readDeliverySetup(dependencies, "fixture")).toMatchObject({
      status: "setup_required",
      setupReason: "fresh",
      initialized: false,
    });
    expect(store.writes).toEqual([]);
  });

  it("requires explicit adoption and preserves unrelated config/status definitions", async () => {
    const config = initializedConfig();
    config["status.custom"] = "qa:active,manual:frozen";
    config["jira.url"] = "unchanged";
    const { store, dependencies } = fixture(config);
    const current = await readDeliverySetup(dependencies, "fixture");
    expect(current).toMatchObject({ status: "setup_required", setupReason: "adoption" });
    const saved = await saveDeliverySetup(dependencies, "fixture", {
      policy: current.policy,
      expectedRevision: current.revision,
    });
    expect(saved.status).toBe("ready");
    expect(store.config["status.custom"]).toBe(
      "qa:active,manual:frozen,in_review:wip,ready_to_integrate:wip",
    );
    expect(store.config["jira.url"]).toBe("unchanged");
  });

  it("persists both wip statuses and skips setup after reopen", async () => {
    const { store, dependencies } = fixture();
    const saved = await saveDeliverySetup(dependencies, "fixture", {
      policy: DEFAULT_FIRST_OPEN_POLICY,
      expectedRevision: null,
    });
    expect(saved.status).toBe("ready");
    expect(saved.revision).toBe(deliveryPolicyRevision(DEFAULT_FIRST_OPEN_POLICY));
    expect(store.config["custom.delivery.initialized"]).toBe("true");
    expect(store.config["status.custom"]).toBe("in_review:wip,ready_to_integrate:wip");
    store.writes.length = 0;
    expect((await readDeliverySetup(dependencies, "fixture")).status).toBe("ready");
    expect(store.writes).toEqual([]);
  });

  it("seeds missing integration keys with the values a missing-key parse uses", async () => {
    const { store, dependencies } = fixture();
    const first = await seedDeliveryDefaults(dependencies, "fixture", DEFAULT_FIRST_OPEN_POLICY);
    expect(first.seeded).toBe(true);
    const reparsed = parseDeliveryPolicy(store.config);
    expect(reparsed.status).toBe("initialized");
    if (reparsed.status !== "initialized") return;
    expect(reparsed.policy.integration).toEqual(DEFAULT_FIRST_OPEN_POLICY.integration);
    expect(reparsed.defaultsApplied).toEqual([]);
  });

  it("seeds configured defaults once and keeps them after a later settings change", async () => {
    const { store, dependencies } = fixture();
    const first = await seedDeliveryDefaults(dependencies, "fixture", DEFAULT_FIRST_OPEN_POLICY);
    expect(first).toMatchObject({ seeded: true, state: { status: "ready", initialized: true } });
    expect(store.config["custom.delivery.integration.execution"]).toBe("linked_session_prompt");
    expect(store.config["custom.delivery.integration.trigger"]).toBe("automatic");
    expect(store.config["status.custom"]).toBe("in_review:wip,ready_to_integrate:wip");

    store.writes.length = 0;
    const second = await seedDeliveryDefaults(
      dependencies,
      "fixture",
      { ...DEFAULT_FIRST_OPEN_POLICY, targetBranch: "release" },
    );
    expect(second.seeded).toBe(false);
    expect(second.state.policy.targetBranch).toBe("main");
    expect(store.writes).toEqual([]);
  });

  it("fills missing keys without replacing existing initialized policy values", async () => {
    const config = initializedConfig();
    const existingPolicy = {
      ...DEFAULT_FIRST_OPEN_POLICY,
      targetBranch: "release",
      integration: { execution: "manual" as const, trigger: "explicit" as const, handoff: "staged" as const },
    };
    delete config["custom.delivery.integration.execution"];
    delete config["custom.delivery.integration.trigger"];
    config["custom.delivery.initialized"] = "true";
    config["custom.delivery.target_branch"] = "release";
    config["custom.delivery.revision"] = deliveryPolicyRevision(existingPolicy);
    const { store, dependencies } = fixture(config);
    const seeded = await seedDeliveryDefaults(dependencies, "fixture", DEFAULT_FIRST_OPEN_POLICY);
    expect(seeded.state.status).toBe("ready");
    expect(store.config["custom.delivery.target_branch"]).toBe("release");
    expect(store.config["custom.delivery.integration.execution"]).toBe("linked_session_prompt");
    expect(store.config["custom.delivery.integration.trigger"]).toBe("automatic");
  });

  it("does not auto-migrate schema v1 while seeding defaults", async () => {
    const legacy = {
      ...DEFAULT_FIRST_OPEN_POLICY,
      schemaVersion: 1 as const,
      review: { ...DEFAULT_FIRST_OPEN_POLICY.review, reviewer: "either" as const },
    };
    const config = Object.fromEntries(deliveryPolicyConfigEntries(legacy).map((entry) => [entry.key, entry.value]));
    config["custom.delivery.schema_version"] = "1";
    config["custom.delivery.review.reviewer"] = "either";
    config["custom.delivery.revision"] = deliveryPolicyRevision(legacy);
    delete config["custom.delivery.review.max_rounds"];
    delete config["custom.delivery.pull_request.merge"];
    delete config["custom.delivery.pull_request.method"];
    config["custom.delivery.initialized"] = "true";
    config["status.custom"] = "in_review:wip,ready_to_integrate:wip";
    const { store, dependencies } = fixture(config);

    const seeded = await seedDeliveryDefaults(dependencies, "fixture", DEFAULT_FIRST_OPEN_POLICY);
    expect(seeded.seeded).toBe(false);
    expect(seeded.state).toMatchObject({ migrationAvailable: true, policy: { schemaVersion: 1 } });
    expect(store.config["custom.delivery.schema_version"]).toBe("1");
    expect(store.config["custom.delivery.review.max_rounds"]).toBeUndefined();
    expect(store.config["custom.delivery.pull_request.merge"]).toBeUndefined();
    expect(store.config["custom.delivery.pull_request.method"]).toBeUndefined();
  });

  it("leaves initialization false when the final seeding phase fails", async () => {
    const { store, dependencies } = fixture();
    store.failInitializeOnce = true;
    const result = await seedDeliveryDefaults(dependencies, "fixture", DEFAULT_FIRST_OPEN_POLICY);
    expect(result.seeded).toBe(false);
    expect(result.reason).toMatch(/initialization could not be verified/);
    expect(store.config["custom.delivery.initialized"]).toBe("false");
  });

  it("rejects incompatible same-name definitions", async () => {
    const config = initializedConfig();
    config["status.custom"] = "in_review:active,qa:wip";
    const { store, dependencies } = fixture(config);
    const state = await readDeliverySetup(dependencies, "fixture");
    expect(state.status).toBe("incompatible");
    await expect(saveDeliverySetup(dependencies, "fixture", {
      policy: DEFAULT_FIRST_OPEN_POLICY,
      expectedRevision: state.revision,
    })).rejects.toMatchObject({ code: "incompatible" });
    expect(store.writes).toEqual([]);
  });

  it("reports the underlying first-phase write error", async () => {
    const { store, dependencies } = fixture();
    store.failFirstPhaseMessage = "fixture config write was rejected";
    await expect(saveDeliverySetup(dependencies, "fixture", {
      policy: DEFAULT_FIRST_OPEN_POLICY,
      expectedRevision: null,
    })).rejects.toMatchObject({
      code: "conflict",
      message: "fixture config write was rejected",
    });
  });

  it("serializes conflicting first setups", async () => {
    const { store, dependencies } = fixture();
    const other = { ...DEFAULT_FIRST_OPEN_POLICY, targetBranch: "release" };
    const outcomes = await Promise.allSettled([
      saveDeliverySetup(dependencies, "fixture", { policy: DEFAULT_FIRST_OPEN_POLICY, expectedRevision: null }),
      saveDeliverySetup(dependencies, "fixture", { policy: other, expectedRevision: null }),
    ]);
    expect(outcomes.filter((entry) => entry.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.find((entry) => entry.status === "rejected")).toMatchObject({
      reason: { code: "conflict" },
    });
    expect(store.writes.filter((entry) => entry.kind === "delivery_setup" && entry.values["custom.delivery.initialized"] === "true"))
      .toHaveLength(1);
  });

  it("retries safely after a partial initialization failure", async () => {
    const { store, dependencies } = fixture();
    store.failInitializeOnce = true;
    await expect(saveDeliverySetup(dependencies, "fixture", {
      policy: DEFAULT_FIRST_OPEN_POLICY,
      expectedRevision: null,
    })).rejects.toMatchObject({ code: "conflict" });
    expect(store.config["custom.delivery.initialized"]).toBe("false");
    const retried = await saveDeliverySetup(dependencies, "fixture", {
      policy: DEFAULT_FIRST_OPEN_POLICY,
      expectedRevision: deliveryPolicyRevision(DEFAULT_FIRST_OPEN_POLICY),
    });
    expect(retried.status).toBe("ready");
  });
});
