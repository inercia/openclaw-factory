/** @jsxImportSource @solidjs/web */
import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import { t } from "../../i18n/index.ts";
import { retryFactoryBusy } from "../../lib/factory/busy-retry.ts";
import type { ViewerDeliveryRequirements } from "../../lib/factory/types.ts";
import {
  completionActionKey,
  levelOverride,
  requirementLevel,
  requirementMeaningKey,
  resolveCardRequirements,
  resolveRequirements,
  sharedDeliveryRequirements,
  type RequirementKey,
  type RequirementLevel,
  type RequirementOverrides,
  type RequirementResolution,
} from "../../lib/workboard/delivery-requirements.ts";
import { formatError } from "../../lib/workboard/normalization-utils.ts";
import { updateFactoryCardProperties } from "../../lib/workboard/mutations.ts";
import type { FactoryCard } from "../../lib/workboard/types.ts";
import { factoryMutationContext, type FactoryProps } from "./view-helpers.tsx";

const LEVELS: readonly RequirementLevel[] = ["inherit", "required", "not_required"];

/** Distinct element ids so the visible sentence also describes the select. */
let requirementInstance = 0;

const LEVEL_LABEL: Readonly<Record<RequirementLevel, string>> = {
  inherit: "factory.requirementInherit",
  required: "factory.requirementRequired",
  not_required: "factory.requirementNotRequired",
};

const FIELD_LABEL: Readonly<Record<RequirementKey, string>> = {
  requireVerification: "factory.fieldRequireVerification",
  requireIntegration: "factory.fieldRequireIntegration",
};

const FIELD_HELP: Readonly<Record<RequirementKey, string>> = {
  requireVerification: "factory.requirementHelpVerification",
  requireIntegration: "factory.requirementHelpIntegration",
};

function effectiveText(resolution: RequirementResolution): string {
  return t("factory.requirementEffective", {
    value: t(resolution.value ? "factory.requirementRequired" : "factory.requirementNotRequired"),
    origin: t(requirementMeaningKey(resolution.origin)),
  });
}

/**
 * One compact Inherit / Required / Not required selector. The effective value is
 * always stated in text: a title attribute alone is neither keyboard nor touch
 * discoverable, so the same sentence is visible and reused as the tooltip.
 */
export function RequirementControl(input: {
  readonly field: RequirementKey;
  readonly instance?: number;
  readonly resolution: RequirementResolution;
  readonly disabled: boolean;
  readonly reason?: string;
  readonly pending?: boolean;
  readonly onSelect: (level: RequirementLevel) => void;
}) {
  const instance = input.instance ?? (requirementInstance += 1);
  const effectiveId = `factory-requirement-${input.field}-${instance}`;
  const selectId = `${effectiveId}-select`;
  const current = () => requirementLevel(input.resolution.override);
  // The store rejects "integration required" with the none method; say so on the
  // option instead of letting the write fail.
  const methodConflict = () =>
    input.field === "requireIntegration" && input.resolution.origin === "integration_method";
  const optionDisabled = (level: RequirementLevel): boolean =>
    level === "required" && methodConflict();
  const titleFor = (level: RequirementLevel): string => {
    const parts = [t(FIELD_HELP[input.field])];
    if (level === "required" && methodConflict()) {
      parts.unshift(t("factory.requirementIntegrationMethodConflict"));
    }
    if (input.reason) parts.push(input.reason);
    return parts.join(" ");
  };
  return (
    <div class="factory-requirement" title={t(FIELD_HELP[input.field])}>
      <label class="factory-requirement__label" for={selectId}>
        {t(FIELD_LABEL[input.field])}
      </label>
      <select
        id={selectId}
        class="settings-input factory-requirement__select"
        value={current()}
        disabled={input.disabled}
        aria-describedby={effectiveId}
        aria-busy={input.pending ? "true" : undefined}
        title={[t(FIELD_HELP[input.field]), input.reason].filter(Boolean).join(" ")}
        onChange={(event) => {
          const level = event.currentTarget.value as RequirementLevel;
          if (LEVELS.includes(level)) input.onSelect(level);
        }}
      >
        <For each={LEVELS}>
          {(level) => (
            <option
              value={level}
              disabled={optionDisabled(level)}
              title={titleFor(level)}
            >
              {t(LEVEL_LABEL[level])}
            </option>
          )}
        </For>
      </select>
      <p
        class="factory-requirement__effective"
        id={effectiveId}
        role="status"
        title={effectiveText(input.resolution)}
      >
        {effectiveText(input.resolution)}
        <Show when={input.pending}>
          <span class="factory-requirement__pending"> {t("factory.requirementSaving")}</span>
        </Show>
      </p>
    </div>
  );
}

