import { describe, expect, it } from "vitest";

import { DELIVERY_POLICY_KEYS as KEYS } from "./delivery-keys.ts";
import {
  deliveryPolicyConfigEntries,
  deliveryPolicyRevision,
  effectiveDeliveryMode,
  parseDeliveryPolicy,
  readDeliveryIntegrationChoice,
  readDeliveryPolicy,
  saveDeliveryPolicy,
  validateDeliveryPolicy,
  type DeliveryPolicy,
  type DeliveryConfigReader,
  type DeliveryConfigWriter,
} from "./delivery-policy.ts";
import { FactoryReadError, type FactoryReadResult, type FactoryWriteResult } from "../store/runner.ts";
import type { FactoryWriteRequest } from "../store/write-commands.ts";

function policy(overrides: Partial<DeliveryPolicy> = {}): DeliveryPolicy {
  const base: DeliveryPolicy = {
    schemaVersion: 2,
    integrationMode: "direct_merge",
    targetBranch: "main",
    review: { required: false, reviewer: "both", independent: false, maxRounds: 5 },
    cleanup: { afterIntegration: "manual" },
    integration: { execution: "manual", trigger: "explicit", handoff: "staged", recovery: "agent" },
    pullRequest: { merge: "manual", method: "merge" },
  };
  return {
    ...base,
    ...overrides,
    review: { ...base.review, ...overrides.review },
    cleanup: { ...base.cleanup, ...overrides.cleanup },
    integration: { ...base.integration, ...overrides.integration },
    pullRequest: { ...base.pullRequest, ...overrides.pullRequest },
  };
}

function versionOneMap(): Record<string, string> {
  const value = policy({
    schemaVersion: 1,
    review: { required: false, reviewer: "either", independent: false, maxRounds: 5 },
  });
  return Object.fromEntries([
    [KEYS.schemaVersion, "1"],
    [KEYS.integrationMode, value.integrationMode],
    [KEYS.targetBranch, value.targetBranch],
    [KEYS.reviewRequired, String(value.review.required)],
    [KEYS.reviewReviewer, value.review.reviewer],
    [KEYS.reviewIndependent, String(value.review.independent)],
    [KEYS.cleanupAfterIntegration, value.cleanup.afterIntegration],
    [KEYS.integrationExecution, value.integration.execution],
    [KEYS.integrationTrigger, value.integration.trigger],
    [KEYS.integrationHandoff, value.integration.handoff!],
    [KEYS.integrationRecovery, value.integration.recovery!],
    [KEYS.revision, deliveryPolicyRevision(value)],
  ]);
}

function mapFor(value: DeliveryPolicy): Record<string, string> {
  const map: Record<string, string> = {};
  for (const entry of deliveryPolicyConfigEntries(value)) map[entry.key] = entry.value;
  return map;
}

function entriesWithout(
  value: DeliveryPolicy,
  key: keyof typeof KEYS,
): Record<string, string> {
  const map = mapFor(value);
  delete map[KEYS[key]];
  return map;
}

interface FakeStore {
  readonly values: Record<string, string>;
  readonly written: string[];
  readonly reader: DeliveryConfigReader;
  readonly writer: DeliveryConfigWriter;
  failAt?: number;
  afterWrite?: (values: Record<string, string>) => void;
}

function fakeStore(initial: Record<string, string> = {}): FakeStore {
  const values: Record<string, string> = { ...initial };
  const written: string[] = [];
  const store: FakeStore = {
    values,
    written,
    reader: {
      read: async <T = unknown>(): Promise<FactoryReadResult<T>> => ({
        ok: true,
        value: { ...values } as T,
        durationMs: 0,
      }),
    },
    writer: {
      write: async (
        _workspaceId: string,
        request: FactoryWriteRequest,
      ): Promise<FactoryWriteResult> => {
        if (request.kind !== "config") {
          return {
            ok: false,
            error: new FactoryReadError("invalid_request", "not a config write"),
            durationMs: 0,
          };
        }
        written.push(request.key);
        if (store.failAt !== undefined && written.length === store.failAt) {
          return {
            ok: false,
            error: new FactoryReadError("command_failed", "write failed"),
            durationMs: 0,
          };
        }
        if (request.action === "set") values[request.key] = request.value ?? "";
        else delete values[request.key];
        store.afterWrite?.(values);
        return { ok: true, value: {}, durationMs: 0 };
      },
    },
  };
  return store;
}

