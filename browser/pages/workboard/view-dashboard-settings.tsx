/** @jsxImportSource @solidjs/web */
import { createEffect, createMemo, createSignal, For, onSettled, Show } from "solid-js";
import type { DeliveryPolicy } from "../../../src/shared/delivery-policy.ts";
import type { DeliverySetupState } from "../../../src/shared/delivery-setup.ts";
import { DEFAULT_NUDGE_POLICY } from "../../../src/shared/nudge-policy.ts";
import type { StoreSettingsPatch, ViewerStoreDisplay } from "../../lib/factory/types.ts";
import {
  emptyColumnBooleansFrom,
  emptyColumnModeFrom,
  type EmptyColumnMode,
} from "../../lib/factory/empty-columns.ts";
import { t } from "../../i18n/index.ts";
import type {
  DashboardPromptAction,
  DashboardSettings,
  DashboardSettingsPatch,
  DashboardSettingSource,
} from "../../lib/factory/dashboard-settings.ts";
import {
  PROMPT_TEMPLATE_KEYS,
  allowedPlaceholders,
  newActionTitle,
  promptDraft,
  promptRows,
  promptTextError,
  type DashboardPromptSlice,
  type PromptTemplateKey,
} from "../../lib/factory/prompt-settings.ts";
import { formatUiError } from "../../lib/format-error.ts";

import {
  dashboardSettingsSections,
  deliveryAgentPickerOptions,
  deliveryDraftViolation,
  popoverOwnsEscape,
  promptIcon,
  type DeliveryAgentOption,
  type SectionId,
} from "./settings/helpers.tsx";
import { DashboardDeliverySettings } from "./settings/delivery-section.tsx";
import { DashboardPromptSettings } from "./settings/prompts-section.tsx";
import { DashboardStoreSettingsSections } from "./settings/store-sections.tsx";
import {
  buildSchedulingDraft,
  buildSessionsDraft,
  validateSchedulingDraft,
  validateSessionsDraft,
  type SchedulingDraftInput,
  type SettingsDraft,
} from "./settings/draft.ts";
export {
  deliveryAgentPickerOptions,
  deliveryDraftViolation,
  type DeliveryAgentOption,
  type DeliveryDraftFields,
} from "./settings/helpers.tsx";

export interface DashboardSettingsProps {
  state: DeliverySetupState | undefined;
  store?: ViewerStoreDisplay | undefined;
  loadError?: string | null;
  canSave: boolean;
  onCancel: () => void;
  onSave: (policy: DeliveryPolicy, expectedRevision: string | null) => Promise<DeliverySetupState>;
  onSaved: (state: DeliverySetupState) => void;
  onSaveStore?: (patch: StoreSettingsPatch) => Promise<ViewerStoreDisplay>;
  onStoreSaved?: (store: ViewerStoreDisplay) => void;
  /** Effective per-dashboard settings and the source of each key. */
  settings?: DashboardSettings | undefined;
  settingsError?: string | null;
  onSaveSettings?: (patch: DashboardSettingsPatch) => Promise<DashboardSettings>;
  onSettingsSaved?: (settings: DashboardSettings) => void;
  /** Plugin prompt actions, the fallback when this dashboard stores none. */
  promptActions?: readonly DashboardPromptAction[];
  /** Live Gateway roster for the review and integration agent selectors. */
  agents?: readonly DeliveryAgentOption[] | undefined;
}

