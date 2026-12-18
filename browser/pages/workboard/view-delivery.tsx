/** @jsxImportSource @solidjs/web */
import { Show, createEffect, createMemo, createSignal } from "solid-js";
import type {
  ViewerDeliveryStatus,
} from "../../lib/factory/types.ts";
import { icons } from "../../components/icons.tsx";
import { t } from "../../i18n/index.ts";
import { refreshFactory } from "../../lib/workboard/loading.ts";
import { notifyFactory } from "../../lib/workboard/runtime.ts";
import type { FactoryCard } from "../../lib/workboard/types.ts";
import { formatError } from "../../lib/workboard/normalization-utils.ts";
import { canMutate, factoryViewState, type FactoryProps } from "./view-helpers.tsx";
import { dispatchStagedIntegration, stagedIntegrationBlock } from "./view-card-actions.tsx";
import { retryFactoryBusy } from "../../lib/factory/busy-retry.ts";
import {
  canIntegrateDelivery,
  canRecordHumanReview,
  deliveryLanding,
  explainIntegrationBlock,
  integrationFailure,
  shouldShowDeliveryEvidence,
} from "../../lib/workboard/delivery-lifecycle.ts";
import { DeliveryActionWarning, DeliveryStatusTooltip, deliveryWarningMessages } from "./view-delivery-warning.tsx";
import { FactoryToast } from "../../components/toast.tsx";
import { Dialog } from "../../components/host-components.tsx";
import { readSchedulerStatus } from "../../lib/factory/scheduler-service-client.ts";

const FULL_SHA = /^[0-9a-f]{40}$/i;

type HumanReviewNotificationState = "pending" | "sent" | "failed";

type HumanReviewResponse = {
  readonly result?: "OK" | "FAILED";
  readonly notification?: {
    readonly state?: HumanReviewNotificationState;
    readonly error?: string;
  };
};

export type DeliveryOperatorLabel =
  | "review not started"
  | "review running"
  | "changes requested"
  | "changes being implemented"
  | "awaiting re-review"
  | "approved checks pending"
  | "merge-ready action required"
  | "auto-merge prerequisite blocked"
  | "enable auto-merge on the pull request"
  | "auto-merge enabled, waiting for GitHub"
  | "merge in progress or uncertain"
  | "merged and verified";

type ViewerPullRequest = Extract<
  ViewerDeliveryStatus["pullRequestObservation"],
  { ok: true }
>["observation"];

function checkSummary(observation: ViewerPullRequest) {
  const passed = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
  const failed = new Set(["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE"]);
  return observation.checks.reduce((summary, check) => {
    const conclusion = check.conclusion?.toUpperCase() ?? "";
    if (passed.has(conclusion)) summary.passed += 1;
    else if (failed.has(conclusion) || check.state.toUpperCase() === "ERROR") {
      summary.failed += 1;
      summary.failedNames.push(check.name);
    } else summary.pending += 1;
    return summary;
  }, { passed: 0, pending: 0, failed: 0, failedNames: [] as string[] });
}

export function deliveryOperatorLabel(input: {
  readonly ticketStatus: string;
  readonly delivery: ViewerDeliveryStatus;
  readonly reviewerRunning?: boolean;
  readonly pullRequestMerge?: "manual" | "automatic";
}): DeliveryOperatorLabel {
  const { delivery, ticketStatus, reviewerRunning, pullRequestMerge = "manual" } = input;
  const result = delivery.pullRequestObservation;
  const observation = result?.ok === true ? result.observation : undefined;
  if (observation?.state === "merged" || delivery.integration?.state === "integrated") {
    return "merged and verified";
  }
  if ((delivery.pullRequestFindings?.actionableUnhandledCount ?? 0) > 0) {
    return ticketStatus === "in_progress" ? "changes being implemented" : "changes requested";
  }
  if (delivery.effectiveReview?.result === "FAILED" || delivery.review?.result === "FAILED") {
    return ticketStatus === "in_progress" ? "changes being implemented" : "changes requested";
  }
  if ((delivery.pullRequestFindings?.handledCount ?? 0) > 0 &&
      observation?.reviewDecision?.toUpperCase() !== "APPROVED") {
    return "awaiting re-review";
  }
  if (observation?.reviewDecision?.toUpperCase() === "APPROVED") {
    const checks = checkSummary(observation);
    if (checks.pending > 0 || checks.failed > 0) return "approved checks pending";
    if (observation.mergeStateStatus.toUpperCase() === "CLEAN") {
      if (pullRequestMerge === "automatic") {
        if (delivery.blockers?.some((blocker) =>
          blocker === "auto_merge_disallowed" || blocker === "target_branch_unprotected")) {
          return "auto-merge prerequisite blocked";
        }
        return observation.autoMerge
          ? "auto-merge enabled, waiting for GitHub"
          : "enable auto-merge on the pull request";
      }
      return "merge-ready action required";
    }
    return "merge in progress or uncertain";
  }
  if (result?.ok === false || observation?.state === "closed" || observation?.autoMerge ||
      (delivery.publication && (ticketStatus === "ready_to_integrate" ||
        delivery.integration?.state === "pending"))) {
    return "merge in progress or uncertain";
  }
  if (ticketStatus === "in_review" && reviewerRunning) return "review running";
  if (ticketStatus === "in_progress" && delivery.effectiveReview?.result === "OK") {
    return "awaiting re-review";
  }
  return "review not started";
}

function CopyableSha(props: { value: string }) {
  const [copied, setCopied] = createSignal(false);
  if (!props.value) return null;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(props.value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // The visible code remains selectable when clipboard access is denied.
    }
  };
  return (
    <button class="factory-delivery-card__sha" type="button" onClick={() => void copy()} title="Copy commit SHA">
      <code>{props.value.slice(0, 12)}</code> <span>{copied() ? "Copied" : "Copy"}</span>
    </button>
  );
}