describe("delivery policy reader", () => {
  it("resolves a safe per-ticket integration override", () => {
    const mergePolicy = policy();
    expect(effectiveDeliveryMode(mergePolicy, undefined)).toBe("direct_merge");
    expect(effectiveDeliveryMode(mergePolicy, "pull_request")).toBe("pull_request");
    expect(effectiveDeliveryMode({ ...mergePolicy, integrationMode: "pull_request" }, "merge"))
      .toBe("direct_merge");
    expect(effectiveDeliveryMode(mergePolicy, "none")).toBe("none");
    expect(readDeliveryIntegrationChoice({ "factory.integration": "bad" }).diagnostic)
      .toContain("unsupported value");
  });
  it("treats a store with no delivery keys and unrelated config as uninitialized", () => {
    expect(parseDeliveryPolicy({})).toEqual({ status: "uninitialized", deliveryKeys: [] });
    expect(
      parseDeliveryPolicy({
        "custom.openclaw.store.name": "Main",
        "issue_prefix": "ob",
      }).status,
    ).toBe("uninitialized");
  });

  it("round-trips every key and computes a stable revision", () => {
    const value = policy();
    const parsed = parseDeliveryPolicy(mapFor(value));
    expect(parsed.status).toBe("initialized");
    if (parsed.status !== "initialized") return;
    expect(parsed.policy).toEqual(value);
    expect(parsed.revision).toBe(deliveryPolicyRevision(value));
    expect(parsed.storedRevision).toBe(parsed.revision);
    expect(parsed.defaultsApplied).toEqual([]);
    expect(parsed.unknownKeys).toEqual([]);

    const changed = deliveryPolicyRevision({
      ...value,
      targetBranch: "release/1.0",
    });
    expect(changed).not.toBe(parsed.revision);
  });

  it("reads schema v1 with v2 defaults and its unchanged revision", () => {
    const map = versionOneMap();
    const before = map[KEYS.revision];
    const parsed = parseDeliveryPolicy(map);
    expect(parsed).toMatchObject({
      status: "initialized",
      migrationAvailable: true,
      policy: {
        schemaVersion: 1,
        review: { maxRounds: 5 },
        pullRequest: { merge: "manual", method: "merge" },
      },
      revision: before,
    });
    if (parsed.status !== "initialized") return;
    expect(deliveryPolicyRevision({
      ...parsed.policy,
      review: { ...parsed.policy.review, maxRounds: 12 },
    })).toBe(before);
  });

  it("reads schema v2 with the new values in the revision", () => {
    const value = policy({
      review: { required: true, reviewer: "agent", independent: true, maxRounds: 8 },
      pullRequest: { merge: "automatic", method: "squash" },
    });
    const parsed = parseDeliveryPolicy(mapFor(value));
    expect(parsed).toMatchObject({
      status: "initialized",
      migrationAvailable: false,
      policy: value,
    });
    expect(deliveryPolicyRevision({
      ...value,
      review: { ...value.review, maxRounds: 9 },
    })).not.toBe(deliveryPolicyRevision(value));
  });

  it("rejects legacy either only for schema v2", () => {
    expect(parseDeliveryPolicy({
      ...mapFor(policy()),
      [KEYS.reviewReviewer]: "either",
    })).toMatchObject({ status: "invalid", code: "invalid_value" });
    expect(parseDeliveryPolicy(versionOneMap())).toMatchObject({
      status: "initialized",
      policy: { schemaVersion: 1, review: { reviewer: "either" } },
    });
  });

  it.each(["0", "21", "x"])("rejects invalid review max rounds %s", (raw) => {
    const map = { ...mapFor(policy()), [KEYS.reviewMaxRounds]: raw };
    expect(parseDeliveryPolicy(map)).toMatchObject({ status: "invalid", code: "invalid_value" });
  });

  it("rejects invalid pull request merge and method values", () => {
    expect(parseDeliveryPolicy({
      ...mapFor(policy()),
      [KEYS.pullRequestMerge]: "sometimes",
    })).toMatchObject({ status: "invalid", code: "invalid_value" });
    expect(parseDeliveryPolicy({
      ...mapFor(policy()),
      [KEYS.pullRequestMethod]: "fast-forward",
    })).toMatchObject({ status: "invalid", code: "invalid_value" });
  });

  it("applies the first-open defaults for absent optional integration keys", () => {
    const map = mapFor(policy());
    delete map[KEYS.integrationExecution];
    delete map[KEYS.integrationTrigger];
    delete map[KEYS.integrationHandoff];
    delete map[KEYS.integrationRecovery];
    // The revision hashes the values, so an absent key changes it.
    delete map[KEYS.revision];
    const parsed = parseDeliveryPolicy(map);
    expect(parsed.status).toBe("initialized");
    if (parsed.status !== "initialized") return;
    expect(parsed.policy.integration).toEqual({
      execution: "linked_session_prompt",
      trigger: "automatic",
      handoff: "staged",
      recovery: "agent",
    });
    expect(parsed.defaultsApplied).toEqual([
      KEYS.integrationExecution,
      KEYS.integrationTrigger,
      KEYS.integrationHandoff,
      KEYS.integrationRecovery,
    ]);
    expect(parsed.revision).toBe(deliveryPolicyRevision(parsed.policy));
  });

  it("rejects an explicit manual execution with an absent automatic trigger", () => {
    const map = mapFor(policy({ integration: { execution: "manual", trigger: "explicit" } }));
    delete map[KEYS.integrationTrigger];
    delete map[KEYS.revision];
    expect(parseDeliveryPolicy(map)).toMatchObject({ status: "invalid", code: "invalid_combination" });
  });

  it("validates recovery policy and changes the revision for manual mode", () => {
    const agent = policy();
    const manual = policy({ integration: { ...agent.integration, recovery: "manual" } });
    expect(deliveryPolicyRevision(manual)).not.toBe(deliveryPolicyRevision(agent));
    expect(parseDeliveryPolicy(mapFor(manual))).toMatchObject({ status: "initialized", policy: { integration: { recovery: "manual" } } });
    expect(parseDeliveryPolicy({ ...mapFor(agent), [KEYS.integrationRecovery]: "invalid" })).toMatchObject({ status: "invalid" });
  });

  it("requires linked execution and reviewed automatic dispatch for inline handoff", () => {
    const manual = policy({ integration: { execution: "manual", trigger: "explicit", handoff: "inline" } });
    expect(validateDeliveryPolicy(manual).map((entry) => entry.message)).toContain(
      "Inline handoff requires integration.execution=linked_session_prompt",
    );
    const reviewedExplicit = policy({
      review: { required: true, reviewer: "either", independent: false },
      integration: { execution: "linked_session_prompt", trigger: "explicit", handoff: "inline" },
    });
    const reviewedMap = mapFor(policy({
      review: reviewedExplicit.review,
      integration: { ...reviewedExplicit.integration, trigger: "automatic" },
    }));
    reviewedMap[KEYS.integrationTrigger] = "explicit";
    reviewedMap[KEYS.revision] = deliveryPolicyRevision(reviewedExplicit);
    expect(parseDeliveryPolicy(reviewedMap)).toMatchObject({
      status: "invalid",
      code: "invalid_combination",
    });
    const inline = policy({ integration: { execution: "linked_session_prompt", trigger: "explicit", handoff: "inline" } });
    const parsed = parseDeliveryPolicy(mapFor(inline));
    expect(parsed).toMatchObject({
      status: "initialized",
      policy: { integration: { handoff: "inline" } },
    });
    expect(deliveryPolicyRevision(inline)).not.toBe(deliveryPolicyRevision(policy()));
  });

  it("distinguishes unversioned, incomplete, invalid and unsupported policies", () => {
    const unversioned = entriesWithout(policy(), "schemaVersion");
    expect(parseDeliveryPolicy(unversioned)).toMatchObject({ status: "invalid", code: "unversioned" });

    const incomplete = entriesWithout(policy(), "targetBranch");
    expect(parseDeliveryPolicy(incomplete)).toMatchObject({ status: "invalid", code: "incomplete" });
    const missingTarget = parseDeliveryPolicy(incomplete);
    if (missingTarget.status === "invalid") {
      expect(missingTarget.diagnostics.some((diagnostic) => diagnostic.code === "missing_key")).toBe(true);
    }

    const invalidBranch = { ...mapFor(policy()), [KEYS.targetBranch]: "--main" };
    expect(parseDeliveryPolicy(invalidBranch)).toMatchObject({ status: "invalid", code: "invalid_value" });

    const future = { ...mapFor(policy()), [KEYS.schemaVersion]: "3" };
    expect(parseDeliveryPolicy(future)).toMatchObject({
      status: "unsupported_version",
      schemaVersion: "3",
    });

    const nonNumeric = { ...mapFor(policy()), [KEYS.schemaVersion]: "one" };
    expect(parseDeliveryPolicy(nonNumeric)).toMatchObject({ status: "invalid", code: "invalid_version" });
  });

  it("rejects automatic dispatch with manual execution", () => {
    const invalid = policy({ integration: { execution: "manual", trigger: "automatic" } });
    expect(validateDeliveryPolicy(invalid).map((diagnostic) => diagnostic.code)).toContain(
      "invalid_combination",
    );
    const map = mapFor(policy({ integration: { execution: "manual", trigger: "explicit" } }));
    map[KEYS.integrationTrigger] = "automatic";
    expect(parseDeliveryPolicy(map)).toMatchObject({ status: "invalid", code: "invalid_combination" });

    const valid = policy({
      integration: { execution: "linked_session_prompt", trigger: "automatic" },
    });
    expect(parseDeliveryPolicy(mapFor(valid)).status).toBe("initialized");
  });

  it("rejects a torn or externally edited revision", () => {
    const map = mapFor(policy());
    map[KEYS.revision] = "v1:deadbeefdeadbeefdeadbeefdeadbeef";
    const parsed = parseDeliveryPolicy(map);
    expect(parsed).toMatchObject({ status: "invalid", code: "revision_mismatch" });
    if (parsed.status === "invalid") {
      expect(parsed.diagnostics[0]?.key).toBe(KEYS.revision);
    }
  });

  it("preserves unknown additive delivery keys without interpreting them", () => {
    const map = { ...mapFor(policy()), "custom.delivery.future_setting": "keep-me" };
    const parsed = parseDeliveryPolicy(map);
    expect(parsed.status).toBe("initialized");
    if (parsed.status !== "initialized") return;
    expect(parsed.unknownKeys).toEqual(["custom.delivery.future_setting"]);
  });

  it("reports runner and output failures instead of an empty policy", async () => {
    const failing: DeliveryConfigReader = {
      read: async <T = unknown>(): Promise<FactoryReadResult<T>> => ({
        ok: false,
        error: new FactoryReadError("command_failed", "bd failed"),
        durationMs: 0,
      }),
    };
    expect(await readDeliveryPolicy(failing, "ws")).toMatchObject({ ok: false, code: "read_failed" });

    const malformed: DeliveryConfigReader = {
      read: async <T = unknown>(): Promise<FactoryReadResult<T>> => ({
        ok: true,
        value: ["not", "a", "map"] as T,
        durationMs: 0,
      }),
    };
    expect(await readDeliveryPolicy(malformed, "ws")).toMatchObject({
      ok: false,
      code: "invalid_output",
    });
  });
});

