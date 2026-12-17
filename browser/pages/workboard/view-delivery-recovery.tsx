/** @jsxImportSource @solidjs/web */
import { For, Show, createMemo, createSignal } from "solid-js";
import { icons } from "../../components/icons.tsx";
import { FactoryToast } from "../../components/toast.tsx";
import { t } from "../../i18n/index.ts";
import type { ViewerDeliveryRecoveryResult } from "../../lib/factory/types.ts";
import type {
  DeliveryBlockerView,
  DeliveryRecoveryActionView,
} from "../../lib/workboard/delivery-lifecycle.ts";
import { formatError } from "../../lib/workboard/normalization-utils.ts";
import type { FactoryProps } from "./view-helpers.tsx";
import { DeliveryStatusTooltip } from "./view-delivery-warning.tsx";

type RecoveryEntry = {
  readonly blockerCode: string;
  readonly action: DeliveryRecoveryActionView;
};

type RecoveryOutcome = {
  readonly message: string;
  readonly key: number;
  readonly tone: "info" | "error";
};

/**
 * The actions the readiness read advertises for the blockers that disable a
 * delivery action. Only the prompt and read effects are dispatched here: a
 * navigate or operator action needs a destination or a person, so it stays a
 * disabled, explained control instead of looking like it can act.
 *
 * An accepted request is never evidence: the controls say so, and readiness is
 * re-read afterwards so a resolved blocker disappears from the bar.
 */
export function DeliveryRecoveryActions(input: {
  factory: FactoryProps;
  cardId: string;
  blockers: readonly DeliveryBlockerView[];
  disabled?: boolean;
  onRefresh: () => void | Promise<void>;
}) {
  const [pending, setPending] = createSignal<string | null>(null);
  const [outcome, setOutcome] = createSignal<RecoveryOutcome | null>(null);
  const entries = createMemo<RecoveryEntry[]>(() => {
    const seen = new Set<string>();
    const result: RecoveryEntry[] = [];
    for (const blocker of input.blockers) {
      if (blocker.severity === "informational") continue;
      for (const action of blocker.actions) {
        if (seen.has(action.id)) continue;
        seen.add(action.id);
        result.push({ blockerCode: blocker.code, action });
      }
    }
    return result;
  });
  const presentation = (action: DeliveryRecoveryActionView) => {
    switch (action.id) {
      case "request_verification":
        return [t("factory.ticketAction.check"), t("factory.ticketActionFull.requestVerification")] as const;
      case "request_review":
        return [t("factory.ticketAction.review"), t("factory.ticketActionFull.requestReview")] as const;
      case "request_integration":
        return [t("factory.ticketAction.integrate"), t("factory.ticketActionFull.requestIntegration")] as const;
      case "open_session":
        return [t("factory.ticketAction.continue"), t("factory.ticketActionFull.continueSession")] as const;
      case "recover_source":
        return [t("factory.ticketAction.recover"), t("factory.ticketActionFull.recoverSource")] as const;
      case "retry_readiness":
        return [t("factory.ticketAction.retry"), t("factory.ticketActionFull.retryReadiness")] as const;
      case "open_settings":
        return [t("factory.ticketAction.settings"), t("factory.ticketActionFull.openSettings")] as const;
      case "open_dependency":
        return [t("factory.ticketAction.open"), t("factory.ticketActionFull.openDependency")] as const;
      case "ask_operator":
        return [t("factory.ticketAction.ask"), t("factory.ticketActionFull.askOperator")] as const;
      default:
        return [action.label, action.label] as const;
    }
  };
  const dispatchable = (action: DeliveryRecoveryActionView) =>
    action.effect === "prompt" || action.effect === "read";
  const reason = (action: DeliveryRecoveryActionView): string | null => {
    if (!action.enabled) return action.disabledReason ?? t("factory.deliveryRecoveryUnavailable");
    if (!dispatchable(action)) {
      // The board has no source picker; say what does work instead of sending a
      // request the gateway would refuse.
      return action.id === "recover_source"
        ? t("factory.deliveryRecoverySourceUnavailable")
        : action.description;
    }
    return null;
  };
  const icon = (action: DeliveryRecoveryActionView) =>
    action.effect === "read"
      ? icons.refresh
      : action.target === "source"
        ? icons.gitMerge
        : icons.messageSquare;
  const run = async (entry: RecoveryEntry) => {
    const client = input.factory.client;
    const action = entry.action;
    if (!client || input.disabled || pending() || !dispatchable(action) || !action.enabled) {
      return;
    }
    setPending(action.id);
    try {
      const result = await client.request<ViewerDeliveryRecoveryResult>(
        "factory.cards.deliveryRecover",
        { id: input.cardId, action: action.id, blockerCode: entry.blockerCode },
      );
      setOutcome({
        message:
          result?.outcome === "rejected"
            ? result.feedback?.message || t("factory.deliveryRecoveryRefused")
            : result?.outcome === "running"
              ? t("factory.deliveryRecoveryRunning")
              : t("factory.deliveryRecoverySent"),
        key: Date.now(),
        tone: result?.outcome === "rejected" ? "error" : "info",
      });
      // Accepted is not resolved: re-read so the disabled reason is current.
      await input.onRefresh();
    } catch (error) {
      setOutcome({ message: formatError(error), key: Date.now(), tone: "error" });
    } finally {
      setPending(null);
      input.factory.onRequestUpdate?.();
    }
  };
  return (
    <Show when={entries().length > 0}>
      <span class="factory-delivery-recovery" role="group" aria-label={t("factory.deliveryRecoveryGroup")}>
        <For each={entries()} keyed={(entry) => entry.action.id}>
          {(entry) => {
            const current = entry();
            const action = current.action;
            const [label, accessibleLabel] = presentation(action);
            const disabled = () =>
              Boolean(input.disabled) || pending() !== null || !action.enabled || !dispatchable(action);
            return (
              <span class="factory-delivery-evidence__action">
                <button
                  class="btn factory-delivery-recovery__action"
                  type="button"
                  aria-label={accessibleLabel}
                  aria-busy={pending() === action.id ? "true" : undefined}
                  aria-describedby={`${input.cardId}-${action.id}-recovery-reason`}
                  title={reason(action) ?? accessibleLabel}
                  disabled={disabled()}
                  onClick={() => void run(current)}
                >
                  {pending() === action.id ? icons.hourglass : icon(action)}
                  <span>{pending() === action.id ? t("factory.deliveryActionPending") : label}</span>
                </button>
                <DeliveryStatusTooltip
                  id={`${input.cardId}-${action.id}-recovery-reason`}
                  label={`${accessibleLabel}: ${action.description}`}
                  icon={icons.info}
                  messages={[reason(action) ?? action.description]}
                  show={Boolean(reason(action))}
                />
              </span>
            );
          }}
        </For>
      </span>
      <FactoryToast
        message={outcome()?.message ?? ""}
        key={outcome()?.key ?? 0}
        tone={outcome()?.tone ?? "info"}
      />
    </Show>
  );
}