function RecordState(input: {
  label: string;
  record?: ViewerDeliveryStatus["check"];
  /** Newest record naming another commit, shown instead of a bare "Missing". */
  stale?: ViewerDeliveryStatus["check"];
  staleKey?: string;
  sourceSha?: string;
  required?: boolean;
  legacy?: boolean;
  round?: number;
  pendingLabel?: string;
}) {
  const staleText = () => input.staleKey && input.stale && input.sourceSha
    ? t(input.staleKey, {
        record: input.stale.sha.slice(0, 7),
        source: input.sourceSha.slice(0, 7),
      })
    : "";
  const stateClass = () => input.record
    ? input.record.result.toLowerCase()
    : input.stale
      ? "stale"
      : input.required === false ? "not-required" : "missing";
  return (
    <div class={`factory-delivery-card__record factory-delivery-card__record--${stateClass()}`}>
      <strong>{input.label}</strong>
      <Show when={!input.record && input.stale}>
        <span class="factory-chip factory-delivery-record__result factory-delivery-record__result--stale">
          {t("factory.deliveryRecordOutdated")}
        </span>
        <span class="factory-delivery-card__stale-reason">{staleText()}</span>
      </Show>
      <Show
        when={input.record}
        fallback={<Show when={!input.stale}><span class={`factory-chip factory-delivery-record__result factory-delivery-record__result--${input.required === false ? "not-required" : "missing"}`}>{input.required === false ? "− " : "✕ "}{input.required === false ? t("factory.deliveryNotRequired") : t("factory.deliveryMissing")}</span></Show>}
      >
        {(record) => (
          <>
            <span class={`factory-chip factory-delivery-record__result factory-delivery-record__result--${record().result.toLowerCase()}`}>
              {record().result === "OK" ? "✓ " : "✕ "}{record().result}
            </span>
            <Show when={input.legacy}><span class="factory-chip">Legacy</span></Show>
            <Show when={record().override === true}><span class="factory-chip factory-delivery-record__override">Human override</span></Show>
            <CopyableSha value={record().sha} />
            <span class="factory-delivery-card__record-time">
              {record().createdAt ? new Date(record().createdAt).toLocaleString() : "Legacy metadata"}
            </span>
            <span class="factory-delivery-card__record-actor">
              {record().author ?? "Verified record"}
              <Show when={input.round !== undefined}> · Round {input.round}</Show>
            </span>
            <p>{record().text}</p>
          </>
        )}
      </Show>
      <Show when={!input.record && !input.stale && input.pendingLabel && input.required !== false}>
        <span class="factory-delivery-card__record-pending">{input.pendingLabel}</span>
      </Show>
    </div>
  );
}

function PullRequestOverview(input: {
  readonly delivery: ViewerDeliveryStatus;
  readonly ticketStatus: string;
  readonly reviewerRunning: boolean;
  readonly pullRequestMerge: "manual" | "automatic";
  readonly pullRequestMethod: "merge" | "squash" | "rebase";
}) {
  const result = () => input.delivery.pullRequestObservation;
  const observation = () => {
    const current = result();
    return current?.ok === true ? current.observation : undefined;
  };
  const url = () => input.delivery.publication?.pullRequestUrl ??
    input.delivery.integration?.pullRequestUrl ?? observation()?.url;
  const summary = () => observation() ? checkSummary(observation()!) : undefined;
  const label = () => deliveryOperatorLabel({
    ticketStatus: input.ticketStatus,
    delivery: input.delivery,
    reviewerRunning: input.reviewerRunning,
    pullRequestMerge: input.pullRequestMerge,
  });
  const mergeMethodMismatch = () => {
    const method = observation()?.autoMerge?.mergeMethod;
    return method && method.toLowerCase() !== input.pullRequestMethod
      ? `GitHub auto-merge uses ${method.toLowerCase()}, but the delivery policy expects ${input.pullRequestMethod}. This does not block delivery.`
      : undefined;
  };
  if (!url()) {
    return (
      <div class="factory-delivery-card__operator-state" aria-label="Delivery operator state">
        <strong>{label()}</strong>
      </div>
    );
  }
  return (
    <div class="factory-delivery-card__pull-request" aria-label="Pull request status">
      <div class="factory-delivery-card__pull-request-heading">
        <strong>{label()}</strong>
        <a href={url()} target="_blank" rel="noreferrer">Pull request{observation()?.number ? ` #${observation()!.number}` : ""}</a>
        <Show when={observation()} fallback={
          <span class="factory-chip factory-delivery-record__result--pending">Observation unavailable</span>
        }>
          {(pullRequest) => (
            <>
              <CopyableSha value={pullRequest().headSha} />
              <span class="factory-chip">{pullRequest().state}{pullRequest().isDraft ? " · draft" : ""}</span>
            </>
          )}
        </Show>
      </div>
      <Show when={observation()}>
        {(pullRequest) => (
          <div class="factory-delivery-card__pull-request-facts">
            <span>Review: {pullRequest().reviewDecision ?? "not available"}</span>
            <span>Merge state: {pullRequest().mergeStateStatus}</span>
            <span>Checks: {summary()!.passed} passed · {summary()!.pending} pending · {summary()!.failed} failed</span>
            <span>Findings: {input.delivery.pullRequestFindings?.actionableUnhandledCount ?? 0} actionable · {input.delivery.pullRequestFindings?.handledCount ?? 0} handled</span>
          </div>
        )}
      </Show>
      <Show when={summary()?.failedNames.length}>
        <span class="factory-delivery-card__failed-checks">
          Failed checks: {summary()!.failedNames.join(", ")}
        </span>
      </Show>
      <Show when={mergeMethodMismatch()}>
        {(warning) => <span class="factory-delivery-card__merge-warning" role="status">{warning()}</span>}
      </Show>
      <div class="factory-delivery-card__polling">
        <span>Last observation: {input.delivery.lastObservedAt
          ? new Date(input.delivery.lastObservedAt).toLocaleString()
          : "not available"}</span>
        <span>Next poll: {input.delivery.nextPollAt
          ? new Date(input.delivery.nextPollAt).toLocaleString()
          : "not scheduled"}</span>
      </div>
    </div>
  );
}