export function DashboardSettingsPage(props: DashboardSettingsProps) {
  const initial = createMemo(() =>
    props.state ? structuredClone(props.state.policy) : undefined,
  );
  const [section, setSection] = createSignal<SectionId>("general");
  const [mode, setMode] = createSignal<DeliveryPolicy["integrationMode"]>(
    initial()?.integrationMode ?? "direct_merge",
  );
  const [handoff, setHandoff] = createSignal<"staged" | "inline">(
    initial()?.integration.handoff ?? "staged",
  );
  const [execution, setExecution] = createSignal<DeliveryPolicy["integration"]["execution"]>(
    initial()?.integration.execution ?? "linked_session_prompt",
  );
  const [trigger, setTrigger] = createSignal<DeliveryPolicy["integration"]["trigger"]>(
    initial()?.integration.trigger ?? "automatic",
  );
  const [cleanup, setCleanup] = createSignal<DeliveryPolicy["cleanup"]["afterIntegration"]>(
    initial()?.cleanup.afterIntegration ?? "manual",
  );
  const [target, setTarget] = createSignal(initial()?.targetBranch ?? "");
  const [pullRequestMerge, setPullRequestMerge] = createSignal<DeliveryPolicy["pullRequest"]["merge"]>(
    initial()?.pullRequest?.merge ?? "manual",
  );
  const [pullRequestMethod, setPullRequestMethod] = createSignal<DeliveryPolicy["pullRequest"]["method"]>(
    initial()?.pullRequest?.method ?? "merge",
  );
  const [required, setRequired] = createSignal(initial()?.review.required ?? false);
  const [independent, setIndependent] = createSignal(initial()?.review.independent ?? false);
  const [reviewer, setReviewer] = createSignal<DeliveryPolicy["review"]["reviewer"]>(
    initial()?.review.reviewer === "either" ? "both" : (initial()?.review.reviewer ?? "both"),
  );
  const [maxRounds, setMaxRounds] = createSignal(initial()?.review.maxRounds ?? 5);
  // Empty means "the agent assigned to the ticket"; the store keeps that value
  // absent, so an empty selection is the inherit default on load and save.
  const [reviewAgent, setReviewAgent] = createSignal(initial()?.review.agent ?? "");
  const [integrationAgent, setIntegrationAgent] = createSignal(
    initial()?.integration.agent ?? "",
  );
  const [name, setName] = createSignal(props.store?.name ?? "");
  const [icon, setIcon] = createSignal(props.store?.icon ?? "layers");
  const [description, setDescription] = createSignal(props.store?.description ?? "");
  // One control for one concern: the store still persists the two legacy
  // booleans, but only through this tri-state so they cannot contradict.
  const [emptyColumnMode, setEmptyColumnMode] = createSignal<EmptyColumnMode>(
    props.store ? emptyColumnModeFrom(props.store.columns) : "show",
  );
  const [resetName, setResetName] = createSignal(false);
  const [resetIcon, setResetIcon] = createSignal(false);
  const [resetDescription, setResetDescription] = createSignal(false);
  const [resetEmptyColumns, setResetEmptyColumns] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal<string>();
  let pageElement: HTMLElement | undefined;
  let titleElement: HTMLHeadingElement | undefined;

  // The page replaces the board, so focus starts inside it. Escape leaves unless
  // a saving form or an open host popover owns the key; the parent restores the
  // Settings trigger once the board is visible again.
  onSettled(() => {
    const page = pageElement;
    const hostContent = page?.closest("main");
    // The host content scrolls by default. Size this editor to its visible
    // area so only the form panel scrolls and the actions stay on screen.
    let resizeObserver: ResizeObserver | undefined;
    if (page && hostContent) {
      const updateHeight = () => {
        const hostBounds = hostContent.getBoundingClientRect();
        const pageTop = page.getBoundingClientRect().top;
        const availableHeight = hostBounds.top + hostContent.clientHeight -
          Math.max(hostBounds.top, pageTop);
        if (availableHeight > 0) page.style.maxHeight = `${availableHeight}px`;
      };
      updateHeight();
      if (typeof ResizeObserver === "function") {
        resizeObserver = new ResizeObserver(updateHeight);
        resizeObserver.observe(hostContent);
      }
    }
    titleElement?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (saving() || popoverOwnsEscape()) return;
      event.preventDefault();
      props.onCancel();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      resizeObserver?.disconnect();
      document.removeEventListener("keydown", onKeyDown);
    };
  });

  // Sessions and worktrees section.
  const [worktree, setWorktree] = createSignal<"off" | "auto" | "required">("off");
  const [worktreeBaseRef, setWorktreeBaseRef] = createSignal("");
  const [worktreeName, setWorktreeName] = createSignal("");
  const [wakeUp, setWakeUp] = createSignal(true);
  const [archiveOnDeparture, setArchiveOnDeparture] = createSignal(true);
  const [archiveIdleMs, setArchiveIdleMs] = createSignal(60_000);
  const [resetWorktree, setResetWorktree] = createSignal(false);
  const [resetBaseRef, setResetBaseRef] = createSignal(false);
  const [resetWorktreeName, setResetWorktreeName] = createSignal(false);
  const [resetWakeUp, setResetWakeUp] = createSignal(false);
  const [resetArchiveOnDeparture, setResetArchiveOnDeparture] = createSignal(false);
  const [resetArchiveIdleMs, setResetArchiveIdleMs] = createSignal(false);

  // Scheduling section.
  const [cleanupOrphanSessions, setCleanupOrphanSessions] = createSignal(false);
  const [autoCloseCompletedEpics, setAutoCloseCompletedEpics] = createSignal(false);
  const [autoIntegrate, setAutoIntegrate] = createSignal(true);
  const [unblockWhenDependenciesClosed, setUnblockWhenDependenciesClosed] = createSignal(false);
  const [capacity, setCapacity] = createSignal("");
  const [nudgeIdleMinutes, setNudgeIdleMinutes] = createSignal(DEFAULT_NUDGE_POLICY.idleMinutes);
  const [nudgeInProgressMinutes, setNudgeInProgressMinutes] = createSignal(
    DEFAULT_NUDGE_POLICY.inProgressMinutes,
  );
  const [autoWake, setAutoWake] = createSignal(true);
  const [resetCapacity, setResetCapacity] = createSignal(false);
  const [resetNudgeIdleMinutes, setResetNudgeIdleMinutes] = createSignal(false);
  const [resetNudgeInProgressMinutes, setResetNudgeInProgressMinutes] = createSignal(false);
  const [resetAutoWake, setResetAutoWake] = createSignal(false);
  const [resetUnblockWhenDependenciesClosed, setResetUnblockWhenDependenciesClosed] = createSignal(false);

  // Prompts section.
  const [selectedPrompt, setSelectedPrompt] = createSignal<string>("startWork");
  const [templateDrafts, setTemplateDrafts] = createSignal<
    Record<PromptTemplateKey, string>
  >({
    startWork: "",
    unblock: "",
    resumeWork: "",
    discuss: "",
    deliveryNudge: "",
    wakeUp: "",
    verification: "",
  });
  const [actionDrafts, setActionDrafts] = createSignal<DashboardPromptAction[]>([]);
  const [resetTemplateStart, setResetTemplateStart] = createSignal(false);
  const [resetTemplateUnblock, setResetTemplateUnblock] = createSignal(false);
  const [resetTemplateResume, setResetTemplateResume] = createSignal(false);
  const [resetTemplateDiscuss, setResetTemplateDiscuss] = createSignal(false);
  const [resetTemplateDeliveryNudge, setResetTemplateDeliveryNudge] = createSignal(false);
  const [resetTemplateWakeUp, setResetTemplateWakeUp] = createSignal(false);
  const [resetTemplateVerification, setResetTemplateVerification] = createSignal(false);
  const [resetActions, setResetActions] = createSignal(false);

  // The parent republishes on every refresh, and `props.store` is rebuilt as a
  // fresh object each time. Re-seeding on identity would discard the operator's
  // unsaved edits within seconds, so only a change of content re-initializes.
  let appliedStateKey: string | undefined;
  createEffect(() => props.state, (state) => {
    const policy = state ? structuredClone(state.policy) : undefined;
    if (!policy) return;
    const key = `${state?.revision ?? ""}|${JSON.stringify(policy)}`;
    if (key === appliedStateKey) return;
    appliedStateKey = key;
    setMode(policy.integrationMode);
    setHandoff(policy.integration.handoff ?? "staged");
    setTarget(policy.targetBranch);
    setPullRequestMerge(policy.pullRequest?.merge ?? "manual");
    setPullRequestMethod(policy.pullRequest?.method ?? "merge");
    setRequired(policy.review.required);
    setIndependent(policy.review.independent);
    setReviewer(policy.review.reviewer === "either" ? "both" : policy.review.reviewer);
    setMaxRounds(policy.review.maxRounds ?? 5);
    setReviewAgent(policy.review.agent ?? "");
    setIntegrationAgent(policy.integration.agent ?? "");
  });

  let appliedStoreKey: string | undefined;
  createEffect(() => props.store, (store) => {
    if (!store) return;
    const key = JSON.stringify([store.name, store.icon, store.description ?? "", store.columns]);
    if (key === appliedStoreKey) return;
    appliedStoreKey = key;
    setName(store.name);
    setIcon(store.icon);
    setDescription(store.description ?? "");
    setEmptyColumnMode(emptyColumnModeFrom(store.columns));
    setResetName(false);
    setResetIcon(false);
    setResetDescription(false);
    setResetEmptyColumns(false);
  });

  // The settings effect can re-run on unrelated parent publishes with the same
  // settings object. Re-seeding then would discard edits the operator has made
  // since the object was loaded, so only a new settings object initializes.
  let appliedSettings: DashboardSettings | undefined;
  createEffect(() => props.settings, (settings) => {
    if (!settings || settings === appliedSettings) return;
    appliedSettings = settings;
    const sessions = settings.sessions;
    setWorktree(sessions?.worktree ?? "off");
    setWorktreeBaseRef(sessions?.worktreeBaseRef ?? "");
    setWorktreeName(sessions?.worktreeName ?? "");
    setWakeUp(sessions?.wakeUpEnabled ?? true);
    setArchiveOnDeparture(sessions?.archiveOnDeparture ?? true);
    setArchiveIdleMs(sessions?.archiveOnDepartureIdleMs ?? 60_000);
    setCleanupOrphanSessions(settings.schedulerCleanupOrphanSessions === true);
    setAutoCloseCompletedEpics(settings.schedulerAutoCloseCompletedEpics === true);
    setAutoIntegrate(settings.schedulerAutoIntegrate !== false);
    setUnblockWhenDependenciesClosed(settings.schedulerUnblockWhenDependenciesClosed === true);
    setCapacity(settings.schedulerCapacity === undefined ? "" : String(settings.schedulerCapacity));
    setNudgeIdleMinutes(settings.nudge?.idleMinutes ?? DEFAULT_NUDGE_POLICY.idleMinutes);
    setNudgeInProgressMinutes(
      settings.nudge?.inProgressMinutes ?? DEFAULT_NUDGE_POLICY.inProgressMinutes,
    );
    setAutoWake(settings.deferrals?.autoWake ?? true);
    setResetWorktree(false);
    setResetBaseRef(false);
    setResetWorktreeName(false);
    setResetWakeUp(false);
    setResetArchiveOnDeparture(false);
    setResetArchiveIdleMs(false);
    setResetCapacity(false);
    setResetNudgeIdleMinutes(false);
    setResetNudgeInProgressMinutes(false);
    setResetAutoWake(false);
    setResetUnblockWhenDependenciesClosed(false);
    const prompts = promptDraft(settings, undefined);
    setTemplateDrafts(prompts.templates);
    setActionDrafts(prompts.actions);
    setResetTemplateStart(false);
    setResetTemplateUnblock(false);
    setResetTemplateResume(false);
    setResetTemplateDiscuss(false);
    setResetTemplateDeliveryNudge(false);
    setResetTemplateWakeUp(false);
    setResetTemplateVerification(false);
    setResetActions(false);
  });

  const inherited = (field: keyof NonNullable<ViewerStoreDisplay["overrides"]>) =>
    props.store?.overrides?.[field] !== true;

  /** The tri-state row is inherited only while the store sets neither key. */
  const emptyColumnsInherited = () =>
    inherited("hideEmpty") && inherited("autoCollapseEmpty");

  const sourceOf = (key: string): DashboardSettingSource =>
    props.settings?.sources?.[key] ?? "default";

  const sourceLabel = (key: string): string => {
    const source = sourceOf(key);
    if (source === "store") return t("factory.dashboardSettingsSourceStore");
    if (source === "plugin") return t("factory.dashboardSettingsSourcePlugin");
    return t("factory.dashboardSettingsSourceDefault");
  };

  /** A field only offers "use plugin default" when the store overrides it. */
  const overridden = (key: string): boolean => sourceOf(key) === "store";

  const promptTitles = (): Record<PromptTemplateKey, string> => ({
    startWork: t("factory.dashboardSettingsPromptsStartWork"),
    unblock: t("factory.dashboardSettingsPromptsUnblock"),
    resumeWork: t("factory.dashboardSettingsPromptsResumeWork"),
    discuss: t("factory.dashboardSettingsPromptsDiscuss"),
    deliveryNudge: t("factory.dashboardSettingsPromptsDeliveryNudge"),
    wakeUp: t("factory.dashboardSettingsPromptsWakeUp"),
    verification: t("factory.dashboardSettingsPromptsVerification"),
  });

  // Rows project the draft, so an added or reordered action appears immediately.
  const promptDraftSlice = createMemo<DashboardPromptSlice>(() => ({
    prompts: { ...templateDrafts(), actions: actionDrafts() },
    ...(props.settings?.sources ? { sources: props.settings.sources } : {}),
  }));

  const promptRowsList = createMemo(() =>
    promptRows(promptDraftSlice(), undefined, promptTitles()),
  );

  const selectedTemplate = createMemo<PromptTemplateKey | undefined>(() => {
    const id = selectedPrompt();
    return (PROMPT_TEMPLATE_KEYS as readonly string[]).includes(id)
      ? (id as PromptTemplateKey)
      : undefined;
  });

  const selectedActionIndex = createMemo<number | undefined>(() => {
    const id = selectedPrompt();
    return id.startsWith("action:") ? Number(id.slice("action:".length)) : undefined;
  });

  const actionIndex = () => selectedActionIndex() ?? 0;

  const templateReset = (key: PromptTemplateKey): boolean => {
    if (key === "startWork") return resetTemplateStart();
    if (key === "unblock") return resetTemplateUnblock();
    if (key === "resumeWork") return resetTemplateResume();
    if (key === "discuss") return resetTemplateDiscuss();
    if (key === "deliveryNudge") return resetTemplateDeliveryNudge();
    if (key === "wakeUp") return resetTemplateWakeUp();
    return resetTemplateVerification();
  };

  const setTemplateReset = (key: PromptTemplateKey, value: boolean): void => {
    if (key === "startWork") setResetTemplateStart(value);
    else if (key === "unblock") setResetTemplateUnblock(value);
    else if (key === "resumeWork") setResetTemplateResume(value);
    else if (key === "discuss") setResetTemplateDiscuss(value);
    else if (key === "deliveryNudge") setResetTemplateDeliveryNudge(value);
    else if (key === "wakeUp") setResetTemplateWakeUp(value);
    else setResetTemplateVerification(value);
  };

  const promptDraftError = createMemo<string | undefined>(() => {
    for (const key of PROMPT_TEMPLATE_KEYS) {
      const error = promptTextError(templateDrafts()[key], allowedPlaceholders(key), key);
      if (error) return error;
    }
    for (const action of actionDrafts()) {
      const error = promptTextError(action.text, allowedPlaceholders("action"), "action");
      if (error) return error;
    }
    return undefined;
  });

  const promptsPatch = createMemo<DashboardSettingsPatch["prompts"]>(() => {
    const settings = props.settings;
    const initial = promptDraft(settings, undefined);
    const patch: {
      startWork?: string | null;
      unblock?: string | null;
      resumeWork?: string | null;
      discuss?: string | null;
      deliveryNudge?: string | null;
      wakeUp?: string | null;
      verification?: string | null;
      actions?: readonly DashboardPromptAction[] | null;
    } = {};
    let changed = false;
    for (const key of PROMPT_TEMPLATE_KEYS) {
      if (templateReset(key)) {
        if (sourceOf(`prompts.${key}`) === "store") {
          patch[key] = null;
          changed = true;
        }
      } else if (templateDrafts()[key] !== initial.templates[key]) {
        patch[key] = templateDrafts()[key];
        changed = true;
      }
    }
    if (resetActions()) {
      if (sourceOf("prompts.actions") === "store") {
        patch.actions = null;
        changed = true;
      }
    } else if (JSON.stringify(actionDrafts()) !== JSON.stringify(initial.actions)) {
      patch.actions = actionDrafts();
      changed = true;
    }
    return changed ? patch : undefined;
  });

  const savePrompts = async () => {
    const patch = promptsPatch();
    if (!props.canSave || saving() || !patch || !props.onSaveSettings) return;
    const invalid = promptDraftError();
    if (invalid) {
      setError(invalid);
      return;
    }
    setSaving(true);
    setError();
    try {
      const saved = await props.onSaveSettings({ prompts: patch });
      props.onSettingsSaved?.(saved);
    } catch (caught) {
      setError(formatUiError(caught));
    } finally {
      setSaving(false);
    }
  };

  const updateAction = (index: number, change: Partial<DashboardPromptAction>) => {
    setActionDrafts((current) =>
      current.map((entry, position) => (position === index ? { ...entry, ...change } : entry)),
    );
  };

  const moveAction = (index: number, delta: -1 | 1) => {
    const current = actionDrafts();
    const target = index + delta;
    if (target < 0 || target >= current.length) return;
    const next = [...current];
    const [entry] = next.splice(index, 1);
    next.splice(target, 0, entry!);
    setActionDrafts(next);
    setSelectedPrompt(`action:${target}`);
  };

  let promptList: HTMLUListElement | undefined;

  const selectAndFocusPrompt = (id: string) => {
    setSelectedPrompt(id);
    // Wait for Solid to render the changed list before restoring focus.
    requestAnimationFrame(() => {
      promptList?.querySelector<HTMLButtonElement>(`[data-prompt-row="${id}"]`)?.focus();
    });
  };

  const removeAction = (index: number) => {
    const current = actionDrafts();
    if (!props.canSave || saving() || !current[index]) return;
    const selected = selectedActionIndex();
    const next = current.filter((_entry, position) => position !== index);
    setActionDrafts(next);
    setResetActions(false);
    if (selected === undefined) {
      selectAndFocusPrompt(selectedPrompt());
    } else if (next.length) {
      const target = selected > index ? selected - 1 : Math.min(selected, next.length - 1);
      selectAndFocusPrompt(`action:${target}`);
    } else {
      selectAndFocusPrompt("startWork");
    }
  };

  const addAction = () => {
    const current = actionDrafts();
    if (!props.canSave || saving() || current.length >= 20) return;
    setActionDrafts([
      ...current,
      {
        title: newActionTitle(current),
        text: "Work on ticket {{ticketId}}: {{title}}",
        confirm: false,
        icon: "sparkles",
      },
    ]);
    setResetActions(false);
    selectAndFocusPrompt(`action:${current.length}`);
  };

  const storeDraft = createMemo<StoreSettingsPatch | undefined>(() => {
    const store = props.store;
    if (!store) return undefined;
    const patch: {
      name?: string | null;
      icon?: string | null;
      description?: string | null;
      columns?: { hideEmpty?: boolean | null; autoCollapseEmpty?: boolean | null };
    } = {};
    const columns: { hideEmpty?: boolean | null; autoCollapseEmpty?: boolean | null } = {};
    if (resetName()) patch.name = null;
    else if (name().trim() !== store.name) patch.name = name().trim();
    if (resetIcon()) patch.icon = null;
    else if (icon().trim() !== store.icon) patch.icon = icon().trim();
    if (resetDescription()) patch.description = null;
    else if (description().trim() !== (store.description ?? "")) {
      patch.description = description().trim();
    }
    if (resetEmptyColumns()) {
      columns.hideEmpty = null;
      columns.autoCollapseEmpty = null;
    } else {
      // Both keys travel together so the pair can never be half-written or
      // contradictory. Comparing the mode keeps an untouched legacy pair from
      // marking the form dirty just because it set both booleans.
      if (emptyColumnMode() !== emptyColumnModeFrom(store.columns)) {
        const target = emptyColumnBooleansFrom(emptyColumnMode());
        columns.hideEmpty = target.hideEmpty;
        columns.autoCollapseEmpty = target.autoCollapseEmpty;
      }
    }
    if (Object.keys(columns).length) patch.columns = columns;
    return Object.keys(patch).length ? patch : undefined;
  });

  const validateStore = (patch: StoreSettingsPatch): string | undefined => {
    const trimmed = patch.name?.trim();
    if (patch.name !== undefined && patch.name !== null && !trimmed) {
      return t("factory.dashboardSettingsNameRequired");
    }
    if (trimmed && trimmed.length > 80) return t("factory.dashboardSettingsNameTooLong");
    if (patch.description && patch.description.length > 500) {
      return t("factory.dashboardSettingsDescriptionTooLong");
    }
    return undefined;
  };

  const saveDelivery = async () => {
    const basePolicy = initial();
    if (!props.canSave || saving() || !props.state || !basePolicy) return;
    setSaving(true);
    setError();
    try {
      const violation = deliveryDraftViolation({
        execution: execution(),
        trigger: trigger(),
        handoff: handoff(),
        required: required(),
      });
      if (violation) {
        setError(
          t(
            violation === "inline_execution"
              ? "factory.dashboardSettingsInlineExecutionError"
              : violation === "inline_review"
                ? "factory.dashboardSettingsInlineReviewError"
                : "factory.dashboardSettingsAutomaticExecutionError",
          ),
        );
        return;
      }
      // The draft owns both agent keys: an empty selection means inherit, so the
      // previous integration value must not survive the spread.
      const { agent: _inheritedIntegrationAgent, ...integrationBase } = basePolicy.integration;
      const policy: DeliveryPolicy = {
        schemaVersion: 2,
        integrationMode: mode(),
        targetBranch: target().trim(),
        review: {
          required: required(),
          reviewer: reviewer() === "either" ? "both" : reviewer(),
          independent: required() && independent(),
          maxRounds: maxRounds(),
          ...(reviewAgent() ? { agent: reviewAgent() } : {}),
        },
        integration: {
          ...integrationBase,
          execution: execution(),
          trigger: trigger(),
          handoff: handoff(),
          ...(integrationAgent() ? { agent: integrationAgent() } : {}),
        },
        cleanup: { afterIntegration: cleanup() },
        pullRequest: {
          merge: pullRequestMerge(),
          method: pullRequestMethod(),
        },
      };
      const saved = await props.onSave(policy, props.state.revision);
      props.onSaved(saved);
    } catch (caught) {
      setError(formatUiError(caught));
    } finally {
      setSaving(false);
    }
  };

  const saveStore = async () => {
    const patch = storeDraft();
    if (!props.canSave || saving() || !props.onSaveStore || !patch) return;
    const invalid = validateStore(patch);
    if (invalid) {
      setError(invalid);
      return;
    }
    setSaving(true);
    setError();
    try {
      const saved = await props.onSaveStore(patch);
      props.onStoreSaved?.(saved);
    } catch (caught) {
      setError(formatUiError(caught));
    } finally {
      setSaving(false);
    }
  };

  const sessionsDraftInput = () => ({
    current: props.settings?.sessions,
    worktree: worktree(),
    worktreeBaseRef: worktreeBaseRef(),
    worktreeName: worktreeName(),
    wakeUp: wakeUp(),
    archiveOnDeparture: archiveOnDeparture(),
    archiveIdleMs: archiveIdleMs(),
    resetWorktree: resetWorktree(),
    resetBaseRef: resetBaseRef(),
    resetWorktreeName: resetWorktreeName(),
    resetWakeUp: resetWakeUp(),
    resetArchiveOnDeparture: resetArchiveOnDeparture(),
    resetArchiveIdleMs: resetArchiveIdleMs(),
  });

  const schedulingDraftInput = (): SchedulingDraftInput => ({
    settings: props.settings,
    cleanupOrphanSessions: cleanupOrphanSessions(),
    autoCloseCompletedEpics: autoCloseCompletedEpics(),
    autoIntegrate: autoIntegrate(),
    unblockWhenDependenciesClosed: unblockWhenDependenciesClosed(),
    capacity: capacity(),
    nudgeIdleMinutes: nudgeIdleMinutes(),
    nudgeInProgressMinutes: nudgeInProgressMinutes(),
    autoWake: autoWake(),
    resetCapacity: resetCapacity(),
    resetNudgeIdleMinutes: resetNudgeIdleMinutes(),
    resetNudgeInProgressMinutes: resetNudgeInProgressMinutes(),
    resetAutoWake: resetAutoWake(),
    resetUnblockWhenDependenciesClosed: resetUnblockWhenDependenciesClosed(),
  });

  const sessionsPatch = createMemo(() => buildSessionsDraft(sessionsDraftInput()));
  const schedulingPatch = createMemo(() => buildSchedulingDraft(schedulingDraftInput()));

  const settingsDraft = (sectionId: "sessions" | "scheduling"): SettingsDraft | undefined => {
    if (sectionId === "sessions") {
      const sessions = sessionsPatch();
      return sessions ? { sessions } : undefined;
    }
    return schedulingPatch();
  };

  const validateSettings = (sectionId: "sessions" | "scheduling"): string | undefined => {
    const violation = sectionId === "sessions"
      ? validateSessionsDraft(archiveIdleMs())
      : validateSchedulingDraft(schedulingDraftInput());
    if (violation === "archive_idle") return t("factory.dashboardSettingsArchiveIdleInvalid");
    if (violation === "capacity") return t("factory.dashboardSettingsCapacityInvalid");
    if (violation === "nudge_minutes") return t("factory.dashboardSettingsNudgeMinutesInvalid");
    return undefined;
  };

  const saveSettings = async (sectionId: "sessions" | "scheduling") => {
    const patch = settingsDraft(sectionId);
    if (!props.canSave || saving() || !patch || !props.onSaveSettings) return;
    const invalid = validateSettings(sectionId);
    if (invalid) {
      setError(invalid);
      return;
    }
    setSaving(true);
    setError();
    try {
      const saved = await props.onSaveSettings(patch);
      props.onSettingsSaved?.(saved);
    } catch (caught) {
      setError(formatUiError(caught));
    } finally {
      setSaving(false);
    }
  };

  const save = async () => {
    if (section() === "delivery") await saveDelivery();
    else if (section() === "sessions") await saveSettings("sessions");
    else if (section() === "scheduling") await saveSettings("scheduling");
    else if (section() === "prompts") await savePrompts();
    else await saveStore();
  };

  const canSubmit = () => {
    if (!props.canSave || saving()) return false;
    if (section() === "delivery") return Boolean(props.state) && Boolean(target().trim());
    if (section() === "sessions") return Boolean(sessionsPatch());
    if (section() === "scheduling") return Boolean(schedulingPatch());
    if (section() === "prompts") {
      return Boolean(props.onSaveSettings) && Boolean(promptsPatch()) && !promptDraftError();
    }
    return Boolean(storeDraft());
  };

  const SourceBadge = (p: { sourceKey: string; reset: boolean }) => (
    <em class="factory-dashboard-settings__badge">
      {p.reset ? t("factory.dashboardSettingsInherited") : sourceLabel(p.sourceKey)}
    </em>
  );

  const UseDefault = (p: { show: boolean; onUse: () => void }) => (
    <Show when={p.show}>
      <button class="btn" type="button" onClick={() => p.onUse()}>
        {t("factory.dashboardSettingsUseDefault")}
      </button>
    </Show>
  );

  return (
    <section
      class="factory-settings-page"
      aria-labelledby="factory-dashboard-settings-title"
      ref={(element) => {
        pageElement = element;
      }}
    >
      <aside class="factory-settings-page__rail">
        <button
          class="btn factory-settings-page__back"
          type="button"
          disabled={saving()}
          onClick={props.onCancel}
        >
          <span aria-hidden="true">←</span>
          <span>{t("factory.dashboardSettingsBack")}</span>
          <kbd class="factory-settings-page__hint">
            {t("factory.dashboardSettingsBackHint")}
          </kbd>
        </button>
        <div class="factory-settings-page__identity">
          <h1
            id="factory-dashboard-settings-title"
            class="factory-settings-page__title"
            tabindex="-1"
            ref={(element) => {
              titleElement = element;
            }}
          >
            {t("factory.dashboardSettingsTitle")}
          </h1>
          <Show when={props.store}>
            {(store) => <p class="factory-settings-page__store">{store().name}</p>}
          </Show>
          <p class="factory-settings-page__intro">
            {t("factory.dashboardSettingsIntro")}
          </p>
        </div>
        <nav
          class="factory-settings-page__nav"
          aria-label={t("factory.dashboardSettingsSections")}
          role="tablist"
        >
          <For each={dashboardSettingsSections}>
            {(item) => (
              <button
                type="button"
                role="tab"
                aria-selected={section() === item.id ? "true" : "false"}
                aria-controls={`factory-dashboard-settings-${item.id}`}
                onClick={() => {
                  setSection(item.id);
                }}
              >
                {item.label()}
              </button>
            )}
          </For>
        </nav>
      </aside>

      <form
        class="factory-draft factory-delivery-form factory-dashboard-settings"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <div class="factory-settings-page__scroll">
          <DashboardDeliverySettings
            props={props}
            section={section}
            initial={initial}
            saving={saving}
            mode={mode}
            setMode={setMode}
            target={target}
            setTarget={setTarget}
            pullRequestMerge={pullRequestMerge}
            setPullRequestMerge={setPullRequestMerge}
            pullRequestMethod={pullRequestMethod}
            setPullRequestMethod={setPullRequestMethod}
            execution={execution}
            setExecution={setExecution}
            trigger={trigger}
            setTrigger={setTrigger}
            integrationAgent={integrationAgent}
            setIntegrationAgent={setIntegrationAgent}
            handoff={handoff}
            setHandoff={setHandoff}
            required={required}
            setRequired={setRequired}
            independent={independent}
            setIndependent={setIndependent}
            reviewer={reviewer}
            setReviewer={setReviewer}
            maxRounds={maxRounds}
            setMaxRounds={setMaxRounds}
            reviewAgent={reviewAgent}
            setReviewAgent={setReviewAgent}
            cleanup={cleanup}
            setCleanup={setCleanup}
          />
          <DashboardStoreSettingsSections
            props={props} section={section} saving={saving}
            name={name} setName={setName} icon={icon} setIcon={setIcon}
            description={description} setDescription={setDescription}
            resetName={resetName} setResetName={setResetName} resetIcon={resetIcon}
            setResetIcon={setResetIcon} resetDescription={resetDescription}
            setResetDescription={setResetDescription} inherited={inherited}
            emptyColumnMode={emptyColumnMode} setEmptyColumnMode={setEmptyColumnMode}
            emptyColumnsInherited={emptyColumnsInherited} resetEmptyColumns={resetEmptyColumns}
            setResetEmptyColumns={setResetEmptyColumns} worktree={worktree} setWorktree={setWorktree}
            worktreeBaseRef={worktreeBaseRef} setWorktreeBaseRef={setWorktreeBaseRef}
            worktreeName={worktreeName} setWorktreeName={setWorktreeName}
            wakeUp={wakeUp} setWakeUp={setWakeUp} archiveOnDeparture={archiveOnDeparture}
            setArchiveOnDeparture={setArchiveOnDeparture} archiveIdleMs={archiveIdleMs}
            setArchiveIdleMs={setArchiveIdleMs} resetWorktree={resetWorktree}
            setResetWorktree={setResetWorktree} resetBaseRef={resetBaseRef}
            setResetBaseRef={setResetBaseRef} resetWorktreeName={resetWorktreeName}
            setResetWorktreeName={setResetWorktreeName} resetWakeUp={resetWakeUp}
            setResetWakeUp={setResetWakeUp} resetArchiveOnDeparture={resetArchiveOnDeparture}
            setResetArchiveOnDeparture={setResetArchiveOnDeparture} resetArchiveIdleMs={resetArchiveIdleMs}
            setResetArchiveIdleMs={setResetArchiveIdleMs} capacity={capacity} setCapacity={setCapacity}
            nudgeIdleMinutes={nudgeIdleMinutes} setNudgeIdleMinutes={setNudgeIdleMinutes}
            nudgeInProgressMinutes={nudgeInProgressMinutes}
            setNudgeInProgressMinutes={setNudgeInProgressMinutes} autoIntegrate={autoIntegrate}
            setAutoIntegrate={setAutoIntegrate} cleanupOrphanSessions={cleanupOrphanSessions}
            setCleanupOrphanSessions={setCleanupOrphanSessions}
            autoCloseCompletedEpics={autoCloseCompletedEpics}
            setAutoCloseCompletedEpics={setAutoCloseCompletedEpics}
            unblockWhenDependenciesClosed={unblockWhenDependenciesClosed}
            setUnblockWhenDependenciesClosed={setUnblockWhenDependenciesClosed}
            resetUnblockWhenDependenciesClosed={resetUnblockWhenDependenciesClosed}
            setResetUnblockWhenDependenciesClosed={setResetUnblockWhenDependenciesClosed}
            autoWake={autoWake}
            setAutoWake={setAutoWake} resetCapacity={resetCapacity} setResetCapacity={setResetCapacity}
            resetNudgeIdleMinutes={resetNudgeIdleMinutes}
            setResetNudgeIdleMinutes={setResetNudgeIdleMinutes}
            resetNudgeInProgressMinutes={resetNudgeInProgressMinutes}
            setResetNudgeInProgressMinutes={setResetNudgeInProgressMinutes}
            resetAutoWake={resetAutoWake} setResetAutoWake={setResetAutoWake}
            overridden={overridden} SourceBadge={SourceBadge} UseDefault={UseDefault}
          />

          <DashboardPromptSettings
            props={props}
            saving={saving}
            actionDrafts={actionDrafts}
            addAction={addAction}
            promptRowsList={promptRowsList}
            setPromptList={(element) => { promptList = element; }}
            section={section}
            selectedPrompt={selectedPrompt}
            setSelectedPrompt={setSelectedPrompt}
            promptIcon={promptIcon}
            SourceBadge={SourceBadge}
            templateReset={templateReset}
            removeAction={removeAction}
            selectedTemplate={selectedTemplate}
            promptTitles={promptTitles}
            templateDrafts={templateDrafts}
            setTemplateDrafts={setTemplateDrafts}
            setTemplateReset={setTemplateReset}
            UseDefault={UseDefault}
            overridden={overridden}
            selectedActionIndex={selectedActionIndex}
            actionIndex={actionIndex}
            updateAction={updateAction}
            moveAction={moveAction}
            promptDraftError={promptDraftError}
            resetActions={resetActions}
            setResetActions={setResetActions}
          />
        </div>
        <Show when={error()}>
          {(message) => (
            <p class="factory-delivery-form__error" role="alert">
              {message()}
            </p>
          )}
        </Show>
        <footer class="factory-settings-page__actions">
          <button class="btn" type="button" disabled={saving()} onClick={props.onCancel}>
            {t("common.cancel")}
          </button>
          <Show when={props.canSave}>
            <button class="btn primary" type="submit" disabled={!canSubmit()}>
              {saving()
                ? t("factory.dashboardSettingsSaving")
                : t("factory.dashboardSettingsSave")}
            </button>
          </Show>
        </footer>
      </form>
    </section>
  );
}