describe("delivery policy guarded save", () => {
  it("upgrades a schema v1 policy to schema v2 only when saved", async () => {
    const map = versionOneMap();
    const parsed = parseDeliveryPolicy(map);
    expect(parsed).toMatchObject({ status: "initialized", policy: { schemaVersion: 1 } });
    if (parsed.status !== "initialized") return;
    const store = fakeStore(map);
    const result = await saveDeliveryPolicy(store, "ws", parsed.policy, {
      expectedRevision: parsed.revision,
    });
    expect(result).toMatchObject({ ok: true, policy: { schemaVersion: 2 } });
    expect(store.values[KEYS.schemaVersion]).toBe("2");
    expect(store.values[KEYS.reviewMaxRounds]).toBe("5");
    expect(store.values[KEYS.pullRequestMerge]).toBe("manual");
    expect(store.values[KEYS.pullRequestMethod]).toBe("merge");
  });

  it("bootstraps a policy, writing schema_version last and reading it back", async () => {
    const store = fakeStore({ "custom.openclaw.store.name": "Main" });
    const result = await saveDeliveryPolicy(store, "ws", policy(), { expectedRevision: null });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.revision).toBe(deliveryPolicyRevision(policy()));
    expect(result.writtenKeys.at(-1)).toBe(KEYS.schemaVersion);
    expect(result.writtenKeys.at(-2)).toBe(KEYS.revision);
    expect(store.values[KEYS.schemaVersion]).toBe("2");
    expect(store.values["custom.openclaw.store.name"]).toBe("Main");
  });

  it("refuses a stale or missing guard without writing", async () => {
    const store = fakeStore(mapFor(policy()));
    const stale = await saveDeliveryPolicy(
      store,
      "ws",
      policy({ targetBranch: "release" }),
      { expectedRevision: "v1:stale" },
    );
    expect(stale).toMatchObject({ ok: false, code: "conflict" });
    expect(store.written).toEqual([]);

    const unexpectedBootstrap = await saveDeliveryPolicy(
      store,
      "ws",
      policy({ targetBranch: "release" }),
      { expectedRevision: null },
    );
    expect(unexpectedBootstrap).toMatchObject({ ok: false, code: "conflict" });
    expect(store.written).toEqual([]);
  });

  it("updates with a matching revision and increments the revision", async () => {
    const current = policy();
    const store = fakeStore(mapFor(current));
    const next = policy({ review: { required: true, reviewer: "agent", independent: true } });
    const result = await saveDeliveryPolicy(store, "ws", next, {
      expectedRevision: deliveryPolicyRevision(current),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.state.policy).toEqual(next);
    expect(result.revision).not.toBe(deliveryPolicyRevision(current));
  });

  it("saves execution, trigger and cleanup values under the policy revision", async () => {
    const current = policy();
    const store = fakeStore(mapFor(current));
    const next = policy({
      cleanup: { afterIntegration: "automatic" },
      integration: {
        execution: "linked_session_prompt",
        trigger: "automatic",
        handoff: "staged",
        recovery: "agent",
      },
    });
    const result = await saveDeliveryPolicy(store, "ws", next, {
      expectedRevision: deliveryPolicyRevision(current),
    });
    expect(result.ok).toBe(true);
    expect(store.values[KEYS.integrationExecution]).toBe("linked_session_prompt");
    expect(store.values[KEYS.integrationTrigger]).toBe("automatic");
    expect(store.values[KEYS.cleanupAfterIntegration]).toBe("automatic");
    expect(store.values[KEYS.revision]).toBe(deliveryPolicyRevision(next));
    expect(parseDeliveryPolicy(store.values)).toMatchObject({
      status: "initialized",
      policy: next,
    });
  });

  it("rejects an invalid policy before touching the store", async () => {
    const store = fakeStore();
    const result = await saveDeliveryPolicy(
      store,
      "ws",
      policy({ integration: { execution: "manual", trigger: "automatic" } }),
      { expectedRevision: null },
    );
    expect(result).toMatchObject({ ok: false, code: "invalid_policy" });
    expect(store.written).toEqual([]);
  });

  it("reports a partial write and leaves no valid policy behind", async () => {
    const store = fakeStore();
    store.failAt = 3;
    const result = await saveDeliveryPolicy(store, "ws", policy(), { expectedRevision: null });
    expect(result).toMatchObject({ ok: false, code: "partial_write" });
    if (result.ok) return;
    expect(result.writtenKeys?.length).toBe(2);
    expect(store.values[KEYS.schemaVersion]).toBeUndefined();
    expect(parseDeliveryPolicy(store.values)).toMatchObject({ status: "invalid", code: "unversioned" });
  });

  it("reports a concurrent writer detected during read-back", async () => {
    const store = fakeStore();
    let raced = false;
    store.afterWrite = (values) => {
      if (!raced && values[KEYS.schemaVersion] === "2") {
        raced = true;
        values[KEYS.reviewRequired] = "true";
      }
    };
    const result = await saveDeliveryPolicy(store, "ws", policy(), { expectedRevision: null });
    expect(result).toMatchObject({ ok: false, code: "conflict" });
    expect(store.values[KEYS.reviewRequired]).toBe("true");
  });

  it("refuses to overwrite an invalid or unsupported policy", async () => {
    const broken = fakeStore({ ...mapFor(policy()), [KEYS.schemaVersion]: "3" });
    const result = await saveDeliveryPolicy(broken, "ws", policy(), {
      expectedRevision: "v1:whatever",
    });
    expect(result).toMatchObject({ ok: false, code: "conflict" });
    expect(broken.written).toEqual([]);
  });
});