function NativeAutomationOwnership(input: { readonly delivery: ViewerDeliveryStatus }) {
  const automations = () => input.delivery.nativeAutomations;
  const correctionOwner = () => automations()?.autoFix.owner === "openclaw"
    ? "OpenClaw auto-fix"
    : "Factory";
  const mergeOwner = () => automations()?.autoMerge.owner === "openclaw"
    ? "OpenClaw auto-merge (Factory-gated)"
    : "Factory policy";
  const archiveOwner = () => automations()?.autoArchive.owner === "openclaw"
    ? "OpenClaw auto-archive (Factory-gated)"
    : "Factory";
  const unknown = () => Object.values(automations() ?? {}).some((value) =>
    typeof value === "object" && value !== null && "state" in value && value.state === "unknown"
  );
  const delegated = () => input.delivery.reconcilerDecision?.code === "delegated_to_native_auto_fix";
  if (!automations()) return null;
  return (
    <div class="factory-delivery-card__native-automations" aria-label="Native PR automation ownership">
      <strong>Native PR automation ownership</strong>
      <dl>
        <div><dt>Corrections</dt><dd>{correctionOwner()}</dd></div>
        <div><dt>Merge</dt><dd>{mergeOwner()}</dd></div>
        <div><dt>Archive</dt><dd>{archiveOwner()}</dd></div>
      </dl>
      <Show when={unknown()}>
        <span class="factory-delivery-card__native-warning" role="status">
          Cannot verify native automations; Factory corrections paused.
        </span>
      </Show>
      <Show when={delegated()}>
        <span class="factory-delivery-card__native-wait" role="status">
          {automations()?.autoFix.state === "enabled"
            ? "OpenClaw auto-fix owns CI and review-comment corrections; Factory is waiting."
            : "Factory corrections are paused until native auto-fix ownership can be verified."}
        </span>
      </Show>
      <Show when={automations()?.lastBlockReasons?.autoMerge}>
        {(reason) => <span class="factory-delivery-card__native-block">Last merge block: {reason()}</span>}
      </Show>
      <Show when={automations()?.lastBlockReasons?.autoArchive}>
        {(reason) => <span class="factory-delivery-card__native-block">Last archive block: {reason()}</span>}
      </Show>
      <span class="factory-delivery-card__native-hint">
        For the primary session, manage native automations in Details → Pull requests → CI monitoring.
      </span>
    </div>
  );
}

