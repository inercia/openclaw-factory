import { describe, expect, it } from "vitest";

import type { PassCard } from "../../shared/scheduler-pass.ts";
import { linkKey, type LinkedSession } from "../../shared/session-link.ts";
import {
  classifyProviderFailure,
  planProviderRecovery,
  PROVIDER_RECOVERY_MAX_ATTEMPTS,
  providerRetryDelayMs,
  recordAcceptedProviderRetry,
  type ProviderRecoveryRecord,
} from "./scheduler-provider-recovery.ts";
import { readPersistedState } from "./scheduler-service.ts";

const now = Date.parse("2026-12-03T10:00:00Z");
const card: PassCard = {
  id: "ob-1",
  title: "Retry the provider failure",
  status: "in_progress",
  agentId: "programador",
  revision: "ticket:1",
  createdAt: now - 86_400_000,
};

function session(overrides: Partial<LinkedSession> = {}): LinkedSession {
  return {
    key: "agent:programador:factory:ob-1",
    link: {
      schemaVersion: 1,
      workspaceId: "alpha",
      ticketId: "ob-1",
      launchSource: "scheduler",
      role: "primary",
      startedAt: new Date(now - 86_400_000).toISOString(),
    },
    hasActiveRun: false,
    lastRun: {
      runId: "run:1",
      status: "error",
      error: "HTTP 503: provider overloaded; retry later",
      providerStarted: false,
      endedAt: new Date(now - 2 * 60_000).toISOString(),
    },
    ...overrides,
  };
}

function plan(input: {
  readonly ticket?: PassCard;
  readonly row?: LinkedSession;
  readonly records?: ReadonlyMap<string, ProviderRecoveryRecord>;
  readonly authority?: boolean;
  readonly at?: number;
}) {
  const row = input.row ?? session();
  return planProviderRecovery({
    workspaceId: "alpha",
    cards: [input.ticket ?? card],
    links: new Map([[linkKey("alpha", "ob-1"), row]]),
    records: input.records ?? new Map(),
    authority: input.authority ?? true,
    now: input.at ?? now,
  });
}

describe("provider failure classification", () => {
  it("classifies only confirmed transient terminal failures", () => {
    expect(classifyProviderFailure({
      runId: "run", status: "error", error: "HTTP 503 overloaded", providerStarted: false,
    })).toMatchObject({ code: "provider_overload", recovery: "replay" });
    expect(classifyProviderFailure({
      runId: "run", status: "error", error: "Your request couldn't be completed.", providerStarted: false,
    })).toMatchObject({ code: "provider_response_failure", recovery: "reconcile" });
    expect(classifyProviderFailure({
      runId: "run", status: "error", error: "provider response validation: output-rejected", providerStarted: false,
    })).toMatchObject({ code: "provider_response_failure", recovery: "reconcile" });
    expect(classifyProviderFailure({
      runId: "run", status: "error", error: "server_error 502", providerStarted: true,
    })).toMatchObject({ code: "transient_server_error", recovery: "reconcile" });
    expect(classifyProviderFailure({
      runId: "run", status: "error", error: "429 rate limited; retry after 2 seconds", providerStarted: false,
    })).toMatchObject({ code: "retryable_rate_limit" });
    expect(classifyProviderFailure({
      runId: "run", status: "error", error: "fetch failed: ECONNRESET", providerStarted: false,
    })).toMatchObject({ code: "transport_failure" });
    expect(classifyProviderFailure({
      runId: "run", status: "timeout", timeoutPhase: "provider", providerStarted: false,
    })).toMatchObject({ code: "transient_timeout", recovery: "replay" });
  });

  it("excludes permanent, cancellation, and ordinary inactivity outcomes", () => {
    for (const error of [
      "401 invalid API key",
      "billing quota exhausted",
      "context overflow: too many tokens",
      "model unavailable",
      "approval denied",
      "invalid conversation state",
    ]) {
      expect(classifyProviderFailure({ runId: "run", status: "error", error, providerStarted: false })).toBeUndefined();
    }
    expect(classifyProviderFailure({ runId: "run", status: "error", error: "503", stopReason: "user" })).toBeUndefined();
    expect(classifyProviderFailure({ runId: "run", status: "ok" })).toBeUndefined();
    expect(classifyProviderFailure(undefined)).toBeUndefined();
  });
});

