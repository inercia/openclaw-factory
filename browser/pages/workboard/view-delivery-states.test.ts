import "../../test/dom.setup.ts";
import { flush } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import {
  createFactoryCard,
  createFactoryTestClient,
} from "../../lib/workboard/test/index-helpers.ts";
import { waitForFast } from "../../test/wait-for.ts";
import { createFactoryView } from "./view.test-support.ts";
import { deliveryOperatorLabel } from "./view-delivery.tsx";
import type { ViewerDeliveryStatus } from "../../lib/factory/types.ts";

const HEAD = "a".repeat(40);

const PULL_REQUEST_URL = "https://github.com/inercia/openclaw-factory/pull/7";

function createObservation(overrides: Record<string, unknown> = {}) {
  return {
    url: PULL_REQUEST_URL,
    number: 7,
    repository: "inercia/openclaw-factory",
    base: "main",
    head: "openclaw/card-pr",
    headSha: "c".repeat(40),
    state: "open",
    isDraft: false,
    mergeable: "MERGEABLE",
    mergeStateStatus: "BLOCKED",
    reviewDecision: null,
    reviews: [],
    threads: [],
    checks: [],
    mergeCommitSha: null,
    observedAt: "2026-12-09T12:00:00Z",
    ...overrides,
  };
}

function labelStatus(overrides: Partial<ViewerDeliveryStatus> = {}): ViewerDeliveryStatus {
  return {
    headSha: HEAD,
    blockers: [],
    diagnostics: [],
    legacy: false,
    ...overrides,
  };
}

function createPolicy(
  reviewRequired: boolean,
  reviewer: "agent" | "human" | "either" | "both" = "agent",
  pullRequest: { merge: "manual" | "automatic"; method: "merge" | "squash" | "rebase" } = {
    merge: "manual",
    method: "merge",
  },
) {
  return {
    status: "initialized" as const,
    policy: {
      integrationMode: "direct_merge" as const,
      pullRequest,
      targetBranch: "main",
      review: { required: reviewRequired, reviewer, independent: false },
      cleanup: { afterIntegration: "manual" as const },
      integration: { execution: "manual" as const, trigger: "explicit" as const },
    },
  };
}

function createRecord(result: "OK" | "FAILED") {
  return {
    sha: HEAD,
    result,
    text: `PROGRESS: CHECK: ${result}: verified`,
    commentId: "comment-1",
    createdAt: "2026-11-26T10:00:00Z",
  };
}

async function renderPanel(
  deliveryStatus: Record<string, unknown>,
  options: {
    reviewRequired?: boolean;
    policy?: boolean;
    status?: "in_progress" | "in_review" | "ready_to_integrate" | "closed";
    evidence?: boolean;
    reviewer?: "agent" | "human" | "either" | "both";
    pullRequestMerge?: "manual" | "automatic";
    pullRequestMethod?: "merge" | "squash" | "rebase";
  } = {},
) {
  const landedEvidence = {
    status: "valid" as const,
    revision: "v1:evidence",
    targetBranch: "main",
    implementationSha: HEAD,
    integration: {
      mode: "direct_merge" as const,
      state: "integrated" as const,
      targetBranch: "main",
      sourceSha: HEAD,
      resultingSha: "b".repeat(40),
    },
  };
  const card = createFactoryCard({
    status: options.status ?? "in_progress",
    ...(options.evidence ? { metadata: { delivery: landedEvidence } } : {}),
  });
  const client = createFactoryTestClient((method) =>
    method === "factory.cards.deliveryStatus"
      ? { headSha: HEAD, targetSha: "b".repeat(40), blockers: [], diagnostics: [], legacy: false, ...deliveryStatus }
      : undefined,
  );
  const { state, container, renderView } = createFactoryView({ client });
  state.cards = [card];
  state.detailCardId = card.id;
  if (options.policy !== false) {
    state.deliveryPolicy = createPolicy(options.reviewRequired === true, options.reviewer, {
      merge: options.pullRequestMerge ?? "manual",
      method: options.pullRequestMethod ?? "merge",
    });
  }
  renderView();
  const panel = await waitForFast(() => {
    const value = container.querySelector<HTMLElement>('[aria-label="Delivery status"]');
    expect(value).not.toBeNull();
    return value!;
  });
  await waitForFast(() => {
    expect(panel.querySelector(".factory-delivery-card__identity")).not.toBeNull();
  });
  return { panel, container, state, renderView };
}

function stateClasses(element: Element | null): string[] {
  return Array.from(element?.classList ?? []);
}

