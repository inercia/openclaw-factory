/**
 * Prompt settings model shared by the Prompts section and the transport.
 *
 * The plugin prompt text is built from three layers: the dashboard store
 * override, the plugin configuration and the built-in default. This module owns
 * the merge and the compact-row projection; it never re-implements the plugin's
 * validation. Placeholder checks reuse the template module, so an unknown
 * placeholder reports exactly the plugin's message.
 */

import defaultPromptActions from "../../../src/shared/default-prompt-actions.json";
import {
  DEFAULT_PROMPTS,
  DELIVERY_NUDGE_PLACEHOLDERS,
  DISCUSS_PLACEHOLDERS,
  RESUME_PLACEHOLDERS,
  START_PLACEHOLDERS,
  UNBLOCK_PLACEHOLDERS,
  VERIFICATION_PLACEHOLDERS,
  WAKE_UP_PLACEHOLDERS,
  PROMPT_TEMPLATE_KEYS,
  type PromptTemplateKey,
  type PromptTemplates,
} from "./prompts.ts";
import { TemplateError, assertTemplatePlaceholders } from "./template.ts";
import { assertPromptEnvelopeSlots } from "../../../src/shared/prompt-catalog.ts";

export interface PromptAction {
  readonly icon?: string;
  readonly title: string;
  readonly text: string;
  readonly confirm: boolean;
}

export { PROMPT_TEMPLATE_KEYS, type PromptTemplateKey };

export type PromptSource = "store" | "plugin" | "default";

/** The slice of a dashboard settings payload this module needs. */
export interface DashboardPromptSlice {
  readonly prompts?: Partial<Readonly<Record<PromptTemplateKey, string>>> & {
    readonly actions?: readonly PromptAction[];
  };
  readonly sources?: Readonly<Record<string, PromptSource>>;
}

export type PluginPrompts = Partial<Readonly<Record<PromptTemplateKey, string>>> & {
  readonly actions?: readonly PromptAction[];
};

/** The actions shipped when neither the operator nor the store names any. */
export const DEFAULT_PROMPT_ACTIONS: readonly PromptAction[] =
  defaultPromptActions as readonly PromptAction[];

const TEMPLATE_PLACEHOLDERS: Readonly<Record<PromptTemplateKey, readonly string[]>> = {
  startWork: START_PLACEHOLDERS,
  unblock: UNBLOCK_PLACEHOLDERS,
  resumeWork: RESUME_PLACEHOLDERS,
  discuss: DISCUSS_PLACEHOLDERS,
  deliveryNudge: DELIVERY_NUDGE_PLACEHOLDERS,
  wakeUp: WAKE_UP_PLACEHOLDERS,
  verification: VERIFICATION_PLACEHOLDERS,
};

/** Prompt actions are rendered with the startWork placeholder set. */
export const ACTION_PLACEHOLDERS: readonly string[] = START_PLACEHOLDERS;

/** Valid placeholders for one editor target. */
export function allowedPlaceholders(kind: PromptTemplateKey | "action"): readonly string[] {
  return kind === "action" ? ACTION_PLACEHOLDERS : TEMPLATE_PLACEHOLDERS[kind];
}

/** One-line preview of a template for the compact list. */
export function promptPreview(text: string, limit = 80): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > limit ? `${line.slice(0, limit - 1).trimEnd()}…` : line;
}

/**
 * The plugin's own placeholder error, or undefined. Length and shape rules stay
 * with the gateway validator, so the browser never drifts from it.
 */
export function promptTextError(
  text: string,
  allowed: readonly string[],
  kind?: PromptTemplateKey | "action",
): string | undefined {
  try {
    assertTemplatePlaceholders(text, allowed);
    if (kind && kind !== "action") assertPromptEnvelopeSlots(kind, text);
    return undefined;
  } catch (error) {
    if (error instanceof TemplateError || error instanceof TypeError) return error.message;
    throw error;
  }
}

/** Effective template text: store > plugin > built-in default. */
export function effectiveTemplate(
  store: DashboardPromptSlice | undefined,
  plugin: PluginPrompts | undefined,
  key: PromptTemplateKey,
): string {
  return store?.prompts?.[key] ?? plugin?.[key] ?? DEFAULT_PROMPTS[key];
}