describe("provider recovery planning", () => {
  it("keeps provider recovery on no-checkout guidance", () => {
    const result = plan({
      ticket: { ...card, repository: undefined, integrationOverride: "none" },
    })[0];
    expect(result).toMatchObject({ action: "provider_retry" });
    if (result?.action === "provider_retry") {
      expect(result.message).toContain("no-checkout non-code work");
      expect(result.message).toContain("PROGRESS: BLOCKED:");
      expect(result.message).toContain("file a code ticket");
    }
  });

  it("does not wait for ordinary idle or in-progress nudge thresholds", () => {
    const result = plan({})[0];
    expect(result).toMatchObject({
      action: "provider_retry",
      recovery: "replay",
      runId: "run:1",
      ticketRevision: "ticket:1",
      attempt: 1,
    });
  });

  it("reconciles rejected provider responses immediately", () => {
    const result = plan({
      row: session({
        lastRun: {
          runId: "run:format", status: "error",
          error: "Your request couldn't be completed.",
          providerStarted: false,
          endedAt: new Date(now - 2 * 60_000).toISOString(),
        },
      }),
    })[0];
    expect(result).toMatchObject({
      action: "provider_retry",
      recovery: "reconcile",
      runId: "run:format",
    });
    if (result?.action === "provider_retry") {
      expect(result.message).toContain("Reconcile the interrupted turn");
    }
  });

  it("uses reconciliation, never blind replay, after provider progress", () => {
    const result = plan({
      row: session({
        lastRun: {
          runId: "run:2", status: "error", error: "503 overloaded", providerStarted: true,
          endedAt: new Date(now - 120_000).toISOString(),
        },
      }),
    })[0];
    expect(result).toMatchObject({ action: "provider_retry", recovery: "reconcile" });
    if (result?.action === "provider_retry") {
      expect(result.message).toContain("Reconcile the interrupted turn");
      expect(result.message).toContain("never repeat an unverified write");
      expect(result.message.match(/# Factory identity contract/g)).toHaveLength(1);
      expect(result.message.match(/## If genuinely blocked/g)).toHaveLength(1);
      expect(result.message).not.toContain("## Delivery role attribution");
    }
  });

  it("persists one episode for the run and keeps its backoff across reads", () => {
    const first = plan({})[0];
    if (first?.action !== "provider_retry") throw new Error("expected provider retry");
    const record: ProviderRecoveryRecord = {
      id: first.recordId,
      workspaceId: "alpha",
      ticketId: "ob-1",
      ticketRevision: "ticket:1",
      sessionKey: first.sessionKey,
      role: "primary",
      runId: "run:1",
      failureClass: "provider_overload",
      recovery: "replay",
      observedAt: new Date(now - 120_000).toISOString(),
      nextRetryAt: new Date(now + 30_000).toISOString(),
      accepted: [],
      conflicts: 0,
    };
    expect(plan({ records: new Map([[record.id, record]]) })[0]).toMatchObject({
      action: "pending",
      providerFailure: true,
      record,
      reason: expect.stringContaining("backoff"),
    });
  });

  it("charges accepted retries separately and escalates after the bounded final wait", () => {
    const first = plan({})[0];
    if (first?.action !== "provider_retry") throw new Error("expected provider retry");
    let record: ProviderRecoveryRecord = {
      id: first.recordId,
      workspaceId: "alpha",
      ticketId: "ob-1",
      ticketRevision: "ticket:1",
      sessionKey: first.sessionKey,
      role: "primary",
      runId: "run:1",
      failureClass: "provider_overload",
      recovery: "replay",
      observedAt: new Date(now - 86_400_000).toISOString(),
      nextRetryAt: new Date(now).toISOString(),
      accepted: [],
      conflicts: 0,
    };
    for (let attempt = 1; attempt <= PROVIDER_RECOVERY_MAX_ATTEMPTS; attempt += 1) {
      record = recordAcceptedProviderRetry(record, {
        id: `receipt:${attempt}`,
        sentAt: new Date(now - (PROVIDER_RECOVERY_MAX_ATTEMPTS - attempt)).toISOString(),
      }, now - 60_000);
    }
    const waiting = plan({ records: new Map([[record.id, record]]) })[0];
    expect(waiting).toMatchObject({ action: "pending", reason: expect.stringContaining("final provider retry") });
    const mature = { ...record, nextRetryAt: new Date(now - 1).toISOString() };
    expect(plan({ records: new Map([[mature.id, mature]]) })[0]).toMatchObject({
      action: "provider_escalate",
      recordId: mature.id,
    });
  });

  it("treats a new run as a new episode without inheriting attempts", () => {
    const old = plan({})[0];
    if (old?.action !== "provider_retry") throw new Error("expected provider retry");
    const spent: ProviderRecoveryRecord = {
      id: old.recordId, workspaceId: "alpha", ticketId: "ob-1", ticketRevision: "ticket:1",
      sessionKey: old.sessionKey, role: "primary", runId: "run:1",
      failureClass: "provider_overload", recovery: "replay",
      observedAt: new Date(now - 1000).toISOString(), nextRetryAt: new Date(now - 1000).toISOString(),
      accepted: Array.from({ length: PROVIDER_RECOVERY_MAX_ATTEMPTS }, (_, index) => ({
        id: `old:${index}`, sentAt: new Date(now - 1000).toISOString(),
      })), conflicts: 0,
    };
    const current = plan({
      row: session({ lastRun: {
        runId: "run:2", status: "error", error: "503 overloaded", providerStarted: false,
        endedAt: new Date(now - 120_000).toISOString(),
      } }),
      records: new Map([[spent.id, spent]]),
    })[0];
    expect(current).toMatchObject({ action: "provider_retry", runId: "run:2", attempt: 1 });
  });

  it("adds bounded jitter and becomes hourly after the finite sequence", () => {
    const first = providerRetryDelayMs(0, "episode-a");
    expect(first).toBeGreaterThanOrEqual(54_000);
    expect(first).toBeLessThanOrEqual(66_000);
    const second = providerRetryDelayMs(1, "episode-a");
    expect(second).toBeGreaterThanOrEqual(108_000);
    expect(second).toBeLessThanOrEqual(132_000);
    const hourly = providerRetryDelayMs(100, "episode-a");
    expect(hourly).toBeGreaterThanOrEqual(3_240_000);
    expect(hourly).toBeLessThanOrEqual(3_960_000);
  });

  it("restores provider recovery receipts without retaining provider payloads", () => {
    const state = readPersistedState({
      version: 1,
      token: "scheduler:test",
      intent: null,
      tracked: [],
      reservations: [],
      providerRecoveryRecords: [{
        id: "alpha#ob-1#session#run:1",
        workspaceId: "alpha",
        ticketId: "ob-1",
        ticketRevision: "ticket:1",
        sessionKey: "session",
        role: "primary",
        runId: "run:1",
        failureClass: "provider_overload",
        recovery: "replay",
        observedAt: new Date(now - 60_000).toISOString(),
        nextRetryAt: new Date(now + 60_000).toISOString(),
        accepted: [{ id: "receipt:1", sentAt: new Date(now).toISOString() }],
        conflicts: 0,
        error: "secret provider payload must not be part of the record",
      }],
      updatedAt: new Date(now).toISOString(),
    });
    expect(state?.providerRecoveryRecords).toEqual([expect.objectContaining({
      id: "alpha#ob-1#session#run:1",
      accepted: [{ id: "receipt:1", sentAt: new Date(now).toISOString() }],
    })]);
    expect(JSON.stringify(state?.providerRecoveryRecords)).not.toContain("secret provider payload");
  });
});