describe("delivery status presentation", () => {
  it.each([
    ["review not started", "in_review", labelStatus(), false],
    ["review running", "in_review", labelStatus(), true],
    ["changes requested", "in_review", labelStatus({ effectiveReview: createRecord("FAILED") }), false],
    ["changes being implemented", "in_progress", labelStatus({ effectiveReview: createRecord("FAILED") }), false],
    ["awaiting re-review", "in_progress", labelStatus({
      pullRequestObservation: { ok: true, revision: "pr:1", observation: createObservation() as never },
      pullRequestFindings: { actionableUnhandledCount: 0, handledCount: 1 },
    }), false],
    ["approved checks pending", "ready_to_integrate", labelStatus({
      pullRequestObservation: { ok: true, revision: "pr:2", observation: createObservation({
        reviewDecision: "APPROVED",
        checks: [{ name: "unit", state: "PENDING", conclusion: null, url: null }],
      }) as never },
    }), false],
    ["merge-ready action required", "ready_to_integrate", labelStatus({
      pullRequestObservation: { ok: true, revision: "pr:3", observation: createObservation({
        reviewDecision: "APPROVED",
        mergeStateStatus: "CLEAN",
        checks: [{ name: "unit", state: "COMPLETED", conclusion: "SUCCESS", url: null }],
      }) as never },
    }), false],
    ["enable auto-merge on the pull request", "ready_to_integrate", labelStatus({
      pullRequestObservation: { ok: true, revision: "pr:auto-disabled", observation: createObservation({
        reviewDecision: "APPROVED",
        mergeStateStatus: "CLEAN",
        checks: [{ name: "unit", state: "COMPLETED", conclusion: "SUCCESS", url: null }],
      }) as never },
    }), false],
    ["auto-merge enabled, waiting for GitHub", "ready_to_integrate", labelStatus({
      pullRequestObservation: { ok: true, revision: "pr:auto-enabled", observation: createObservation({
        reviewDecision: "APPROVED",
        mergeStateStatus: "CLEAN",
        autoMerge: { enabledAt: "2026-12-09T12:00:00Z", mergeMethod: "SQUASH" },
        checks: [{ name: "unit", state: "COMPLETED", conclusion: "SUCCESS", url: null }],
      }) as never },
    }), false],
    ["auto-merge prerequisite blocked", "ready_to_integrate", labelStatus({
      blockers: ["auto_merge_disallowed"],
      pullRequestObservation: { ok: true, revision: "pr:auto-blocked", observation: createObservation({
        reviewDecision: "APPROVED",
        mergeStateStatus: "CLEAN",
        checks: [{ name: "unit", state: "COMPLETED", conclusion: "SUCCESS", url: null }],
      }) as never },
    }), false],
    ["merge in progress or uncertain", "ready_to_integrate", labelStatus({
      pullRequestObservation: { ok: false, kind: "unavailable" },
    }), false],
    ["merged and verified", "closed", labelStatus({
      pullRequestObservation: { ok: true, revision: "pr:4", observation: createObservation({ state: "merged" }) as never },
    }), false],
  ] as const)("maps the operator label to %s", (expected, ticketStatus, delivery, reviewerRunning) => {
    expect(deliveryOperatorLabel({
      ticketStatus,
      delivery,
      reviewerRunning,
      pullRequestMerge: expected.startsWith("auto-merge") || expected.startsWith("enable auto-merge")
        ? "automatic"
        : "manual",
    })).toBe(expected);
  });

  it("renders bound pull request state, checks, findings and polling", async () => {
    const { panel } = await renderPanel({
      publication: {
        publishingSessionKey: "agent:programador:primary",
        requestId: "request-1",
        pullRequestUrl: PULL_REQUEST_URL,
        repositoryId: "github.com/inercia/openclaw-factory",
        sourceSha: HEAD,
        workspacePath: "/tmp/publication",
        boundAt: "2026-12-09T11:00:00Z",
      },
      pullRequestObservation: {
        ok: true,
        revision: "pr:current",
        observation: createObservation({
          isDraft: true,
          reviewDecision: "CHANGES_REQUESTED",
          checks: [
            { name: "types", state: "COMPLETED", conclusion: "SUCCESS", url: null },
            { name: "browser", state: "PENDING", conclusion: null, url: null },
            { name: "lint", state: "COMPLETED", conclusion: "FAILURE", url: null },
          ],
        }),
      },
      pullRequestFindings: { actionableUnhandledCount: 2, handledCount: 1 },
      lastObservedAt: "2026-12-09T12:00:00Z",
      nextPollAt: "2026-12-09T12:05:00Z",
    }, { status: "in_review" });

    const pullRequest = panel.querySelector('[aria-label="Pull request status"]');
    expect(pullRequest?.querySelector("a")?.getAttribute("href")).toBe(PULL_REQUEST_URL);
    expect(pullRequest?.textContent).toContain("changes requested");
    expect(pullRequest?.textContent).toContain("open · draft");
    expect(pullRequest?.textContent).toContain("Review: CHANGES_REQUESTED");
    expect(pullRequest?.textContent).toContain("Merge state: BLOCKED");
    expect(pullRequest?.textContent).toContain("1 passed · 1 pending · 1 failed");
    expect(pullRequest?.textContent).toContain("Failed checks: lint");
    expect(pullRequest?.textContent).toContain("2 actionable · 1 handled");
    expect(pullRequest?.textContent).toContain("Last observation:");
    expect(pullRequest?.textContent).toContain("Next poll:");
  });

  it("renders native automation owners, wait text, block reasons and the Control UI hint", async () => {
    const { panel } = await renderPanel({
      nativeAutomations: {
        autoFix: { state: "enabled", owner: "openclaw" },
        autoMerge: { state: "disabled", owner: "factory" },
        autoArchive: { state: "unknown", owner: "openclaw" },
        lastBlockReasons: {
          autoMerge: "Factory merge deferred: review missing.",
          autoArchive: "Factory retained-session archive blocked: ticket is still open.",
        },
      },
      reconcilerDecision: {
        action: "wait",
        code: "delegated_to_native_auto_fix",
        reason: "OpenClaw auto-fix owns corrections",
      },
    });

    const ownership = panel.querySelector('[aria-label="Native PR automation ownership"]');
    expect(ownership?.textContent).toContain("CorrectionsOpenClaw auto-fix");
    expect(ownership?.textContent).toContain("MergeFactory policy");
    expect(ownership?.textContent).toContain("ArchiveOpenClaw auto-archive (Factory-gated)");
    expect(ownership?.textContent).toContain("Cannot verify native automations; Factory corrections paused");
    expect(ownership?.textContent).toContain("OpenClaw auto-fix owns CI and review-comment corrections; Factory is waiting");
    expect(ownership?.textContent).toContain("Last merge block: Factory merge deferred: review missing");
    expect(ownership?.textContent).toContain("Last archive block: Factory retained-session archive blocked");
    expect(ownership?.textContent).toContain("Details → Pull requests → CI monitoring");
    expect(ownership?.querySelector("button, select, input")).toBeNull();
  });

  it("warns when GitHub auto-merge uses a different method without blocking", async () => {
    const { panel } = await renderPanel({
      publication: {
        publishingSessionKey: "agent:programador:primary",
        requestId: "request-1",
        pullRequestUrl: PULL_REQUEST_URL,
        repositoryId: "github.com/inercia/openclaw-factory",
        sourceSha: HEAD,
        workspacePath: "/tmp/publication",
        boundAt: "2026-12-09T11:00:00Z",
      },
      pullRequestObservation: {
        ok: true,
        revision: "pr:auto-merge",
        observation: createObservation({
          reviewDecision: "APPROVED",
          mergeStateStatus: "CLEAN",
          checks: [{ name: "unit", state: "COMPLETED", conclusion: "SUCCESS", url: null }],
          autoMerge: { enabledAt: "2026-12-09T12:00:00Z", mergeMethod: "SQUASH" },
        }),
      },
    }, { status: "ready_to_integrate", pullRequestMerge: "automatic", pullRequestMethod: "merge" });

    expect(panel.textContent).toContain("auto-merge enabled, waiting for GitHub");
    expect(panel.textContent).toContain("GitHub auto-merge uses squash");
    expect(panel.textContent).toContain("This does not block delivery");
  });

  it("keeps pull-request button labels concise with full accessible names", async () => {
    const card = createFactoryCard({
      status: "ready_to_integrate",
      metadata: {
        delivery: {
          status: "valid",
          revision: "v1:publication",
          targetBranch: "main",
          implementationSha: HEAD,
          publication: {
            publishingSessionKey: "agent:programador:primary",
            requestId: "request-1",
            pullRequestUrl: PULL_REQUEST_URL,
            repositoryId: "github.com/inercia/openclaw-factory",
            sourceSha: HEAD,
            workspacePath: "/tmp/publication",
            boundAt: "2026-12-09T11:00:00Z",
          },
        },
      },
    });
    const client = createFactoryTestClient(() => labelStatus());
    const { state, container, renderView } = createFactoryView({ client });
    state.cards = [card];
    state.detailCardId = card.id;
    state.deliveryPolicy = createPolicy(false);
    renderView();

    for (const [accessible, visible] of [
      ["Ready for review", "Ready"],
      ["Close pull request", "Close"],
      ["Land pull request", "Land"],
    ] as const) {
      const button = await waitForFast(() => {
        const value = container.querySelector<HTMLButtonElement>(`button[aria-label="${accessible}"]`);
        expect(value).not.toBeNull();
        return value!;
      });
      expect(button.textContent?.trim()).toBe(visible);
    }
  });

  it("shows Unknown for a closed ticket without delivery evidence and skips the read", async () => {
    const card = createFactoryCard({
      status: "closed",
      metadata: { delivery: { status: "absent" } },
    });
    const client = createFactoryTestClient({});
    const { state, container, renderView } = createFactoryView({ client });
    state.cards = [card];
    state.detailCardId = card.id;
    state.deliveryPolicy = createPolicy(false);
    renderView();
    await Promise.resolve();

    const panel = container.querySelector<HTMLElement>('[aria-label="Delivery status"]');
    expect(panel).not.toBeNull();
    expect(panel?.textContent).toContain("Unknown");
    expect(panel?.textContent).not.toContain("Delivery status unavailable");
    expect(panel?.querySelector('[aria-label="Reading current delivery status"]')).toBeNull();
    expect(client.request).not.toHaveBeenCalledWith("factory.cards.deliveryStatus", {
      id: card.id,
    });
  });

  it("exposes an icon-only read failure to keyboard users", async () => {
    const card = createFactoryCard({ status: "in_progress" });
    const client = createFactoryTestClient((method) => {
      if (method === "factory.cards.deliveryStatus") throw new Error("Store is unreachable");
      return undefined;
    });
    const { state, container, renderView } = createFactoryView({ client });
    state.cards = [card];
    state.detailCardId = card.id;
    renderView();

    const trigger = await waitForFast(() => {
      const button = container.querySelector<HTMLButtonElement>('[aria-label="Delivery status unavailable"]');
      expect(button).not.toBeNull();
      return button!;
    });
    expect(trigger.textContent).not.toContain("unavailable");
    trigger.focus();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const tooltip = document.getElementById(trigger.getAttribute("aria-describedby")!);
    expect(tooltip?.getAttribute("role")).toBe("tooltip");
    expect(tooltip?.textContent).toContain("Store is unreachable");
  });

  it("renders the delivery panel as a shared overview section", async () => {
    const { panel } = await renderPanel({
      check: createRecord("OK"),
      review: createRecord("OK"),
      integration: {
        mode: "direct_merge",
        state: "integrated",
        sourceSha: HEAD,
        resultingSha: "b".repeat(40),
        targetBranch: "main",
      },
    });

    expect(panel.tagName).toBe("SECTION");
    expect(panel.classList.contains("factory-detail__section")).toBe(true);
    expect(panel.querySelector("h3")).not.toBeNull();
    expect(panel.querySelector(".factory-delivery-evidence__heading h3")).not.toBeNull();
  });

  it("marks an OK check, a FAILED review and pending integration with semantic states", async () => {
    const { panel } = await renderPanel({
      check: createRecord("OK"),
      review: createRecord("FAILED"),
    });

    const checkRow = panel.querySelector(".factory-delivery-card__record");
    expect(stateClasses(checkRow)).toContain("factory-delivery-card__record--ok");
    expect(
      stateClasses(checkRow?.querySelector(".factory-delivery-record__result") ?? null),
    ).toContain("factory-delivery-record__result--ok");

    const reviewRow = panel.querySelectorAll(".factory-delivery-card__record")[1];
    expect(stateClasses(reviewRow ?? null)).toContain("factory-delivery-card__record--failed");
    expect(
      stateClasses(reviewRow?.querySelector(".factory-delivery-record__result") ?? null),
    ).toContain("factory-delivery-record__result--failed");

    const integration = panel.querySelector(".factory-delivery-card__integration");
    expect(stateClasses(integration)).toContain("factory-delivery-card__integration--pending");
    expect(
      stateClasses(integration?.querySelector(".factory-delivery-record__result") ?? null),
    ).toContain("factory-delivery-record__result--pending");
  });

  it("distinguishes a missing required review from a check that is not required", async () => {
    const { panel } = await renderPanel(
      {},
      { reviewRequired: false },
    );

    const [checkRow, reviewRow] = Array.from(
      panel.querySelectorAll(".factory-delivery-card__record"),
    );
    expect(stateClasses(checkRow ?? null)).toContain("factory-delivery-card__record--missing");
    const missingChip = checkRow?.querySelector(".factory-delivery-record__result") ?? null;
    expect(stateClasses(missingChip)).toContain("factory-delivery-record__result--missing");
    expect(missingChip?.textContent).toContain("Missing");

    expect(stateClasses(reviewRow ?? null)).toContain("factory-delivery-card__record--not-required");
    expect(
      stateClasses(reviewRow?.querySelector(".factory-delivery-record__result") ?? null),
    ).toContain("factory-delivery-record__result--not-required");
  });

  it("renders integrated and failed integration states distinctly", async () => {
    const integrated = await renderPanel({
      check: createRecord("OK"),
      integration: {
        mode: "direct_merge",
        state: "integrated",
        sourceSha: HEAD,
        resultingSha: "b".repeat(40),
        targetBranch: "main",
      },
    });
    const integratedRow = integrated.panel.querySelector(".factory-delivery-card__integration");
    expect(stateClasses(integratedRow)).toContain("factory-delivery-card__integration--integrated");
    expect(
      stateClasses(integratedRow?.querySelector(".factory-delivery-record__result") ?? null),
    ).toContain("factory-delivery-record__result--integrated");

    const failed = await renderPanel({
      check: createRecord("OK"),
      integration: {
        mode: "direct_merge",
        state: "failed",
        sourceSha: HEAD,
        targetBranch: "main",
        failure: "merge conflict",
      },
    });
    const failedRow = failed.panel.querySelector(".factory-delivery-card__integration");
    expect(stateClasses(failedRow)).not.toContain("factory-delivery-card__integration--failed");
    const indicator = failed.panel.querySelector<HTMLButtonElement>('button[aria-describedby$="-integration-failure"]');
    expect(indicator).not.toBeNull();
    indicator!.focus();
    expect(failed.panel.querySelector('[role="tooltip"][id$="-integration-failure"]')?.textContent).toContain("merge conflict");
  });

  it("flags an unknown delivery target as a warning instead of plain text", async () => {
    const { panel } = await renderPanel({ check: createRecord("OK") }, { policy: false });
    const target = Array.from(panel.querySelectorAll(".factory-delivery-card__identity > span")).find(
      (element) => element.textContent?.includes("unknown") === true,
    );
    expect(target).toBeDefined();
    expect(stateClasses(target ?? null)).toContain("factory-delivery-target--unknown");
  });

  it("shows agent and human decisions separately and preserves override precedence", async () => {
    const agent = { ...createRecord("FAILED"), commentId: "agent:failed", author: "openclaw-reviewer:writer" };
    const human = {
      ...createRecord("OK"),
      commentId: "human:ok",
      author: "openclaw-operator:operator-1",
      override: true,
      text: "Explicitly approved despite the agent rejection",
    };
    const { panel } = await renderPanel({
      agentReview: agent,
      humanReview: human,
      effectiveReview: human,
      reviewRound: 2,
      reconcilerDecision: {
        action: "transition",
        reason: "the effective review approved the current SHA for staged handoff",
        decisionSource: "human_override",
        targetStatus: "ready_to_integrate",
      },
    }, { reviewRequired: true, status: "in_review", reviewer: "both" });

    expect(panel.textContent).toContain("Agent review");
    expect(panel.textContent).toContain("Human review");
    expect(panel.textContent).toContain("Human override");
    expect(panel.textContent).toContain("Round 2");
    expect(panel.textContent).toContain("Effective decision");
    expect(panel.textContent).toContain("human override");
    expect(panel.textContent).toContain("Reconciler: transition");
    expect(panel.textContent).toContain("approved the current SHA for staged handoff");
  });

  it("reads the exact scheduler reconciler reason onto the current card", async () => {
    const card = createFactoryCard({ status: "in_review", agentId: "writer" });
    const client = createFactoryTestClient(() => ({
      headSha: HEAD, blockers: [], diagnostics: [], legacy: false,
    }));
    const requestGateway = vi.fn(async (method: string) => {
      if (method !== "factory.scheduler.status") throw new Error(`unexpected ${method}`);
      return {
        scheduler: {
          state: "waiting", capacity: 2, tracked: 0, pending: 0, availableSlots: 2,
          heldByOtherInstances: 0, reservations: 0, launches: 0, failures: 0,
          delivery: {
            plans: [], dispatches: 0,
            reconcilerPlans: [{
              ticketId: card.id, episode: "episode:1", action: "wait",
              decision: {
                action: "wait", code: "review_human_pending",
                reason: "agent approved the current SHA; waiting for the configured human review",
              },
            }],
          },
        },
      };
    });
    const { state, container, renderView } = createFactoryView({
      client, requestGateway, workspaceId: "workspace",
    });
    state.workspaceId = "workspace";
    state.cards = [card];
    state.detailCardId = card.id;
    state.deliveryPolicy = createPolicy(true, "both");
    renderView();
    await waitForFast(() => expect(container.textContent).toContain("Reconciler: wait"));
    expect(container.textContent).toContain("waiting for the configured human review");
    expect(requestGateway).toHaveBeenCalledWith("factory.scheduler.status", { workspaceId: "workspace" });
  });

  it("attributes stale review evidence to the matching agent or human source", async () => {
    const { panel } = await renderPanel({
      staleReview: {
        ...createRecord("FAILED"),
        sha: "b".repeat(40),
        author: "openclaw-operator:operator-1",
        commentId: "human:stale",
      },
    }, { reviewRequired: true, status: "in_review", reviewer: "both" });

    const records = Array.from(panel.querySelectorAll(".factory-delivery-card__record"));
    const human = records.find((record) => record.textContent?.includes("Human review"));
    const agent = records.find((record) => record.textContent?.includes("Agent review"));
    expect(human?.textContent).toContain("outdated");
    expect(agent?.textContent).not.toContain("outdated");
  });
});

