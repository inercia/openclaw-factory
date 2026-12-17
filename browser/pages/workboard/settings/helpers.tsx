/** @jsxImportSource @solidjs/web */
import type { JSX } from "@solidjs/web";
import { Show } from "solid-js";
import type { DeliveryPolicy } from "../../../../src/shared/delivery-policy.ts";
import { icons } from "../../../components/icons.tsx";
import { t } from "../../../i18n/index.ts";

export type SectionId =
  | "delivery"
  | "general"
  | "layout"
  | "sessions"
  | "scheduling"
  | "prompts";

export const dashboardSettingsSections = [
  { id: "general", label: () => t("factory.dashboardSettingsGeneral") },
  { id: "delivery", label: () => t("factory.dashboardSettingsDelivery") },
  { id: "layout", label: () => t("factory.dashboardSettingsBoardLayout") },
  { id: "sessions", label: () => t("factory.dashboardSettingsSessions") },
  { id: "scheduling", label: () => t("factory.dashboardSettingsScheduling") },
  { id: "prompts", label: () => t("factory.dashboardSettingsPrompts") },
] as const satisfies readonly { id: SectionId; label: () => string }[];

export function SettingsRow(props: {
  label: JSX.Element;
  for?: string;
  description?: string;
  children: JSX.Element;
}) {
  return (
    <div class="factory-settings__row">
      <div class="factory-settings__label">
        <Show when={props.for} fallback={<span>{props.label}</span>}>
          <label for={props.for}>{props.label}</label>
        </Show>
        <Show when={props.description}><small>{props.description}</small></Show>
      </div>
      <div class="factory-settings__control">{props.children}</div>
    </div>
  );
}

/** Lucide names use kebab case; the shared icon map uses camel-case getters. */
export function promptIcon(name: string) {
  const key = name.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
  return Object.hasOwn(icons, key) ? icons[key as keyof typeof icons] : icons.sparkles;
}

export type DeliveryDraftFields = {
  readonly execution: DeliveryPolicy["integration"]["execution"];
  readonly trigger: DeliveryPolicy["integration"]["trigger"];
  readonly handoff: "staged" | "inline";
  readonly required: boolean;
};

/**
 * The cross-field rules the store policy will enforce, mirrored before the
 * save so the operator sees a localized cause instead of a generic rejection.
 */
export function deliveryDraftViolation(
  fields: DeliveryDraftFields,
): "inline_execution" | "inline_review" | "automatic_execution" | undefined {
  if (fields.handoff === "inline" && fields.execution !== "linked_session_prompt") {
    return "inline_execution";
  }
  if (fields.handoff === "inline" && fields.required && fields.trigger !== "automatic") {
    return "inline_review";
  }
  if (fields.trigger === "automatic" && fields.execution === "manual") {
    return "automatic_execution";
  }
  return undefined;
}

/** One roster entry as the Delivery agent selectors need it. */
export type DeliveryAgentOption = { readonly id: string; readonly name?: string };

/**
 * Both Delivery agent selectors share one option list: the ticket assignee
 * (empty value means "inherit"), then every roster agent. A stored agent that is
 * no longer in the roster stays selectable and is reported instead of being
 * silently replaced on load or save.
 */
export function deliveryAgentPickerOptions(
  roster: readonly DeliveryAgentOption[] | undefined,
  selected: string | undefined,
): { options: Array<{ value: string; label: string }>; unknown: boolean } {
  const current = selected?.trim() ?? "";
  const options = [
    { value: "", label: t("factory.dashboardSettingsDeliveryAgentInherit") },
  ];
  const seen = new Set<string>();
  let known = current === "";
  for (const agent of roster ?? []) {
    const id = agent.id?.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    if (id === current) known = true;
    const name = agent.name?.trim();
    options.push({ value: id, label: name && name !== id ? `${name} (${id})` : id });
  }
  if (!known) {
    options.push({
      value: current,
      label: t("factory.dashboardSettingsDeliveryAgentUnavailable", { agent: current }),
    });
  }
  return { options, unknown: !known };
}

/** A host select or menu consumes Escape while its popover is open. */
export function popoverOwnsEscape(): boolean {
  try {
    return document.querySelector(":popover-open") !== null;
  } catch {
    return false;
  }
}