/**
 * Reads the board defaults and the resolved requirements for one ticket. A
 * failed read keeps the locally derived values; it never invents a board
 * default the store did not report.
 */
function useRequirementSettings(input: {
  readonly factory: FactoryProps;
  readonly card?: FactoryCard;
}) {
  type ReadIdentity = {
    readonly cardId: string;
    readonly client: NonNullable<FactoryProps["client"]>;
  };
  type ReadState = ReadIdentity & {
    readonly settings?: ViewerDeliveryRequirements;
    readonly error: string | null;
  };
  const [state, setState] = createSignal<ReadState>();
  const identity = (): ReadIdentity | undefined => {
    const card = input.card;
    const client = input.factory.client;
    return card && client ? { cardId: card.id, client } : undefined;
  };
  const matchesIdentity = (
    state: ReadState | undefined,
    current: ReadIdentity,
  ): state is ReadState =>
    state?.cardId === current.cardId && state.client === current.client;
  const settings = createMemo(() => {
    const current = identity();
    const value = state();
    return current && matchesIdentity(value, current) ? value.settings : undefined;
  });
  const error = createMemo(() => {
    const current = identity();
    const value = state();
    return current && matchesIdentity(value, current) ? value.error : null;
  });
  const key = createMemo(() => {
    const card = input.card;
    if (!card) return "";
    return `${card.id}\u0000${card.updatedAt}\u0000${input.factory.revision ?? 0}`;
  });
  createEffect(
    () => [key(), input.factory.client] as const,
    () => {
      const current = identity();
      if (!current) {
        setState(undefined);
        return;
      }
      setState((previous) => matchesIdentity(previous, current)
        ? { ...previous, error: null }
        : { ...current, error: null });
      const controller = new AbortController();
      // Opening the editor on a card the board already answered reuses that
      // read; a card action bar asking for the same ticket shares it too.
      void retryFactoryBusy(
        () => sharedDeliveryRequirements(current.client, current.cardId),
        { signal: controller.signal, baseDelayMs: 1_000, maxDelayMs: 1_000 },
      )
        .then((settings) => {
          if (controller.signal.aborted) return;
          setState((previous) => ({ ...previous, ...current, settings, error: null }));
        })
        .catch((cause: unknown) => {
          if (controller.signal.aborted) return;
          setState((previous) => ({ ...previous, ...current, error: formatError(cause) }));
        });
      return () => controller.abort();
    },
  );
  return { settings, error };
}