describe("authenticated review actions", () => {
  it("exposes request and human controls for agent policy without an inert Review action", async () => {
    const card = createFactoryCard({ status: "in_review", agentId: "writer" });
    const client = createFactoryTestClient((method) => {
      if (method === "factory.cards.deliveryStatus") return {
        headSha: HEAD, readinessRevision: "readiness:exact", blockers: [], diagnostics: [], legacy: false,
      };
      return { sessionKey: "agent:reviewer:card-1" };
    });
    const { state, container, renderView } = createFactoryView({
      client,
      canWrite: true,
      deliveryCapabilities: {
        requestReview: true, reviewDecision: true, reviewAgent: true,
        integration: true, evidence: true,
      },
    });
    state.cards = [card];
    state.detailCardId = card.id;
    state.mutationReadiness = "ready";
    state.deliveryPolicy = createPolicy(true, "agent");
    renderView();

    const request = await waitForFast(() => {
      const button = [...container.querySelectorAll<HTMLButtonElement>("button")]
        .find((candidate) => candidate.getAttribute("aria-label") === "Request review");
      expect(button).toBeDefined();
      return button!;
    });
    await waitForFast(() => expect(request.disabled).toBe(false));
    request.click();
    await waitForFast(() => expect(client.request).toHaveBeenCalledWith("factory.cards.requestReview", {
      id: card.id,
    }));
    expect(container.textContent).toContain("Override");
    expect(container.textContent).toContain("Reject");
    const reviewAction = [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.getAttribute("aria-label") === "Review");
    expect(reviewAction?.disabled).toBe(false);
  });

  it("sends the exact guarded human approval payload and labels an override", async () => {
    const card = createFactoryCard({
      status: "in_review",
      agentId: "writer",
      metadata: {
        delivery: {
          status: "valid",
        },
      },
    });
    const client = createFactoryTestClient((method) => {
      if (method === "factory.cards.deliveryStatus") return {
        headSha: HEAD,
        readinessRevision: "readiness:exact",
        agentReview: { ...createRecord("FAILED"), commentId: "agent:failed" },
        blockers: [], diagnostics: [], legacy: false,
      };
      return undefined;
    });
    const { state, container, renderView } = createFactoryView({
      client,
      canWrite: true,
      deliveryCapabilities: {
        requestReview: true, reviewDecision: true, reviewAgent: true,
        integration: true, evidence: true,
      },
    });
    state.cards = [card];
    state.detailCardId = card.id;
    state.mutationReadiness = "ready";
    state.deliveryPolicy = {
      status: "initialized",
      policy: {
        integrationMode: "direct_merge",
        targetBranch: "main",
        review: { required: true, reviewer: "both", independent: true, maxRounds: 5 },
        cleanup: { afterIntegration: "manual" },
        integration: { execution: "linked_session_prompt", trigger: "automatic", handoff: "staged" },
      },
    };
    renderView();
    const openApprove = await waitForFast(() => {
      const button = [...container.querySelectorAll<HTMLButtonElement>("button")]
        .find((candidate) => candidate.getAttribute("aria-label") === "Approve anyway");
      expect(button).toBeDefined();
      return button!;
    });
    await waitForFast(() => expect(openApprove.disabled).toBe(false));
    openApprove.click();
    flush();
    await waitForFast(() => expect(
      container.querySelector('.factory-delivery-card__review textarea'),
    ).not.toBeNull());
    const notes = container.querySelector<HTMLTextAreaElement>(".factory-delivery-card__review textarea")!;
    notes.value = "Ship with the documented operator override";
    notes.dispatchEvent(new InputEvent("input", { bubbles: true }));
    flush();
    const approve = [...document.querySelectorAll<HTMLButtonElement>("button")]
      .filter((button) => button.getAttribute("aria-label") === "Approve anyway")
      .at(-1)!;
    await waitForFast(() => expect(approve.disabled).toBe(false));
    approve.click();
    await waitForFast(() => expect(client.request).toHaveBeenCalledWith("factory.cards.reviewDecision", {
      id: card.id,
      expectedSha: HEAD,
      expectedStatus: "in_review",
      expectedReadinessRevision: "readiness:exact",
      result: "OK",
      text: "Ship with the documented operator override",
    }));
  });

  it("allows an ordinary approval without notes and requires a rejection reason", async () => {
    const card = createFactoryCard({ status: "in_review", agentId: "writer" });
    const client = createFactoryTestClient((method) => {
      if (method === "factory.cards.deliveryStatus") return {
        headSha: HEAD,
        readinessRevision: "readiness:ordinary",
        agentReview: { ...createRecord("OK"), commentId: "agent:ok", author: "openclaw-reviewer:writer" },
        blockers: [], diagnostics: [], legacy: false,
      };
      if (method === "factory.cards.reviewDecision") {
        return { result: "OK", notification: { state: "sent" } };
      }
      return undefined;
    });
    const { state, container, renderView } = createFactoryView({
      client,
      canWrite: true,
      deliveryCapabilities: {
        requestReview: true, reviewDecision: true, reviewAgent: true,
        integration: true, evidence: true,
      },
    });
    state.cards = [card];
    state.detailCardId = card.id;
    state.mutationReadiness = "ready";
    state.deliveryPolicy = createPolicy(true, "agent");
    renderView();

    const openApprove = await waitForFast(() => {
      const button = [...container.querySelectorAll<HTMLButtonElement>("button")]
        .find((candidate) => candidate.getAttribute("aria-label") === "Approve revision");
      expect(button?.disabled).toBe(false);
      return button!;
    });
    openApprove.click();
    flush();
    const approve = await waitForFast(() => {
      const buttons = [...container.querySelectorAll<HTMLButtonElement>("button")]
        .filter((candidate) => candidate.getAttribute("aria-label") === "Approve revision");
      expect(buttons.at(-1)?.disabled).toBe(false);
      return buttons.at(-1)!;
    });
    approve.click();
    await waitForFast(() => expect(client.request).toHaveBeenCalledWith("factory.cards.reviewDecision", {
      id: card.id,
      expectedSha: HEAD,
      expectedStatus: "in_review",
      expectedReadinessRevision: "readiness:ordinary",
      result: "OK",
      text: "",
    }));
    await waitForFast(() => expect(container.textContent)
      .toContain("Decision accepted. The retained primary session was notified."));

    const openReject = [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find((candidate) => candidate.getAttribute("aria-label") === "Reject revision")!;
    openReject.click();
    flush();
    const dialogReject = await waitForFast(() => [...container.querySelectorAll<HTMLButtonElement>("button")]
      .filter((candidate) => candidate.getAttribute("aria-label") === "Reject revision").at(-1)!);
    expect(dialogReject.disabled).toBe(true);
    const reason = container.querySelector<HTMLTextAreaElement>(".factory-delivery-card__review textarea")!;
    reason.value = "The transport contract is incomplete";
    reason.dispatchEvent(new InputEvent("input", { bubbles: true }));
    flush();
    await waitForFast(() => expect(dialogReject.disabled).toBe(false));
    dialogReject.click();
    await waitForFast(() => expect(client.request).toHaveBeenCalledWith("factory.cards.reviewDecision", {
      id: card.id,
      expectedSha: HEAD,
      expectedStatus: "in_review",
      expectedReadinessRevision: "readiness:ordinary",
      result: "FAILED",
      text: "The transport contract is incomplete",
    }));
  });

  it.each([
    ["pending", "notification is running"],
    ["failed", "notification needs recovery"],
  ] as const)("reports a %s primary-session notification as recoverable UI state", async (stateName, message) => {
    const card = createFactoryCard({ status: "in_review", agentId: "writer" });
    const client = createFactoryTestClient((method) => {
      if (method === "factory.cards.deliveryStatus") return {
        headSha: HEAD, readinessRevision: "readiness:notification", blockers: [], diagnostics: [], legacy: false,
        agentReview: { ...createRecord("OK"), commentId: "agent:ok" },
      };
      if (method === "factory.cards.reviewDecision") return {
        result: "OK",
        notification: stateName === "failed"
          ? { state: stateName, error: "retained_primary_active: The session is active" }
          : { state: stateName },
      };
      return undefined;
    });
    const { state, container, renderView } = createFactoryView({
      client,
      canWrite: true,
      deliveryCapabilities: {
        requestReview: true, reviewDecision: true, reviewAgent: true,
        integration: true, evidence: true,
      },
    });
    state.cards = [card];
    state.detailCardId = card.id;
    state.mutationReadiness = "ready";
    state.deliveryPolicy = createPolicy(true, "agent");
    renderView();
    const open = await waitForFast(() => {
      const button = [...container.querySelectorAll<HTMLButtonElement>("button")]
        .find((candidate) => candidate.getAttribute("aria-label") === "Approve revision");
      expect(button?.disabled).toBe(false);
      return button!;
    });
    open.click();
    flush();
    const approve = await waitForFast(() => [...container.querySelectorAll<HTMLButtonElement>("button")]
      .filter((candidate) => candidate.getAttribute("aria-label") === "Approve revision").at(-1)!);
    approve.click();
    await waitForFast(() => expect(container.textContent).toContain(message));
    if (stateName === "failed") {
      expect(container.textContent).toContain("Retry");
    }
  });

  it.each([
    [{ headSha: "abc", readinessRevision: "readiness:stale" }, "40-character current source SHA"],
    [{ headSha: HEAD }, "readiness revision is unavailable"],
  ] as const)("disables decisions with an exact stale-read reason", async (read, reason) => {
    const card = createFactoryCard({ status: "in_review", agentId: "writer" });
    const client = createFactoryTestClient((method) => method === "factory.cards.deliveryStatus"
      ? { blockers: [], diagnostics: [], legacy: false, ...read }
      : undefined);
    const { state, container, renderView } = createFactoryView({
      client,
      canWrite: true,
      deliveryCapabilities: {
        requestReview: true, reviewDecision: true, reviewAgent: true,
        integration: true, evidence: true,
      },
    });
    state.cards = [card];
    state.detailCardId = card.id;
    state.mutationReadiness = "ready";
    state.deliveryPolicy = createPolicy(true, "both");
    renderView();

    const buttons = await waitForFast(() => {
      const approve = [...container.querySelectorAll<HTMLButtonElement>("button")]
        .find((candidate) => candidate.getAttribute("aria-label") === "Approve anyway");
      const reject = [...container.querySelectorAll<HTMLButtonElement>("button")]
        .find((candidate) => candidate.getAttribute("aria-label") === "Reject revision");
      expect(approve).toBeDefined();
      expect(reject).toBeDefined();
      return [approve!, reject!];
    });
    await waitForFast(() => {
      expect(buttons.every((button) => button.disabled)).toBe(true);
      expect(buttons[0]!.title).toContain(reason);
      expect(buttons[1]!.title).toContain(reason);
    });
  });

  it("disables operator actions and names an ambiguous retained session link", async () => {
    const card = createFactoryCard({ status: "in_review", agentId: "writer" });
    const client = createFactoryTestClient((method) => method === "factory.cards.deliveryStatus"
      ? { headSha: HEAD, readinessRevision: "readiness:exact", blockers: [], diagnostics: [], legacy: false }
      : undefined);
    const { state, container, renderView } = createFactoryView({
      client,
      canWrite: true,
      sessionResolution: { key: "reserved", status: "ambiguous" },
      deliveryCapabilities: {
        requestReview: true, reviewDecision: true, reviewAgent: true,
        integration: true, evidence: true,
      },
    });
    state.cards = [card];
    state.detailCardId = card.id;
    state.mutationReadiness = "ready";
    state.deliveryPolicy = createPolicy(true, "agent");
    renderView();

    const approve = await waitForFast(() => {
      const button = [...container.querySelectorAll<HTMLButtonElement>("button")]
        .find((candidate) => candidate.getAttribute("aria-label") === "Approve anyway");
      expect(button).toBeDefined();
      return button!;
    });
    await waitForFast(() => {
      expect(approve.disabled).toBe(true);
      expect(approve.title).toContain("retained primary-session link is ambiguous");
    });
  });

  it("offers an active reviewer session and disables decisions on a read-only board", async () => {
    const card = createFactoryCard({
      status: "in_review",
      agentId: "writer",
      metadata: { delivery: {
        status: "valid",
        roleSessions: [{ role: "reviewer", sessionKey: "agent:reviewer:review-1", agentId: "reviewer" }],
      } },
    });
    const open = vi.fn();
    const client = createFactoryTestClient(() => ({
      headSha: HEAD, readinessRevision: "readiness:exact", blockers: [], diagnostics: [], legacy: false,
    }));
    const { state, container, renderView } = createFactoryView({
      client,
      canWrite: false,
      onOpenSession: open,
      sessions: [{ key: "agent:reviewer:review-1", status: "running" } as never],
      deliveryCapabilities: {
        requestReview: true, reviewDecision: true, reviewAgent: true,
        integration: true, evidence: true,
      },
    });
    state.cards = [card];
    state.detailCardId = card.id;
    state.deliveryPolicy = {
      status: "initialized",
      policy: {
        integrationMode: "direct_merge", targetBranch: "main",
        review: { required: true, reviewer: "both", independent: true, maxRounds: 5 },
        cleanup: { afterIntegration: "manual" },
        integration: { execution: "linked_session_prompt", trigger: "automatic" },
      },
    };
    renderView();
    const sessionButton = await waitForFast(() => {
      const button = [...container.querySelectorAll<HTMLButtonElement>("button")]
        .find((candidate) => candidate.getAttribute("aria-label") === "Open reviewer session");
      expect(button).not.toBeUndefined();
      return button!;
    });
    sessionButton.click();
    expect(open).toHaveBeenCalledWith({ sessionKey: "agent:reviewer:review-1" });
    expect(container.textContent).toContain("Reviewer session active");
    expect(container.querySelector<HTMLButtonElement>("button.btn.primary")?.disabled).toBe(true);
  });
});


describe("already-landed delivery presentation", () => {
  const landed = {
    mode: "direct_merge",
    state: "integrated",
    targetBranch: "main",
    sourceSha: HEAD,
    resultingSha: "b".repeat(40),
  };

  it("replaces Pending and Integrate with the delivered target", async () => {
    const { panel } = await renderPanel(
      { check: createRecord("OK"), blockers: ["nothing_to_integrate"], integration: landed },
      { status: "ready_to_integrate" },
    );
    expect(panel.textContent).toContain("Already in main");
    expect(panel.textContent).not.toContain("Pending");
    expect(panel.textContent).not.toContain("Integrate");
    expect([...panel.querySelectorAll("button")]
      .some((button) => button.textContent?.trim() === "Check")).toBe(false);
  });

  it("requests verification only while the current CHECK is missing", async () => {
    const { panel } = await renderPanel(
      { blockers: ["nothing_to_integrate"], integration: landed },
      { status: "ready_to_integrate" },
    );
    expect(panel.textContent).toContain("Already in main");
    expect([...panel.querySelectorAll("button")]
      .some((button) => button.textContent?.trim() === "Check")).toBe(true);
  });

  it("keeps integration controls while the source still needs work", async () => {
    const { panel } = await renderPanel(
      { check: createRecord("OK"), blockers: [] },
      { status: "ready_to_integrate" },
    );
    expect(panel.textContent).not.toContain("Already in main");
    expect(panel.textContent).toContain("Pending");
    expect(panel.textContent).toContain("Integrate");
  });

  it("retains the indicator on a closed ticket with recorded evidence only", async () => {
    const card = createFactoryCard({
      status: "closed",
      metadata: {
        delivery: {
          status: "valid",
          revision: "v1:evidence",
          targetBranch: "main",
          implementationSha: HEAD,
          integration: landed,
        },
      },
    });
    const client = createFactoryTestClient((method) => {
      if (method === "factory.cards.deliveryStatus") throw new Error("worktree unavailable");
      return undefined;
    });
    const { state, container, renderView } = createFactoryView({ client });
    state.cards = [card];
    state.detailCardId = card.id;
    state.deliveryPolicy = createPolicy(false);
    renderView();
    const panel = await waitForFast(() => {
      const value = container.querySelector<HTMLElement>('[aria-label="Delivery status"]');
      expect(value).not.toBeNull();
      return value!;
    });
    await waitForFast(() => expect(panel.textContent).toContain("Already in main"));
    expect(panel.textContent).toContain(HEAD.slice(0, 12));
    expect(panel.textContent).toContain("Target: main");
  });
});