/** Effective actions: store > plugin > shipped defaults. */
export function effectiveActions(
  store: DashboardPromptSlice | undefined,
  plugin?: PluginPrompts | undefined,
): readonly PromptAction[] {
  return store?.prompts?.actions ?? plugin?.actions ?? DEFAULT_PROMPT_ACTIONS;
}

/** Resolves the complete set the transport renders from. */
export function resolvePrompts(
  plugin: PluginPrompts | undefined,
  store: DashboardPromptSlice | undefined,
): PromptTemplates & { readonly actions: readonly PromptAction[] } {
  return {
    startWork: effectiveTemplate(store, plugin, "startWork"),
    unblock: effectiveTemplate(store, plugin, "unblock"),
    resumeWork: effectiveTemplate(store, plugin, "resumeWork"),
    discuss: effectiveTemplate(store, plugin, "discuss"),
    deliveryNudge: effectiveTemplate(store, plugin, "deliveryNudge"),
    wakeUp: effectiveTemplate(store, plugin, "wakeUp"),
    verification: effectiveTemplate(store, plugin, "verification"),
    actions: effectiveActions(store, plugin),
  };
}

/** Which layer supplies a key, as the compact list reports it. */
export function promptSource(
  store: DashboardPromptSlice | undefined,
  key: PromptTemplateKey | "actions",
): PromptSource {
  return store?.sources?.[key === "actions" ? "prompts.actions" : `prompts.${key}`] ?? "default";
}

export type PromptRowKind = PromptTemplateKey | "action";

export interface PromptRow {
  /** Stable row id: the template key, or `action:<index>`. */
  readonly id: string;
  readonly kind: PromptRowKind;
  /** Action index for action rows. */
  readonly index?: number;
  readonly icon: string;
  readonly title: string;
  readonly preview: string;
  readonly source: PromptSource;
}

const TEMPLATE_ICONS: Readonly<Record<PromptTemplateKey, string>> = {
  startWork: "play",
  unblock: "unlock",
  resumeWork: "rotate-cw",
  discuss: "message-plus",
  deliveryNudge: "clock",
  wakeUp: "clock",
  verification: "check",
};

/**
 * Compact rows: the three lifecycle prompts, then every action in order. The
 * caller supplies the localized titles, so labels stay in the i18n layer.
 */
export function promptRows(
  store: DashboardPromptSlice | undefined,
  plugin: PluginPrompts | undefined,
  titles: Readonly<Record<PromptTemplateKey, string>>,
): readonly PromptRow[] {
  const rows: PromptRow[] = PROMPT_TEMPLATE_KEYS.map((key) => ({
    id: key,
    kind: key,
    icon: TEMPLATE_ICONS[key],
    title: titles[key],
    preview: promptPreview(effectiveTemplate(store, plugin, key)),
    source: promptSource(store, key),
  }));
  for (const [index, action] of effectiveActions(store, plugin).entries()) {
    rows.push({
      id: `action:${index}`,
      kind: "action",
      index,
      icon: action.icon ?? "sparkles",
      title: action.title,
      preview: promptPreview(action.text),
      source: promptSource(store, "actions"),
    });
  }
  return rows;
}

/** First unused action title, so a new row passes the uniqueness rule. */
export function newActionTitle(existing: readonly { readonly title: string }[]): string {
  const used = new Set(existing.map((entry) => entry.title.trim()));
  if (!used.has("New action")) return "New action";
  for (let index = 2; index < 1000; index += 1) {
    const candidate = `New action ${index}`;
    if (!used.has(candidate)) return candidate;
  }
  return "New action";
}

/** Copies the effective rows into an editable draft. */
export function promptDraft(
  store: DashboardPromptSlice | undefined,
  plugin: PluginPrompts | undefined,
): {
  readonly templates: Record<PromptTemplateKey, string>;
  readonly actions: PromptAction[];
} {
  return {
    templates: {
      startWork: effectiveTemplate(store, plugin, "startWork"),
      unblock: effectiveTemplate(store, plugin, "unblock"),
      resumeWork: effectiveTemplate(store, plugin, "resumeWork"),
      discuss: effectiveTemplate(store, plugin, "discuss"),
      deliveryNudge: effectiveTemplate(store, plugin, "deliveryNudge"),
      wakeUp: effectiveTemplate(store, plugin, "wakeUp"),
      verification: effectiveTemplate(store, plugin, "verification"),
    },
    actions: effectiveActions(store, plugin).map((entry) => ({ ...entry })),
  };
}
