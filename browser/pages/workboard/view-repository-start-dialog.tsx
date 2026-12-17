/** @jsxImportSource @solidjs/web */
import { Show } from "solid-js";
import { Dialog } from "../../components/host-components.tsx";
import { icons } from "../../components/icons.tsx";
import { t } from "../../i18n/index.ts";
import {
  assignFactoryStartRepository,
  startRepositoryDecision,
} from "../../lib/workboard/execution.ts";
import { factoryMutationContext, factoryViewState, type FactoryProps } from "./view-helpers.tsx";
import { RepositoryPicker } from "./view-repository-picker.tsx";
import type { FactoryCard, FactoryRepositoryStartDialog } from "../../lib/workboard/types.ts";

export const repositoryStartDialogId = "factory-repository-start-dialog";

export function startWithRepositoryPrompt(
  props: FactoryProps,
  card: FactoryCard,
  start: (card: FactoryCard) => Promise<string | null>,
  finish: (sessionKey: string) => void,
): boolean {
  const decision = startRepositoryDecision(card);
  if (!decision) return false;
  const state = factoryViewState(() => props)();
  if (state.repositoryStartDialog) {
    queueMicrotask(() => document.getElementById(repositoryStartDialogId)?.focus());
    return true;
  }
  state.repositoryStartDialog = {
    card,
    allowAgentDefault: decision === "optional",
    writable: props.canWrite === true,
    repository: "",
    useAgentDefault: false,
    worktreeMode: "managed",
    stage: "confirm",
    error: null,
    start,
    finish,
  };
  props.onRequestUpdate?.();
  return true;
}

export function RepositoryStartDialog(props: { factory: FactoryProps }) {
  const state = factoryViewState(() => props.factory);
  return (
    <Show when={state().repositoryStartDialog} keyed>
      {(dialog) => <RepositoryStartDialogContent factory={props.factory} dialog={dialog} />}
    </Show>
  );
}

function RepositoryStartDialogContent(props: {
  factory: FactoryProps;
  dialog: FactoryRepositoryStartDialog;
}) {
  const state = factoryViewState(() => props.factory);
  const dialog = () => state().repositoryStartDialog ?? props.dialog;
  const busy = () => dialog().stage === "running";
  const close = () => {
    if (busy()) return false;
    state().repositoryStartDialog = null;
    props.factory.onRequestUpdate?.();
    return true;
  };
  const confirm = async () => {
    const current = dialog();
    if (current.stage !== "confirm" || !current.writable) return;
    const repository = current.useAgentDefault ? "" : current.repository.trim();
    if (!current.useAgentDefault && !repository) {
      current.error = t("factory.repositoryStartRequired");
      props.factory.onRequestUpdate?.();
      return;
    }
    current.stage = "running";
    current.error = null;
    props.factory.onRequestUpdate?.();
    const assigned = await assignFactoryStartRepository({
      ...factoryMutationContext(props.factory),
      card: current.card,
      ...(repository ? { repository } : {}),
      worktreeMode: current.useAgentDefault ? "none" : current.worktreeMode,
    });
    if (!assigned) {
      const active = state().repositoryStartDialog;
      if (active) {
        active.stage = "confirm";
        active.error = state().error ?? t("factory.repositoryAssignmentFailed");
      }
      props.factory.onRequestUpdate?.();
      return;
    }
    const active = state().repositoryStartDialog;
    if (active) active.card = assigned;
    const sessionKey = await current.start(assigned);
    if (sessionKey) {
      state().repositoryStartDialog = null;
      current.finish(sessionKey);
      props.factory.onRequestUpdate?.();
      return;
    }
    const retained = state().repositoryStartDialog;
    if (retained) {
      retained.stage = "confirm";
      retained.error = state().error ?? t("factory.startFailed");
    }
    props.factory.onRequestUpdate?.();
  };
  return (
    <Dialog
      label={t("factory.repositoryStartTitle", { id: props.dialog.card.id, title: props.dialog.card.title })}
      description={t("factory.repositoryStartHelp")}
      style="--openclaw-modal-width: 560px; --openclaw-modal-backdrop-filter: none;"
      onCancel={close}
    >
      <form
        id={repositoryStartDialogId}
        class="factory-bulk-dialog factory-repository-start"
        tabindex="-1"
        onSubmit={(event) => {
          event.preventDefault();
          void confirm();
        }}
      >
        <div class="factory-modal__header">
          <div>
            <h2>{t("factory.repositoryStartTitle", { id: dialog().card.id, title: dialog().card.title })}</h2>
            <p>{t("factory.repositoryStartHelp")}</p>
          </div>
          <button
            class="btn btn--icon factory-modal__close"
            type="button"
            aria-label={t("common.cancel")}
            disabled={busy()}
            onClick={close}
          >
            {icons.x}
          </button>
        </div>
        <Show
          when={dialog().writable}
          fallback={
            <p class="factory-field-help">
              {t("factory.repositoryStartReadOnly")} {`bd update ${dialog().card.id} --set-metadata factory.repo=...`}
            </p>
          }
        >
          <Show when={dialog().allowAgentDefault}>
            <div class="factory-field factory-field--inline">
              <label>
                <input
                  type="radio"
                  name="factory-repository-start-choice"
                  checked={!dialog().useAgentDefault}
                  disabled={busy()}
                  onChange={() => {
                    dialog().useAgentDefault = false;
                    dialog().error = null;
                    props.factory.onRequestUpdate?.();
                  }}
                />
                <span>{t("factory.repositoryStartChoose")}</span>
              </label>
              <label>
                <input
                  type="radio"
                  name="factory-repository-start-choice"
                  checked={dialog().useAgentDefault}
                  disabled={busy()}
                  onChange={() => {
                    dialog().useAgentDefault = true;
                    dialog().error = null;
                    props.factory.onRequestUpdate?.();
                  }}
                />
                <span>{t("factory.repositoryStartAgentDefault")}</span>
              </label>
            </div>
          </Show>
          <Show when={!dialog().useAgentDefault}>
            <div class="factory-field">
              <span>{t("factory.fieldRepository")}</span>
              <RepositoryPicker
                workspaceId={state().workspaceId}
                value={dialog().repository}
                request={props.factory.requestGateway}
                disabled={busy()}
                onChange={(repository) => {
                  dialog().repository = repository;
                  dialog().error = null;
                  props.factory.onRequestUpdate?.();
                }}
              />
            </div>
            <label class="factory-field">
              <span>{t("factory.fieldWorktreeMode")}</span>
              <select
                class="settings-input"
                value={dialog().worktreeMode}
                disabled={busy()}
                onChange={(event) => {
                  dialog().worktreeMode = event.currentTarget.value === "none" ? "none" : "managed";
                  props.factory.onRequestUpdate?.();
                }}
              >
                <option value="managed">{t("factory.worktreeModeManaged")}</option>
                <option value="none">{t("factory.worktreeModeNone")}</option>
              </select>
            </label>
          </Show>
        </Show>
        <Show when={dialog().error}>{(error) => <p class="factory-repository-picker__error" role="alert">{error()}</p>}</Show>
        <openclaw-modal-actions class="factory-modal__actions">
          <button class="btn" type="button" disabled={busy()} onClick={close} autofocus>
            {t("common.cancel")}
          </button>
          <Show when={dialog().writable}>
            <button class="btn primary" type="submit" disabled={busy()}>
              {busy() ? t("factory.repositoryStartAssigning") : t("factory.repositoryStartAssign")}
            </button>
          </Show>
        </openclaw-modal-actions>
      </form>
    </Dialog>
  );
}
