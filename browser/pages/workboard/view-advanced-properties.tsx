/** @jsxImportSource @solidjs/web */
import { Show, createEffect, createSignal } from "solid-js";
import { t } from "../../i18n/index.ts";
import { updateFactoryCardProperties } from "../../lib/workboard/mutations.ts";
import type { FactoryCard } from "../../lib/workboard/types.ts";
import { DeliveryRequirementEditor } from "./view-delivery-requirements.tsx";
import { DetailWorkspaceProperties } from "./view-workspace-properties.tsx";
import { factoryMutationContext, type FactoryProps } from "./view-helpers.tsx";

type AdvancedTextField = "workdir" | "worktreeBaseRef" | "worktreeName";
type AdvancedTextPatch = Partial<Record<AdvancedTextField, string>>;

function AdvancedTextProperty(props: {
  readonly factory: FactoryProps;
  readonly card: FactoryCard;
  readonly field: AdvancedTextField;
  readonly label: string;
  readonly placeholder: string;
  readonly value: string;
  readonly writable: boolean;
  readonly disabled: boolean;
  readonly reason?: string;
}) {
  const [draft, setDraft] = createSignal(props.value);
  const [saving, setSaving] = createSignal(false);
  const changed = () => draft().trim() !== props.value.trim();
  const disabled = () => props.disabled || saving();

  createEffect(
    () => `${props.card.id}:${props.field}:${props.value}`,
    () => {
      if (!changed()) setDraft(props.value);
    },
  );

  const save = async () => {
    if (!props.writable || disabled() || !changed()) return;
    setSaving(true);
    try {
      const patch: AdvancedTextPatch = { [props.field]: draft().trim() };
      await updateFactoryCardProperties({
        ...factoryMutationContext(props.factory),
        card: props.card,
        patch,
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div class="factory-detail__row factory-detail__advanced-row">
      <span>{props.label}</span>
      <Show
        when={props.writable}
        fallback={<strong>{props.value || t("factory.valueUnset")}</strong>}
      >
        <div class="factory-detail__advanced-editor">
          <input
            class="settings-input"
            type="text"
            value={draft()}
            placeholder={props.placeholder}
            aria-label={props.label}
            disabled={disabled()}
            onInput={(event) => setDraft(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void save();
              }
            }}
          />
          <button
            type="button"
            class="btn factory-detail__advanced-save"
            disabled={disabled() || !changed()}
            title={props.reason}
            onClick={() => void save()}
          >
            {t("factory.repositoryApply")}
          </button>
        </div>
      </Show>
    </div>
  );
}

export function DetailAdvancedProperties(props: {
  readonly factory: FactoryProps;
  readonly card: FactoryCard;
  readonly writable: boolean;
  readonly live: boolean;
  readonly busy: boolean;
}) {
  const tickets = () => props.card.metadata?.tickets;
  const [savingManual, setSavingManual] = createSignal(false);
  const disabled = () =>
    props.busy ||
    props.live ||
    savingManual() ||
    !props.factory.connected ||
    !props.factory.client;
  const reason = () => (props.live ? t("factory.workspacePropertyLiveSession") : undefined);

  const saveManualOnly = async (manualOnly: boolean) => {
    if (!props.writable || disabled() || manualOnly === Boolean(tickets()?.manualOnly)) return;
    setSavingManual(true);
    try {
      await updateFactoryCardProperties({
        ...factoryMutationContext(props.factory),
        card: props.card,
        patch: { manualOnly },
      });
    } finally {
      setSavingManual(false);
    }
  };

  const textProperty = (
    field: AdvancedTextField,
    label: string,
    placeholder: string,
    value: string,
  ) => (
    <AdvancedTextProperty
      factory={props.factory}
      card={props.card}
      field={field}
      label={label}
      placeholder={placeholder}
      value={value}
      writable={props.writable}
      disabled={disabled()}
      reason={reason()}
    />
  );

  return (
    <>
      <section class="factory-detail__advanced-properties">
      <h3>{t("factory.detailAdvancedWorkspace")}</h3>
      <DetailWorkspaceProperties
        factory={props.factory}
        card={props.card}
        writable={props.writable}
        live={props.live}
        busy={props.busy}
      />
      {textProperty(
        "workdir",
        t("factory.fieldWorkdir"),
        t("factory.workdirPathPlaceholder"),
        tickets()?.workdir ?? "",
      )}
      {textProperty(
        "worktreeBaseRef",
        t("factory.fieldWorktreeBaseRef"),
        t("factory.worktreeBaseRefPlaceholder"),
        tickets()?.worktreeBaseRef ?? "",
      )}
      {textProperty(
        "worktreeName",
        t("factory.fieldWorktreeName"),
        t("factory.worktreeNamePlaceholder"),
        tickets()?.worktreeName ?? "",
      )}
      <div class="factory-detail__row factory-detail__advanced-row">
        <span>{t("factory.fieldManualOnly")}</span>
        <Show
          when={props.writable}
          fallback={<strong>{tickets()?.manualOnly ? t("factory.yes") : t("factory.no")}</strong>}
        >
          <label class="factory-manual-only-control" title={reason()}>
            <input
              type="checkbox"
              role="switch"
              aria-label={t("factory.fieldManualOnly")}
              checked={Boolean(tickets()?.manualOnly)}
              disabled={disabled()}
              onChange={(event) => void saveManualOnly(event.currentTarget.checked)}
            />
            <span>
              {tickets()?.manualOnly ? t("factory.yes") : t("factory.no")}
            </span>
          </label>
        </Show>
      </div>
      <Show when={reason()}>
        {(message) => (
          <p class="factory-detail__advanced-reason" role="status">
            {message()}
          </p>
        )}
      </Show>
      </section>
      <DeliveryRequirementEditor
        factory={props.factory}
        card={props.card}
        writable={props.writable}
        busy={props.busy}
        live={props.live}
      />
    </>
  );
}