export function DeliveryEvidencePanel(input: { factory: FactoryProps; card: FactoryCard }) {
  const state = factoryViewState(() => input.factory);
  const policy = () => state().deliveryPolicy;
  const evidence = () => input.card.metadata?.delivery;
  const [delivery, setDelivery] = createSignal<ViewerDeliveryStatus>();
  const [statusError, setStatusError] = createSignal<string | null>(null);
  const [statusRetrying, setStatusRetrying] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [reviewText, setReviewText] = createSignal("");
  const [reviewOutcome, setReviewOutcome] = createSignal<"OK" | "FAILED">();
  const [reviewReceipt, setReviewReceipt] = createSignal<{
    readonly state: HumanReviewNotificationState | "unavailable";
    readonly message: string;
    readonly recoverable: boolean;
    readonly retry?: {
      readonly expectedSha: string;
      readonly expectedReadinessRevision: string;
      readonly result: "OK" | "FAILED";
      readonly text: string;
    };
  }>();
  const [mergeMethod, setMergeMethod] = createSignal<"merge" | "squash" | "rebase">("squash");
  const [integrationPreview, setIntegrationPreview] = createSignal<string>();
  const [integrationSent, setIntegrationSent] = createSignal(0);

  const closedWithoutDeliveryEvidence = () =>
    input.card.status === "closed" && input.card.metadata?.delivery?.status !== "valid";

  const statusFailures = () => deliveryWarningMessages(statusError(), state().deliveryPolicyError);
  const statusIndicator = createMemo(() => {
    if (closedWithoutDeliveryEvidence()) {
      return { icon: "?", label: t("factory.deliveryUnknown"), messages: [t("factory.deliveryUnknownHint")] };
    }
    if (statusFailures().length) {
      return { icon: icons.alertTriangle, label: "Delivery status unavailable", messages: statusFailures() };
    }
    if (statusRetrying() || !delivery()) {
      return { icon: "◷", label: statusRetrying() ? "Delivery status is busy; retrying" : "Reading current delivery status" };
    }
    if (effectiveMode() === "none") return { icon: "−", label: "Delivery not applicable" };
    return null;
  });

  const loadDelivery = async (signal?: AbortSignal) => {
    const client = input.factory.client;
    if (!client || !shouldShowDeliveryEvidence(input.card) || closedWithoutDeliveryEvidence()) return;
    try {
      setStatusError(null);
      const value = await retryFactoryBusy(
        () => client.request<ViewerDeliveryStatus>("factory.cards.deliveryStatus", { id: input.card.id }),
        {
          signal,
          baseDelayMs: 1_000,
          maxDelayMs: 1_000,
          onRetry: () => setStatusRetrying(true),
        },
      );
      if (!value || typeof value.headSha !== "string" || !value.headSha) {
        throw new Error("Delivery status did not include the current source SHA");
      }
      if (signal?.aborted) return;
      let reconcilerDecision: ViewerDeliveryStatus["reconcilerDecision"];
      const workspaceId = input.factory.workspaceId ?? state().workspaceId;
      if (input.factory.requestGateway && workspaceId) {
        try {
          const scheduler = await readSchedulerStatus(input.factory.requestGateway, workspaceId);
          const plan = scheduler.reconcilerPlans.find((entry) => entry.ticketId === input.card.id);
          if (plan) {
            reconcilerDecision = {
              action: plan.action,
              ...(plan.code ? { code: plan.code } : {}),
              reason: plan.reason,
              ...(plan.decisionSource ? { decisionSource: plan.decisionSource } : {}),
            };
          }
        } catch {
          // Scheduler observability is additive; delivery readiness remains authoritative.
        }
      }
      if (signal?.aborted) return;
      setDelivery({ ...value, ...(reconcilerDecision ? { reconcilerDecision } : {}) });
    } catch (error) {
      if (signal?.aborted) return;
      setStatusError(formatError(error));
    } finally {
      if (!signal?.aborted) setStatusRetrying(false);
    }
  };

  const deliveryReadKey = createMemo(() =>
    `${input.card.id}\u0000${input.card.status}\u0000${input.card.updatedAt}\u0000${input.card.metadata?.delivery !== undefined}\u0000${input.factory.revision}`,
  );
  createEffect(
    () => [deliveryReadKey(), input.factory.client, shouldShowDeliveryEvidence(input.card), closedWithoutDeliveryEvidence()] as const,
    () => {
      if (!shouldShowDeliveryEvidence(input.card) || closedWithoutDeliveryEvidence()) {
        setDelivery(undefined);
        setStatusError(null);
        setStatusRetrying(false);
        return;
      }
      const controller = new AbortController();
      void loadDelivery(controller.signal);
      const timer = setInterval(() => void loadDelivery(controller.signal), 60_000);
      timer.unref?.();
      return () => {
        controller.abort();
        clearInterval(timer);
      };
    },
  );
  const loadIntegrationPreview = async (signal?: AbortSignal) => {
    const client = input.factory.client;
    if (!client || input.card.status !== "ready_to_integrate") return;
    try {
      const value = await retryFactoryBusy(
        () => client.request("factory.cards.integrationPreview", { id: input.card.id }),
        {
          signal,
          baseDelayMs: 1_000,
          maxDelayMs: 1_000,
          onRetry: () => setStatusRetrying(true),
        },
      );
      if (signal?.aborted) return;
      const record = value as Record<string, unknown> | undefined;
      setIntegrationPreview(typeof record?.blockReason === "string" ? record.blockReason : undefined);
    } catch (error) {
      if (!signal?.aborted) {
        setIntegrationPreview(formatError(error));
      }
    } finally {
      if (!signal?.aborted) setStatusRetrying(false);
    }
  };
  createEffect(
    () => [input.factory.client, input.card.status, deliveryReadKey()],
    () => {
      const client = input.factory.client;
      if (!client || input.card.status !== "ready_to_integrate") {
        setIntegrationPreview(undefined);
        return;
      }
      const controller = new AbortController();
      void loadIntegrationPreview(controller.signal);
      const timer = setInterval(() => void loadIntegrationPreview(controller.signal), 60_000);
      timer.unref?.();
      return () => {
        controller.abort();
        clearInterval(timer);
      };
    },
  );

  const effectiveMode = () => {
    const choice = input.card.metadata?.tickets?.integrationChoice;
    if (choice === "merge") return "direct_merge";
    if (choice === "pull_request") return "pull_request";
    if (choice === "none") return "none";
    return policy()?.policy?.integrationMode;
  };
  const integrationBlock = createMemo(() => {
    if (input.card.status !== "ready_to_integrate") return null;
    return state().deliveryPolicyError ?? integrationPreview() ?? canIntegrateDelivery(
      input.card,
      policy(),
      input.factory.deliveryCapabilities,
      delivery(),
    );
  });
  // The Factory snapshot carries these fields; the neutral card contract omits them.
  const storedIntegration = () => evidence()?.integration as ViewerDeliveryStatus["integration"];
  const failure = createMemo(() => {
    const stored = storedIntegration();
    const current = delivery();
    return current?.integration ? integrationFailure(current) : stored?.state === "failed" ? {
      code: stored.failureCode,
      message: stored.failure,
      paths: stored.conflictPaths ?? [],
      recovery: stored.recovery,
    } : undefined;
  });
  const humanReview = () =>
    input.card.status === "in_review" && policy()?.policy?.review.required === true;
  const agentReviewRequired = () => {
    const reviewer = policy()?.policy?.review.reviewer;
    return policy()?.policy?.review.required === true && reviewer !== "human";
  };
  const humanReviewRequired = () => policy()?.policy?.review.required === true;
  const reviewerLinks = createMemo(() =>
    input.card.metadata?.delivery?.roleSessions?.filter((session) => session.role === "reviewer") ?? [],
  );
  const activeReviewer = createMemo(() =>
    reviewerLinks().length === 1 ? reviewerLinks()[0] : undefined,
  );
  const reviewerLinkBlock = () => reviewerLinks().length > 1
    ? "More than one live reviewer session claims this ticket"
    : null;
  const reviewerSession = createMemo(() =>
    input.factory.sessions.find((session) => session.key === activeReviewer()?.sessionKey),
  );
  const effectiveReviewSource = () => {
    const current = delivery();
    if (!current?.effectiveReview) return undefined;
    if (current.humanReview?.commentId === current.effectiveReview.commentId) {
      return current.humanReview.override === true ? "human override" : "human";
    }
    return "agent";
  };
  const needsHumanOverride = () => delivery()?.agentReview?.result !== "OK";
  const staleHumanReview = () =>
    delivery()?.staleReview?.author?.startsWith("openclaw-operator:")
      ? delivery()?.staleReview
      : undefined;
  const staleAgentReview = () =>
    delivery()?.staleReview && !staleHumanReview()
      ? delivery()?.staleReview
      : undefined;
  const evidenceDiagnostics = () => evidence()?.diagnostics ?? [];
  const readDiagnostics = () => delivery()?.diagnostics.map((entry) => entry.message) ?? [];
  const landing = createMemo(() => deliveryLanding(input.card, policy(), delivery()));
  // The no-op readiness code describes a delivered state, not a failed action.
  const readBlockers = () =>
    (delivery()?.blockers ?? []).filter(
      (code) => !(landing().landed && code === "nothing_to_integrate"),
    );
  // Verification can be requested only for the current source and only while
  // its CHECK is missing, stale or failed; a successful CHECK needs no request.
  const showRequestVerification = () => {
    if (input.card.status !== "ready_to_integrate") return false;
    const current = delivery();
    if (!current) return false;
    if (current.requirements?.verification === false) return false;
    return !current.check || current.check.result !== "OK";
  };
  const reviewBlock = createMemo(() => {
    if (!humanReview()) return null;
    const capabilityBlock = canRecordHumanReview(
      input.card,
      policy(),
      input.factory.deliveryCapabilities,
    );
    if (capabilityBlock) return capabilityBlock;
    if (!input.factory.connected) return "The store connection is unavailable";
    if (!input.factory.client) return "The read/write client is unavailable";
    if (!canMutate(input.factory)) return "This operator cannot write to the active store";
    if (statusFailures().length) return statusFailures().join(" · ");
    if (!delivery()) return "Current delivery status has not been read";
    if (delivery()?.ticketStatus && delivery()?.ticketStatus !== "in_review") {
      return "The ticket status changed; re-read before deciding";
    }
    if (!delivery()?.headSha || !FULL_SHA.test(delivery()!.headSha)) {
      return "An exact 40-character current source SHA is unavailable";
    }
    if (!delivery()?.readinessRevision) {
      return "The current readiness revision is unavailable; re-read before deciding";
    }
    if (input.factory.sessionResolution?.status === "ambiguous") {
      return "The retained primary-session link is ambiguous; resolve it before deciding";
    }
    return reviewerLinkBlock();
  });
  const [verification, setVerification] = createSignal<string | null>(null);
  const recoveryDisabled = createMemo(() =>
    busy() || !input.factory.connected || !input.factory.client || !canMutate(input.factory));
  const requestVerification = async () => {
    const client = input.factory.client;
    if (!client || recoveryDisabled()) return;
    setBusy(true);
    state().error = null;
    notifyFactory(input.factory.host);
    try {
      const result = await client.request<{ sha?: string }>(
        "factory.cards.requestVerification",
        { id: input.card.id },
      );
      const sha = typeof result?.sha === "string" && result.sha
        ? result.sha.slice(0, 7)
        : delivery()?.headSha.slice(0, 7) ?? "";
      setVerification(sha);
    } catch (error) {
      state().error = formatError(error);
    } finally {
      setBusy(false);
      notifyFactory(input.factory.host);
      input.factory.onRequestUpdate?.();
    }
  };
  const integrationContext = createMemo(() => {
    const explanation = explainIntegrationBlock({
      card: input.card,
      policy: policy(),
      capabilities: input.factory.deliveryCapabilities,
      readStatus: delivery(),
      blockReason: integrationBlock(),
    });
    return explanation.reason ? t(explanation.reason.key, { ...explanation.reason.params }) : explanation.fallback;
  });
  const recoveryState = () => failure()?.recovery?.state;
  const recoveryInFlight = () => recoveryState() === "requested" || recoveryState() === "running";
  const latestFailure = () => {
    const detail = failure();
    if (!detail || recoveryInFlight() || recoveryState() === "resolved") return [];
    const code = detail.code ?? "";
    return deliveryWarningMessages(
      detail.recovery?.error
        ? t("factory.integrationRecovery_failed")
        : t(`factory.integrationFailure_${["conflict", "dirty_target", "target_changed", "source_missing", "merge_error"].includes(code) ? code : "unknown"}`),
      detail.recovery?.error ?? detail.message,
      detail.recovery?.error ? [] : detail.paths,
    );
  };
  const integrationWarnings = () => deliveryWarningMessages(
    stagedIntegrationBlock(input.factory, input.card),
    integrationContext(),
    evidenceDiagnostics(),
    readDiagnostics(),
    readBlockers(),
  );
  const [transition, setTransition] = createSignal({ key: "", message: "" });
  let previousState: string | undefined;
  let previousTicket: string | undefined;
  createEffect(() => ({ ticket: input.card.id, recovery: recoveryState(), integration: delivery()?.integration?.state }), (current) => {
    const observed = current.recovery ?? current.integration;
    if (!observed) return;
    if (previousTicket === current.ticket && observed === previousState) return;
    const initial = previousTicket !== current.ticket;
    previousTicket = current.ticket;
    previousState = observed;
    if (current.recovery && (!initial || recoveryInFlight())) {
      setTransition({ key: observed, message: t(`factory.integrationRecovery_${current.recovery}`) });
    }
  });

  const run = async (method: string, params: Record<string, unknown>) => {
    const client = input.factory.client;
    if (busy() || !client || statusFailures().length) return undefined;
    setBusy(true);
    state().error = null;
    notifyFactory(input.factory.host);
    try {
      const result = await client.request(method, { id: input.card.id, ...params });
      await loadDelivery();
      // Review writes update the authoritative delivery read above. Refreshing
      // the whole board here would replace this drawer while the operator still
      // needs to inspect a recoverable notification outcome.
      if (method !== "factory.cards.reviewDecision") {
        await refreshFactory({ host: input.factory.host, client, source: "live" });
      }
      return result;
    } catch (error) {
      state().error = formatError(error);
      return undefined;
    } finally {
      setBusy(false);
      notifyFactory(input.factory.host);
      input.factory.onRequestUpdate?.();
    }
  };
  const reviewNotificationReceipt = (
    response: HumanReviewResponse | undefined,
    retry: NonNullable<ReturnType<typeof reviewReceipt>>["retry"],
  ) => {
    const notificationState = response?.notification?.state;
    if (notificationState === "sent") {
      return {
        state: "sent" as const,
        message: "Decision accepted. The retained primary session was notified.",
        recoverable: false,
      };
    }
    if (notificationState === "pending") {
      return {
        state: "pending" as const,
        message: "Decision accepted. Primary-session notification is running.",
        recoverable: false,
      };
    }
    const detail = response?.notification?.error?.trim();
    return {
      state: notificationState === "failed" ? "failed" as const : "unavailable" as const,
      message: detail
        ? `Decision accepted. Primary-session notification needs recovery: ${detail}`
        : "Decision accepted. Primary-session notification state is unavailable and may need recovery.",
      recoverable: true,
      ...(retry ? { retry } : {}),
    };
  };
  const submitReview = async (result: "OK" | "FAILED", retryText?: string) => {
    const head = delivery()?.headSha;
    const text = (retryText ?? reviewText()).trim();
    const readinessRevision = delivery()?.readinessRevision;
    if (!head || !FULL_SHA.test(head) || !readinessRevision || reviewBlock()) return;
    if ((result === "FAILED" || needsHumanOverride()) && !text) return;
    const payload = {
      expectedSha: head,
      expectedStatus: "in_review",
      expectedReadinessRevision: readinessRevision,
      result,
      text,
    } as const;
    const response = await run("factory.cards.reviewDecision", payload);
    if (!response) return;
    setReviewReceipt(reviewNotificationReceipt(response as HumanReviewResponse, payload));
    setReviewOutcome(undefined);
    setReviewText("");
  };
  const retryReviewNotification = async () => {
    const retry = reviewReceipt()?.retry;
    if (!retry) return;
    const response = await run("factory.cards.reviewDecision", retry);
    if (response) setReviewReceipt(reviewNotificationReceipt(response as HumanReviewResponse, retry));
  };
  const requestAgentReview = () => void run("factory.cards.requestReview", {});
  const sendFixes = () => void run("factory.cards.requestChanges", {
    expectedReadinessRevision: delivery()?.readinessRevision,
  });

  if (!shouldShowDeliveryEvidence(input.card)) return null;

  return (
    <section class="factory-detail__section factory-delivery-evidence factory-delivery-card" aria-label="Delivery status" tabindex="-1">
      <div class="factory-delivery-evidence__heading">
        <h3>{t("factory.deliveryStatus")}</h3>
        <Show when={effectiveMode() && policy()?.policy?.targetBranch}>
          <span class="factory-chip">{effectiveMode()?.replaceAll("_", " ")} → {policy()!.policy!.targetBranch}</span>
        </Show>
        <Show when={statusIndicator()}>
          {(indicator) => (
            <DeliveryStatusTooltip
              id={`${input.card.id}-delivery-read-status`}
              label={indicator().label}
              icon={indicator().icon}
              messages={indicator().messages}
              show
            />
          )}
        </Show>
      </div>
      <Show when={!closedWithoutDeliveryEvidence()}>
        <Show when={delivery()}>
          {(current) => (
            <>
              <div class="factory-delivery-card__identity">
                <strong>{t("factory.deliveryCurrentSource")}</strong>
                <CopyableSha value={current().headSha} />
                <span class={!policy()?.policy?.targetBranch ? "factory-delivery-target--unknown" : undefined}>{!policy()?.policy?.targetBranch ? "⚠ " : ""}{t("factory.deliveryTarget", { branch: policy()?.policy?.targetBranch ?? "unknown" })}</span>
              </div>
              <PullRequestOverview
                delivery={current()}
                ticketStatus={input.card.status}
                reviewerRunning={reviewerSession()?.status === "running"}
                pullRequestMerge={policy()?.policy?.pullRequest?.merge ?? "manual"}
                pullRequestMethod={policy()?.policy?.pullRequest?.method ?? "merge"}
              />
              <NativeAutomationOwnership delivery={current()} />
              <div class="factory-delivery-card__records">
                <RecordState
                  label={t("factory.deliveryCheck")}
                  record={current().check}
                  stale={current().staleCheck}
                  staleKey="factory.deliveryStaleCheck"
                  sourceSha={current().headSha}
                  required
                  legacy={current().legacy}
                />
                <Show when={agentReviewRequired()}>
                  <RecordState
                    label="Agent review"
                    record={current().agentReview}
                    stale={staleAgentReview()}
                    staleKey="factory.deliveryStaleReview"
                    sourceSha={current().headSha}
                    required
                    round={current().reviewRound}
                    pendingLabel={activeReviewer() ? "Reviewer pending" : "No agent decision yet"}
                  />
                </Show>
                <Show when={humanReviewRequired()}>
                  <RecordState
                    label="Human review"
                    record={current().humanReview}
                    stale={staleHumanReview()}
                    staleKey="factory.deliveryStaleReview"
                    sourceSha={current().headSha}
                    required
                    round={current().reviewRound}
                    pendingLabel="Awaiting an authenticated operator decision"
                  />
                </Show>
                <Show when={!policy()?.policy?.review.required}>
                  <RecordState
                    label={t("factory.deliveryReview")}
                    record={current().review}
                    stale={current().staleReview}
                    staleKey="factory.deliveryStaleReview"
                    sourceSha={current().headSha}
                    required={false}
                  />
                </Show>
                <Show when={effectiveReviewSource()}>
                  <div class={`factory-delivery-card__effective factory-delivery-card__effective--${current().effectiveReview?.result.toLowerCase()}`}>
                    <strong>Effective decision</strong>
                    <span>{current().effectiveReview?.result} · {effectiveReviewSource()}</span>
                    <Show when={current().effectiveReview?.result === "FAILED"}><p>{current().effectiveReview?.text}</p></Show>
                  </div>
                </Show>
                <Show when={current().reconcilerDecision}>
                  {(decision) => (
                    <div class="factory-delivery-card__reconciler">
                      <strong>Reconciler: {decision().action}</strong>
                      <span>{decision().reason}</span>
                    </div>
                  )}
                </Show>
              </div>
              <Show when={!landing().landed}>
                <div class={`factory-delivery-card__integration factory-delivery-card__integration--${current().integration?.state === "integrated" ? "integrated" : "pending"}`}>
                  <strong>{t("factory.deliveryIntegration")}</strong>
                  <Show when={current().integration} fallback={<span class="factory-chip factory-delivery-record__result factory-delivery-record__result--pending">◷ {t("factory.deliveryPending")}</span>}>
                    {(integration) => (
                      <>
                        <Show when={integration().state !== "failed" || recoveryInFlight()}>
                          <span class={`factory-chip factory-delivery-record__result factory-delivery-record__result--${integration().state === "integrated" ? "integrated" : "pending"}`}>
                            {t(integration().state === "integrated" ? "factory.integrationVerified" : "factory.deliveryPending")}
                          </span>
                        </Show>
                        <Show when={integration().resultingSha}>
                          <CopyableSha value={integration().resultingSha!} />
                        </Show>
                        <Show when={integration().pullRequestUrl}>
                          <a href={integration().pullRequestUrl} target="_blank" rel="noreferrer">Pull request</a>
                        </Show>
                      </>
                    )}
                  </Show>
                </div>
              </Show>
            </>
          )}
        </Show>
      </Show>

      <Show when={landing().landed && landing().targetBranch}>
        <div class="factory-delivery-card__integration factory-delivery-card__integration--integrated">
          <strong>{t("factory.deliveryIntegration")}</strong>
          <span class="factory-chip factory-delivery-record__result factory-delivery-record__result--integrated">
            ✓ {t("factory.deliveryAlreadyIn", { target: landing().targetBranch! })}
          </span>
          <Show when={!delivery()}>
            <CopyableSha value={landing().sourceSha!} />
            <span>{t("factory.deliveryTarget", { branch: landing().targetBranch! })}</span>
          </Show>
        </div>
      </Show>

      <Show when={input.card.status === "in_review"}>
        <div class="factory-delivery-card__review-actions">
          <Show when={agentReviewRequired()}>
            <Show
              when={activeReviewer()}
              fallback={
                <button class="btn" type="button"
                  disabled={busy() || !input.factory.connected || !canMutate(input.factory) ||
                    !input.factory.deliveryCapabilities?.requestReview ||
                    !input.factory.deliveryCapabilities?.reviewAgent || Boolean(delivery()?.agentReview) ||
                    Boolean(reviewerLinkBlock())}
                  title={reviewerLinkBlock() ?? (!input.factory.deliveryCapabilities?.reviewAgent
                    ? "No authorized agent reviewer is available"
                    : t("factory.ticketActionFull.requestReview"))}
                  aria-label={t("factory.ticketActionFull.requestReview")}
                  onClick={requestAgentReview}
                >{t("factory.ticketAction.review")}</button>
              }
            >
              <button class="btn" type="button"
                disabled={!input.factory.onOpenSession || Boolean(reviewerLinkBlock())}
                title={reviewerLinkBlock() ?? t("factory.ticketActionFull.openReviewerSession")}
                aria-label={t("factory.ticketActionFull.openReviewerSession")}
                onClick={() => input.factory.onOpenSession?.({ sessionKey: activeReviewer()!.sessionKey })}
              >{t("factory.ticketAction.session")}</button>
              <span class="factory-chip factory-delivery-record__result--pending">
                {reviewerSession() ? "Reviewer session active" : "Reviewer session linked; state unavailable"}
              </span>
            </Show>
          </Show>
          <Show when={agentReviewRequired() && !input.factory.deliveryCapabilities?.reviewAgent && !activeReviewer()}>
            <span class="factory-scope-warning">No authorized agent reviewer is available for this policy.</span>
          </Show>
          <Show when={reviewerLinkBlock()}>
            {(message) => <span class="factory-scope-warning">{message()}</span>}
          </Show>
          <Show when={delivery()?.effectiveReview?.result === "FAILED"}>
            <button class="btn" type="button"
              disabled={busy() || !canMutate(input.factory) || !delivery()?.readinessRevision}
              aria-label={t("factory.ticketActionFull.sendFixes")}
              title={t("factory.ticketActionFull.sendFixes")}
              onClick={sendFixes}
            >{t("factory.ticketAction.rework")}</button>
          </Show>
        </div>
      </Show>

      <Show when={humanReview()}>
        <div class="factory-delivery-evidence__action factory-delivery-card__review-buttons">
          <button class="btn primary" type="button"
            disabled={busy() || Boolean(reviewBlock())}
            aria-description={reviewBlock() ?? undefined}
            aria-label={t(needsHumanOverride() ? "factory.ticketActionFull.approveAnyway" : "factory.ticketActionFull.approveRevision")}
            aria-haspopup="dialog"
            title={reviewBlock() ?? t(needsHumanOverride() ? "factory.ticketActionFull.approveAnyway" : "factory.ticketActionFull.approveRevision")}
            onClick={() => setReviewOutcome("OK")}
          >
            {t(needsHumanOverride() ? "factory.ticketAction.override" : "factory.ticketAction.approve")}
          </button>
          <button class="btn danger" type="button"
            disabled={busy() || Boolean(reviewBlock())}
            aria-description={reviewBlock() ?? undefined}
            aria-label={t("factory.ticketActionFull.rejectRevision")}
            aria-haspopup="dialog"
            title={reviewBlock() ?? t("factory.ticketActionFull.rejectRevision")}
            onClick={() => setReviewOutcome("FAILED")}
          >{t("factory.ticketAction.reject")}</button>
          <DeliveryActionWarning
            id={`${input.card.id}-review-delivery-warning`}
            action="Authenticated review decision"
            messages={deliveryWarningMessages(
              evidenceDiagnostics(),
              readDiagnostics(),
              readBlockers(),
              reviewBlock(),
            )}
          />
        </div>
      </Show>

      <Show when={reviewOutcome() && delivery()}>
        <Dialog
          label={t(reviewOutcome() === "FAILED" ? "factory.ticketActionFull.rejectRevision" : needsHumanOverride() ? "factory.ticketActionFull.approveAnyway" : "factory.ticketActionFull.approveRevision")}
          description="Record an authenticated operator decision for the exact source revision shown below."
          className="factory-completion-dialog"
          onCancel={() => setReviewOutcome(undefined)}
        >
          <form class="factory-delivery-card__review" onSubmit={(event) => {
            event.preventDefault();
            const outcome = reviewOutcome();
            if (outcome) void submitReview(outcome);
          }}>
            <div>
              <strong>Current source SHA</strong>
              <p><code>{delivery()?.headSha}</code></p>
              <p>{reviewOutcome() === "FAILED"
                ? "Rejected reviews require a reason."
                : needsHumanOverride()
                  ? "This approval overrides a missing, pending, or failed agent review and requires a rationale."
                  : "Notes are optional for an ordinary approval."}</p>
            </div>
            <label class="factory-delivery-card__review-text">
              {t("factory.deliveryReviewNotes")}
              <textarea
                rows="4"
                value={reviewText()}
                required={reviewOutcome() === "FAILED" || needsHumanOverride()}
                onInput={(event) => setReviewText(event.currentTarget.value)}
              />
            </label>
            <Show when={reviewOutcome() === "FAILED"}>
              <button type="button" class="btn"
                aria-label={t("factory.ticketActionFull.requestDesist")}
                title={t("factory.ticketActionFull.requestDesist")}
                onClick={() => setReviewText("Please desist and do not continue this work.")}
              >{t("factory.ticketAction.desist")}</button>
            </Show>
            <div class="factory-delivery-card__review-buttons">
              <button type="button" class="btn" onClick={() => setReviewOutcome(undefined)}>
                {t("common.cancel")}
              </button>
              <button
                type="submit"
                class={`btn ${reviewOutcome() === "FAILED" ? "danger" : "primary"}`}
                aria-label={t(reviewOutcome() === "FAILED" ? "factory.ticketActionFull.rejectRevision" : needsHumanOverride() ? "factory.ticketActionFull.approveAnyway" : "factory.ticketActionFull.approveRevision")}
                disabled={busy() || Boolean(reviewBlock()) ||
                  ((reviewOutcome() === "FAILED" || needsHumanOverride()) && !reviewText().trim())}
              >
                {busy() ? "Posting…" : t(reviewOutcome() === "FAILED" ? "factory.ticketAction.reject" : needsHumanOverride() ? "factory.ticketAction.override" : "factory.ticketAction.approve")}
              </button>
            </div>
          </form>
        </Dialog>
      </Show>

      <Show when={reviewReceipt()}>
        {(receipt) => (
          <div class="factory-delivery-card__review-receipt" role={receipt().recoverable ? "alert" : "status"}>
            <span>{receipt().message}</span>
            <Show when={receipt().retry}>
              <button class="btn" type="button" disabled={busy() || Boolean(reviewBlock())}
                aria-label={t("factory.ticketActionFull.retryNotification")}
                title={t("factory.ticketActionFull.retryNotification")}
                onClick={() => void retryReviewNotification()}
              >{t("factory.ticketAction.retry")}</button>
            </Show>
          </div>
        )}
      </Show>

      <div class="factory-delivery-evidence__actions">
        <Show when={input.card.status === "ready_to_integrate"}>
          <Show when={effectiveMode() !== "none" && !landing().landed}>
            <div class="factory-delivery-evidence__action">
              <button class="btn primary" type="button"
                aria-disabled={busy() || Boolean(stagedIntegrationBlock(input.factory, input.card)) ? "true" : undefined}
                aria-description={integrationWarnings().join(". ") || undefined}
                title={integrationWarnings().join(". ") || undefined}
                onClick={async () => {
                  if (busy() || stagedIntegrationBlock(input.factory, input.card)) return;
                  if (await dispatchStagedIntegration(input.factory, input.card)) {
                    setIntegrationSent((count) => count + 1);
                  }
                }}
              >{icons.check}<span>{t("factory.integrateCard")}</span></button>
            </div>
          </Show>
          <Show when={showRequestVerification()}>
            <button class="btn" type="button"
              disabled={busy() || recoveryDisabled()}
              onClick={() => void requestVerification()}
            >{t("factory.deliveryRequestVerification")}</button>
            <Show when={verification()}>
              {(sha) => (
                <span class="factory-delivery-evidence__sent" role="status">
                  {t("factory.deliveryVerificationSent", { source: sha() })}
                </span>
              )}
            </Show>
          </Show>
          <Show when={evidence()?.publication && !landing().landed}>
            <label>
              <span>Merge method</span>
              <select aria-label="Merge method" value={mergeMethod()} disabled={busy()} onChange={(event) => setMergeMethod(event.currentTarget.value as "merge" | "squash" | "rebase")}>
                <option value="merge">Merge commit</option>
                <option value="squash">Squash</option>
                <option value="rebase">Rebase</option>
              </select>
            </label>
            <button class="btn" type="button" aria-label={t("factory.ticketActionFull.readyForReview")} title={t("factory.ticketActionFull.readyForReview")} disabled={busy() || Boolean(integrationBlock())} onClick={() => void run("factory.cards.land", { action: "ready" })}>{t("factory.ticketAction.ready")}</button>
            <button class="btn" type="button" aria-label={t("factory.ticketActionFull.closePullRequest")} title={t("factory.ticketActionFull.closePullRequest")} disabled={busy() || Boolean(integrationBlock())} onClick={() => void run("factory.cards.land", { action: "close" })}>{t("factory.ticketAction.close")}</button>
            <button class="btn primary" type="button" aria-label={t("factory.ticketActionFull.landPullRequest")} title={t("factory.ticketActionFull.landPullRequest")} disabled={busy() || Boolean(integrationBlock())} onClick={() => void run("factory.cards.land", { action: "merge", mergeMethod: mergeMethod() })}>{t("factory.ticketAction.land")}</button>
          </Show>
        </Show>
      </div>
      <DeliveryStatusTooltip id={`${input.card.id}-integration-failure`}
        label={t("factory.integrationFailure_unknown")} icon={icons.alertTriangle}
        messages={latestFailure()} show={Boolean(latestFailure().length)}
      />
      <FactoryToast message={integrationSent() ? t("factory.integrationRequestSent") : ""} key={integrationSent()} />
      <FactoryToast message={transition().message} key={transition().key} />
    </section>
  );
}