describe("phase agent policy keys", () => {
  const reviewPolicy = policy({
    review: { required: true, reviewer: "agent", independent: false },
  });

  it("defaults both agents to the ticket assignee without diagnostics", () => {
    const parsed = parseDeliveryPolicy(mapFor(reviewPolicy));
    expect(parsed.status).toBe("initialized");
    if (parsed.status !== "initialized") return;
    expect(parsed.policy.review.agent).toBeUndefined();
    expect(parsed.policy.integration.agent).toBeUndefined();
    expect(parsed.defaultsApplied).toEqual([]);
    expect(parsed.unknownKeys).toEqual([]);

    const entries = Object.fromEntries(deliveryPolicyConfigEntries(parsed.policy).map((entry) => [entry.key, entry.value]));
    expect(entries[KEYS.reviewAgent]).toBeUndefined();
    expect(entries[KEYS.integrationAgent]).toBeUndefined();
  });

  it("parses explicit agents and changes the revision when one is edited", () => {
    const configured = policy({
      review: { required: true, reviewer: "agent", independent: false, agent: "reviewer" },
      integration: { ...reviewPolicy.integration, agent: "integrator" },
    });
    const parsed = parseDeliveryPolicy(mapFor(configured));
    expect(parsed).toMatchObject({
      status: "initialized",
      policy: { review: { agent: "reviewer" }, integration: { agent: "integrator" } },
    });
    if (parsed.status !== "initialized") return;
    expect(parsed.revision).toBe(deliveryPolicyRevision(configured));
    expect(parsed.revision).not.toBe(deliveryPolicyRevision(reviewPolicy));

    const edited = policy({
      review: { ...configured.review, agent: "other-reviewer" },
      integration: configured.integration,
    });
    expect(deliveryPolicyRevision(edited)).not.toBe(deliveryPolicyRevision(configured));
  });

  it("treats empty and inherit as the assignee and keeps the revision stable", () => {
    const map = mapFor(reviewPolicy);
    map[KEYS.reviewAgent] = "inherit";
    map[KEYS.integrationAgent] = "   ";
    const parsed = parseDeliveryPolicy(map);
    expect(parsed.status).toBe("initialized");
    if (parsed.status !== "initialized") return;
    expect(parsed.policy.review.agent).toBeUndefined();
    expect(parsed.policy.integration.agent).toBeUndefined();
    expect(map[KEYS.revision]).toBe(deliveryPolicyRevision(reviewPolicy));
  });

  it("trims an explicit agent id", () => {
    const configured = policy({
      review: { ...reviewPolicy.review, agent: "reviewer" },
    });
    const map = mapFor(configured);
    map[KEYS.reviewAgent] = "  reviewer  ";
    expect(parseDeliveryPolicy(map)).toMatchObject({
      status: "initialized",
      policy: { review: { agent: "reviewer" } },
    });
  });

  it("clears a previously configured agent when the policy returns to inherit", async () => {
    const configured = policy({
      review: { ...reviewPolicy.review, agent: "reviewer" },
      integration: { ...reviewPolicy.integration, agent: "integrator" },
    });
    const store = fakeStore(mapFor(configured));
    const result = await saveDeliveryPolicy(store, "ws", reviewPolicy, {
      expectedRevision: deliveryPolicyRevision(configured),
    });
    expect(result.ok).toBe(true);
    expect(store.values[KEYS.reviewAgent]).toBeUndefined();
    expect(store.values[KEYS.integrationAgent]).toBeUndefined();
    expect(store.values[KEYS.revision]).toBe(deliveryPolicyRevision(reviewPolicy));
  });

  it("rejects a non-string agent in a typed policy", () => {
    const broken = policy({
      review: { ...reviewPolicy.review, agent: 7 as unknown as string },
    });
    expect(validateDeliveryPolicy(broken).map((entry) => entry.key)).toContain(KEYS.reviewAgent);
  });
});