/** The requirement controls for an existing ticket: each change is written. */
export function DeliveryRequirementEditor(input: {
  readonly factory: FactoryProps;
  readonly card: FactoryCard;
  readonly writable: boolean;
  readonly busy: boolean;
  readonly live: boolean;
}) {
  const { settings, error } = useRequirementSettings(input);
  const [saving, setSaving] = createSignal<RequirementKey | null>(null);
  const [saved, setSaved] = createSignal(false);
  const [writeError, setWriteError] = createSignal<string | null>(null);
  const resolutions = createMemo(() =>
    resolveCardRequirements({ card: input.card, ...(settings() ? { settings: settings() } : {}) }),
  );
  const disabled = () =>
    !input.writable ||
    input.busy ||
    input.live ||
    saving() !== null ||
    !input.factory.connected ||
    !input.factory.client;
  const reason = () => (input.live ? t("factory.workspacePropertyLiveSession") : undefined);
  const save = async (field: RequirementKey, level: RequirementLevel) => {
    const client = input.factory.client;
    if (!client || disabled()) return;
    const override = levelOverride(level);
    const currentOverride = field === "requireVerification"
      ? input.card.metadata?.tickets?.requireVerification
      : input.card.metadata?.tickets?.requireIntegration;
    if ((currentOverride ?? null) === override) return;
    setSaving(field);
    setWriteError(null);
    setSaved(false);
    try {
      await updateFactoryCardProperties({
        ...factoryMutationContext(input.factory),
        card: input.card,
        patch: { [field]: override },
      });
      setSaved(true);
    } catch (cause) {
      setWriteError(formatError(cause));
    } finally {
      setSaving(null);
    }
  };
  return (
    <section class="factory-detail__advanced-properties factory-detail__requirements">
      <h3>{t("factory.detailDeliveryRequirements")}</h3>
      <Show when={settings()?.requirements}>
        {(effective) => (
          <p class="factory-requirement__summary">
            {completionActionKey(resolutions()) === "factory.completeCard"
              ? t("factory.requirementLifecycleDirect")
              : t("factory.requirementLifecycleDelivered", {
                  value: effective().verification
                    ? t("factory.requirementLifecycleWithCheck")
                    : t("factory.requirementLifecycleWithoutCheck"),
                })}
          </p>
        )}
      </Show>
      <For each={["requireVerification", "requireIntegration"] as const}>
        {(field, index) => (
          <RequirementControl
            field={field}
            instance={index() + 1}
            resolution={field === "requireVerification"
              ? resolutions().verification
              : resolutions().integration}
            disabled={disabled()}
            reason={reason()}
            pending={saving() === field}
            onSelect={(level) => void save(field, level)}
          />
        )}
      </For>
      <Show when={saved()}>
        <p class="factory-detail__advanced-reason" role="status">{t("factory.requirementSaved")}</p>
      </Show>
      <Show when={writeError() ?? error()}>
        {(message) => (
          <p class="factory-detail__advanced-reason is-error" role="alert">{message()}</p>
        )}
      </Show>
    </section>
  );
}

/**
 * The same controls while a ticket draft is being edited. Nothing is written
 * until the form is saved, so a level change only updates the draft.
 */
export function DraftDeliveryRequirements(input: {
  readonly factory: FactoryProps;
  readonly card?: FactoryCard;
  readonly overrides: () => RequirementOverrides;
  readonly method: string;
  readonly disabled: boolean;
  readonly onChange: (field: RequirementKey, value: boolean | null) => void;
}) {
  const { settings } = useRequirementSettings(input);
  const resolutions = createMemo(() =>
    resolveRequirements({
      overrides: input.overrides(),
      board: settings()?.board ?? {},
      methodNone: input.method === "none",
    }),
  );
  return (
    <fieldset class="factory-field factory-requirement-fieldset" disabled={input.disabled}>
      <legend>{t("factory.detailDeliveryRequirements")}</legend>
      <For each={["requireVerification", "requireIntegration"] as const}>
        {(field, index) => {
          const resolution = () =>
            field === "requireVerification" ? resolutions().verification : resolutions().integration;
          return (
            <RequirementControl
              field={field}
              instance={index() + 1}
              resolution={resolution()}
              disabled={input.disabled}
              onSelect={(level) => input.onChange(field, levelOverride(level))}
            />
          );
        }}
      </For>
      <p class="factory-requirement__hint">{t("factory.requirementDraftHint")}</p>
    </fieldset>
  );
}
