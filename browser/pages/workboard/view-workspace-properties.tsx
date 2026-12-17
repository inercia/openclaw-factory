/** @jsxImportSource @solidjs/web */
import { Show, createEffect, createSignal } from "solid-js";
import { t } from "../../i18n/index.ts";
import { updateFactoryCardProperties } from "../../lib/workboard/mutations.ts";
import { getFactoryState } from "../../lib/workboard/runtime.ts";
import type { FactoryCard } from "../../lib/workboard/types.ts";
import { RepositoryPicker } from "./view-repository-picker.tsx";
import { factoryMutationContext, type FactoryProps } from "./view-helpers.tsx";
import { classifyFactoryCardExecution } from "../../lib/workboard/execution-mode.ts";

type WorktreeMode = "managed" | "none";

export function WorktreeModeControl(props: {
  readonly value: WorktreeMode | undefined;
  readonly disabled?: boolean;
  readonly allowUnset?: boolean;
  readonly title?: string;
  readonly onChange: (value: WorktreeMode) => void;
}) {
  let input: HTMLInputElement | undefined;
  createEffect(
    () => Boolean(props.allowUnset && props.value === undefined),
    (indeterminate) => {
      if (input) input.indeterminate = indeterminate;
    },
  );
  return (
    <label class="factory-worktree-mode-control" title={props.title}>
      <input
        type="checkbox"
        role="switch"
        aria-label={t("factory.fieldWorktreeMode")}
        checked={props.value === "managed"}
        disabled={props.disabled}
        ref={(element) => {
          input = element;
          element.indeterminate = Boolean(props.allowUnset && props.value === undefined);
        }}
        onChange={(event) =>
          props.onChange(event.currentTarget.checked ? "managed" : "none")
        }
      />
      <span>
        {props.value === "managed"
          ? t("factory.worktreeModeManaged")
          : props.value === "none"
            ? t("factory.worktreeModeNone")
            : t("factory.valueUnset")}
      </span>
    </label>
  );
}

export function DetailWorkspaceProperties(props: {
  readonly factory: FactoryProps;
  readonly card: FactoryCard;
  readonly writable: boolean;
  readonly live: boolean;
  readonly busy: boolean;
}) {
  const canonicalRepository = () => props.card.metadata?.tickets?.repository ?? "";
  const mode = () => props.card.metadata?.tickets?.worktreeMode;
  const noCheckout = () => {
    const classification = classifyFactoryCardExecution(props.card);
    return classification?.ok === true && classification.mode === "no-checkout";
  };
  const [repository, setRepository] = createSignal(canonicalRepository());
  const [saving, setSaving] = createSignal(false);
  const changed = () => repository().trim() !== canonicalRepository().trim();
  const disabled = () =>
    props.busy ||
    props.live ||
    saving() ||
    !props.factory.connected ||
    !props.factory.client;
  const reason = () => (props.live ? t("factory.workspacePropertyLiveSession") : undefined);

  createEffect(
    () => `${props.card.id}:${canonicalRepository()}`,
    () => {
      if (!changed()) setRepository(canonicalRepository());
    },
  );

  const saveRepository = async () => {
    if (!props.writable || disabled() || !changed()) return;
    setSaving(true);
    try {
      await updateFactoryCardProperties({
        ...factoryMutationContext(props.factory),
        card: props.card,
        patch: { repository: repository().trim() },
      });
    } finally {
      setSaving(false);
    }
  };

  const saveMode = async (worktreeMode: WorktreeMode) => {
    if (!props.writable || disabled() || worktreeMode === mode()) return;
    setSaving(true);
    try {
      await updateFactoryCardProperties({
        ...factoryMutationContext(props.factory),
        card: props.card,
        patch: { worktreeMode },
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <div class="factory-detail__row factory-detail__workspace-row">
        <span>{t("factory.fieldRepository")}</span>
        <Show
          when={props.writable}
          fallback={<strong>{canonicalRepository() || t("factory.valueUnset")}</strong>}
        >
          <div class="factory-detail__workspace-editor">
            <RepositoryPicker
              {...{
                workspaceId: getFactoryState(props.factory.host).workspaceId,
                value: repository(),
                request: props.factory.requestGateway,
                disabled: disabled(),
                autoSelectBoardRepository: false,
                onChange: setRepository,
                onSubmit: () => void saveRepository(),
              }}
            />
            <button
              type="button"
              class="btn factory-detail__workspace-save"
              disabled={disabled() || !changed()}
              title={reason()}
              onClick={() => void saveRepository()}
            >
              {t("factory.repositoryApply")}
            </button>
          </div>
        </Show>
      </div>
      <div class="factory-detail__row factory-detail__workspace-row">
        <span>{t("factory.fieldWorktreeMode")}</span>
        <Show
          when={props.writable && !noCheckout()}
          fallback={
            <strong>
              {noCheckout()
                ? t("factory.noCheckoutBadge")
                : mode() === "managed"
                ? t("factory.worktreeModeManaged")
                : mode() === "none"
                  ? t("factory.worktreeModeNone")
                  : t("factory.valueUnset")}
            </strong>
          }
        >
          <WorktreeModeControl
            {...{
              value: mode(),
              disabled: disabled(),
              allowUnset: !mode(),
              title: reason(),
              onChange: (value) => void saveMode(value),
            }}
          />
        </Show>
      </div>
      <Show when={props.writable && reason()}>
        {(message) => <p class="factory-detail__workspace-reason" role="status">{message()}</p>}
      </Show>
    </>
  );
}
