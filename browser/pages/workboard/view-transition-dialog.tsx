/** @jsxImportSource @solidjs/web */
import { For, Show } from "solid-js";
import { Dialog } from "../../components/host-components.tsx";
import { icons } from "../../components/icons.tsx";
import { t } from "../../i18n/index.ts";
import { executeChoice } from "../../lib/workboard/transitions.ts";
import type { FactoryTransitionDialog } from "../../lib/workboard/types.ts";
import { cardAgentLabel } from "./agent-filter.ts";
import { confirmTransitionChoice } from "./view-card-actions.tsx";
import { factoryViewState, formatStatusLabel, type FactoryProps } from "./view-helpers.tsx";

/**
 * The one confirmation a registered manual transition asks before any write.
 * It renders the plan the coordinator resolved; it never decides on its own
 * which workflow a choice runs.
 */
export function TransitionDialog(props: { factory: FactoryProps }) {
  const state = factoryViewState(() => props.factory);
  return (
    <Show when={state().transitionDialog} keyed>
      {(dialog) => <TransitionDialogContent factory={props.factory} dialog={dialog} />}
    </Show>
  );
}

function TransitionDialogContent(props: { factory: FactoryProps; dialog: FactoryTransitionDialog }) {
  const state = factoryViewState(() => props.factory);
  const dialog = () => {
    void props.factory.revision;
    return props.dialog;
  };
  const plan = () => dialog().plan;
  const execute = () => executeChoice(plan());
  const running = () => dialog().stage === "running";
  const status = () => formatStatusLabel(dialog().targetStatus);
  const title = () =>
    t(plan().titleKey, { title: dialog().card.title, status: status() });
  const summary = () =>
    t(plan().summaryKey, {
      id: dialog().card.id,
      from: formatStatusLabel(dialog().observedStatus),
      to: status(),
      agent: cardAgentLabel(dialog().card, props.factory.agentsList),
    });
  const close = () => {
    if (running()) {
      return false;
    }
    state().transitionDialog = null;
    props.factory.onRequestUpdate?.();
    return true;
  };
  const choose = (choice: "execute" | "moveOnly") => {
    void confirmTransitionChoice(props.factory, choice);
  };
  const descendants = () => dialog().descendants.records.length;
  return (
    <Dialog
      label={title()}
      description={summary()}
      style="--openclaw-modal-width: 520px; --openclaw-modal-backdrop-filter: none;"
      onCancel={close}
    >
      <div class="factory-bulk-dialog">
        <div class="factory-modal__header">
          <h2>{title()}</h2>
          <button
            class="btn btn--icon factory-modal__close"
            type="button"
            aria-label={t("common.close")}
            disabled={running()}
            onClick={close}
          >
            {icons.x}
          </button>
        </div>
        <Show
          when={!running()}
          fallback={<p>{t("factory.transitionApplying")}</p>}
        >
          <p>{summary()}</p>
          <p>{t(plan().executionBodyKey)}</p>
          {plan().noteKeys.map((key) => (
            <p>{t(key)}</p>
          ))}
          <Show when={descendants() > 0}>
            <p>{t("factory.transitionDescendantsNote")}</p>
          </Show>
          <For each={plan().choices}>
            {(choice) => (
              <p>
                {t(choice.helpKey)}
                {choice.disabledReason ? ` ${choice.disabledReason}` : ""}
              </p>
            )}
          </For>
        </Show>
        <openclaw-modal-actions class="factory-modal__actions">
          <button
            class="btn"
            type="button"
            autofocus
            disabled={running()}
            onClick={close}
          >
            {t("common.cancel")}
          </button>
          <button
            class="btn"
            type="button"
            disabled={running()}
            onClick={() => choose("moveOnly")}
          >
            {t("factory.transitionMoveOnly")}
          </button>
          <Show when={execute()}>
            {(choice) => (
              <button
                class="btn primary"
                type="button"
                disabled={running() || choice().disabled}
                onClick={() => choose("execute")}
              >
                {t(choice().labelKey)}
              </button>
            )}
          </Show>
        </openclaw-modal-actions>
      </div>
    </Dialog>
  );
}
