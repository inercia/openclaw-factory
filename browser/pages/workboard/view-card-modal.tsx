/** @jsxImportSource @solidjs/web */
import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import { AgentPicker, Dialog } from "../../components/host-components.tsx";
import { icons } from "../../components/icons.tsx";
import { FactoryErrorToast } from "../../components/toast.tsx";
import { t } from "../../i18n/index.ts";
import { fetchTicketBody } from "../../lib/factory/body.ts";
import {
  inspectWorktreeDraft,
  validateWorktreeDraft,
  worktreeDraftChanged,
  type WorktreeDraftIssue,
} from "../../lib/factory/worktree-draft.ts";
import {
  changedDraftPayload,
  draftPayload,
  resetDraftState,
  factoryCardSessionKey,
} from "../../lib/workboard/card-state.ts";
import { addFactoryCardComment, saveFactoryCardDraft } from "../../lib/workboard/mutations.ts";
import { getFactoryLifecycle } from "../../lib/workboard/lifecycle.ts";
import { getFactoryState } from "../../lib/workboard/runtime.ts";
import { isAllStoresWorkspace, workspaceForId } from "../../lib/store-identity.ts";
import {
  FACTORY_PRIORITIES,
  type FactoryCard,
  type FactoryPriority,
  type FactoryStatus,
  type FactoryTemplateId,
  type FactoryUiState,
} from "../../lib/workboard/types.ts";
import { buildAssignableAgentPickerOptions } from "./agent-filter.ts";
import { DraftChoices } from "./view-draft-choices.tsx";
import { RepositoryPicker } from "./view-repository-picker.tsx";
import { WorktreeModeControl } from "./view-workspace-properties.tsx";
import { DraftDeliveryRequirements } from "./view-delivery-requirements.tsx";
import {
  canMutate,
  formatPriorityLabel,
  factoryErrorMessage,
  factoryMutationContext,
  factoryViewState,
  renderPriorityIcon,
  formatStatusLabel,
  type FactoryProps,
} from "./view-helpers.tsx";
import { liveInputValue } from "./view-input-value.ts";

const factoryCardModalTitleId = "factory-card-modal-title";
const factoryCardModalDescriptionId = "factory-card-modal-description";
export const factoryCardModalId = "factory-card-modal";
const initialDrafts = new WeakMap<FactoryUiState, string>();
type CardEditorTab = "content" | "properties" | "advanced" | "activity";

function draftFingerprint(state: FactoryUiState): string {
  const payload = draftPayload(state);
  return JSON.stringify({
    ...payload,
    workspaceId: state.draftWorkspaceId,
    title: payload.title.trim(),
    notes: payload.notes.trim(),
  });
}

// Keep keystrokes in the form's presentation scope while updating the draft owner
// synchronously for dismissal and submission.
function syncDraftTextInput(
  state: FactoryUiState,
  input: HTMLInputElement | HTMLTextAreaElement,
) {
  if (input.classList.contains("factory-draft__title")) {
    state.draftTitle = input.value;
  } else if (input.classList.contains("factory-draft__description")) {
    state.draftDescription = input.value;
  } else if (input.classList.contains("factory-draft__notes")) {
    state.draftNotes = input.value;
  } else if (input.classList.contains("factory-draft__labels")) {
    state.draftLabels = input.value;
  } else if (input.classList.contains("factory-draft__worktree")) {
    state.draftWorktree = input.value;
  } else if (input.classList.contains("factory-draft__worktree-branch")) {
    state.draftWorktreeBranch = input.value;
  } else if (input.classList.contains("factory-comments__input")) {
    state.draftCommentBody = input.value;
  } else {
    return false;
  }

  return true;
}

function defineTemplate(
  id: FactoryTemplateId,
  draftKey: string,
  labels: string,
  priority: FactoryPriority,
) {
  return { id, draftKey, labels, priority };
}

const factoryTemplates = [
  defineTemplate("bugfix", "bugfix", "fix, test", "high"),
  defineTemplate("docs", "docs", "docs", "normal"),
  defineTemplate("release", "release", "release", "urgent"),
  defineTemplate("pr_review", "prReview", "review", "normal"),
  defineTemplate("plugin", "plugin", "plugin", "normal"),
];

export function openCreateModal(
  state: FactoryUiState,
  props: Pick<FactoryProps, "agentsList" | "defaultAgentId" | "scopeAgentId">,
  status: FactoryStatus = "open",
) {
  resetDraftState(state);
  state.draftStatus = status;
  state.draftWorkspaceId = state.stores.length === 1
    ? state.stores[0]!.id
    : state.workspaceId && !isAllStoresWorkspace(state.workspaceId)
      ? state.workspaceId
      : "";
  const scopedAgentId = props.scopeAgentId?.trim();
  const defaultAgentId = props.agentsList?.defaultId?.trim() ?? props.defaultAgentId?.trim();
  const selectedAgentId = scopedAgentId
    ? scopedAgentId === defaultAgentId
      ? ""
      : scopedAgentId
    : state.agentFilter === "all" || state.agentFilter === "default"
      ? ""
      : state.agentFilter;
  if (
    selectedAgentId &&
    (props.agentsList
      ? buildAssignableAgentPickerOptions(props.agentsList, "").some(
          (agent) => agent.value === selectedAgentId,
        )
      : Boolean(scopedAgentId))
  ) {
    state.draftAgentId = selectedAgentId;
  }
  initialDrafts.set(state, draftFingerprint(state));
  state.draftOpen = true;
}

export function openEditModal(state: FactoryUiState, card: FactoryCard) {
  state.draftDiscardOpen = false;
  state.draftOpen = true;
  state.editingCardId = card.id;
  state.editingCardBase = card;
  state.draftTitle = card.title;
  // Board rows omit the body. It is loaded once the form mounts so an edit
  // cannot accidentally replace an unseen description with an empty string.
  state.draftDescriptionBase = null;
  state.draftDescription = "";
  state.draftNotes = card.notes ?? "";
  state.draftStatus = card.status;
  state.draftPriority = card.priority;
  state.draftLabels = card.labels.join(", ");
  state.draftAgentId = card.agentId ?? "";
  state.draftSessionKey = factoryCardSessionKey(card) ?? "";
  state.draftRepository = card.metadata?.tickets?.repository ?? "";
  state.draftWorktreeMode = card.metadata?.tickets?.worktreeMode ?? "managed";
  state.draftIntegrationChoice = card.metadata?.tickets?.integrationChoice ?? "";
  state.draftRequireVerification = card.metadata?.tickets?.requireVerification ?? null;
  state.draftRequireIntegration = card.metadata?.tickets?.requireIntegration ?? null;
  state.draftWorktree = card.metadata?.tickets?.worktree ?? "";
  state.draftWorktreeBranch = card.metadata?.tickets?.worktreeBranch ?? "";
  state.draftTemplateId = card.metadata?.templateId ?? "";
  state.draftCommentBody = "";
}

function applyTemplate(state: FactoryUiState, templateId: FactoryTemplateId) {
  const template = factoryTemplates.find((entry) => entry.id === templateId);
  if (!template) {
    return;
  }
  state.draftTemplateId = template.id;
  state.draftTitle = t(`factory.templateDraft.${template.draftKey}Title`);
  state.draftNotes = t(`factory.templateDraft.${template.draftKey}Notes`);
  state.draftLabels = template.labels;
  state.draftPriority = template.priority;
}

export function CardModal(props: FactoryProps) {
  const open = () => {
    void props.revision;
    return getFactoryState(props.host).draftOpen;
  };
  return (
    <Show when={open()}>
      <CardModalContent {...props} />
    </Show>
  );
}

function CardModalContent(props: FactoryProps) {
  const initialActiveElement = document.activeElement;
  const initialReturnFocusTarget =
    initialActiveElement instanceof HTMLElement && initialActiveElement !== document.body
      ? initialActiveElement
      : undefined;
  const [draftRevision, setDraftRevision] = createSignal(0);
  const [descriptionRevision, setDescriptionRevision] = createSignal(0);
  const [activeTab, setActiveTab] = createSignal<CardEditorTab>("content");
  const [descriptionStatus, setDescriptionStatus] = createSignal<
    "idle" | "loading" | "ready" | "error"
  >("idle");
  const [descriptionReload, setDescriptionReload] = createSignal(0);
  const state = factoryViewState(() => props);
  const managedWorktree = createMemo(() => {
    const base = state().editingCardBase;
    return base
      ? getFactoryLifecycle(
          base,
          props.sessions,
          props.sessionResolution,
          props.workspaceId,
        ).session?.worktree
      : undefined;
  });
  const managedIntent = createMemo(
    () => state().editingCardBase?.metadata?.tickets?.worktreeMode === "managed",
  );
  const draftTitle = () => {
    draftRevision();
    return state().draftTitle;
  };
  const commentBody = () => {
    draftRevision();
    return state().draftCommentBody;
  };
  const titleValue = liveInputValue(draftTitle);
  const descriptionValue = liveInputValue(() => {
    descriptionRevision();
    return state().draftDescription;
  });
  const notesValue = liveInputValue(() => state().draftNotes);
  const labelsValue = liveInputValue(() => state().draftLabels);
  const worktreeValue = liveInputValue(() => state().draftWorktree);
  const worktreeBranchValue = liveInputValue(() => state().draftWorktreeBranch);
  const [checkingWorktree, setCheckingWorktree] = createSignal(false);
  const [worktreeError, setWorktreeError] = createSignal<WorktreeDraftIssue | null>(null);
  const commentValue = liveInputValue(commentBody);
  const visibleError = () => factoryErrorMessage(state(), props.pageError);
  const statusOptions = () =>
    state().statuses.map((status) => ({
      value: status,
      label: formatStatusLabel(status),
    }));
  const priorityOptions = () =>
    FACTORY_PRIORITIES.map((priority) => ({
      value: priority,
      label: formatPriorityLabel(priority),
    }));
  const defaultAgentId = () => props.agentsList?.defaultId ?? props.defaultAgentId ?? "";
  const assignableAgentOptions = () =>
    buildAssignableAgentPickerOptions(props.agentsList, state().draftAgentId, defaultAgentId());
  const editing = () => Boolean(state().editingCardId);
  let descriptionRequest = 0;
  const retryDescription = () => setDescriptionReload((revision) => revision + 1);
  // The edit description follows the edited ticket, not the presentation: this
  // memo would re-read on every revision, its string value compares equal
  // (ob-3i5.71).
  const editingCardId = createMemo(() => state().editingCardId);
  createEffect(
    () => `${editingCardId() ?? ""}:${descriptionReload()}`,
    () => {
      const cardId = editingCardId();
      const request = ++descriptionRequest;
      if (!cardId) {
        setDescriptionStatus("idle");
        return;
      }
      if (!props.client || !props.connected) {
        setDescriptionStatus("error");
        return;
      }
      setDescriptionStatus("loading");
      void fetchTicketBody(props.client, cardId)
        .then((body) => {
          if (request !== descriptionRequest || editingCardId() !== cardId) return;
          const description = body.description ?? "";
          state().draftDescription = description;
          state().draftDescriptionBase = description;
          setDescriptionRevision((revision) => revision + 1);
          setDescriptionStatus("ready");
        })
        .catch(() => {
          if (request !== descriptionRequest || editingCardId() !== cardId) return;
          setDescriptionStatus("error");
        });
    },
  );
  const editingCard = () =>
    state().editingCardId
      ? (state().cards.find((card) => card.id === state().editingCardId) ?? null)
      : null;
  const comments = () => [...(editingCard()?.metadata?.comments ?? [])];
  const draftCommentBusy = () => editing() && state().busyCardIds.has(state().editingCardId ?? "");
  const draftActionsBusy = () =>
    !canMutate(props) ||
    state().loading ||
    state().dispatching ||
    state().draftSaving ||
    checkingWorktree() ||
    draftCommentBusy();
  /**
   * Validates the worktree fields before the editor submits. The shape check
   * is local; the path check reuses the Start verifier through the Gateway, so
   * an invalid checkout is refused with nothing written.
   */
  const submitDraft = async () => {
    if (draftActionsBusy()) return;
    const patch = changedDraftPayload(state());
    if (editing() && worktreeDraftChanged(patch)) {
      // An empty path clears both keys, so its stale branch is not an error.
      const draftPath = state().draftWorktree.trim();
      const draftBranch = draftPath ? state().draftWorktreeBranch.trim() : "";
      const shape = validateWorktreeDraft(draftPath, draftBranch);
      if (shape) {
        setWorktreeError(shape);
        props.onRequestUpdate?.();
        return;
      }
      const path = state().draftWorktree.trim();
      const modalState = getFactoryState(props.host);
      const workspaceId = workspaceForId(
        state().editingCardId ?? "",
        modalState.workspaceId,
        modalState.stores,
      );
      const gateway = props.requestGateway;
      if (path && (!gateway || !workspaceId)) {
        setWorktreeError({ key: "factory.worktreeUnverifiable", values: { path } });
        props.onRequestUpdate?.();
        return;
      }
      if (path && gateway && workspaceId) {
        setCheckingWorktree(true);
        try {
          const invalid = await inspectWorktreeDraft(
            { request: gateway },
            workspaceId,
            path,
            state().draftWorktreeBranch,
          );
          if (invalid) {
            setWorktreeError(invalid);
            props.onRequestUpdate?.();
            return;
          }
        } finally {
          setCheckingWorktree(false);
        }
      }
    }
    setWorktreeError(null);
    await saveFactoryCardDraft({
      ...factoryMutationContext(props),
      ...(props.onStoreChange ? { onStoreChange: props.onStoreChange } : {}),
    });
  };
  // Save completion resets this shared draft. Lock every edit and dismissal path
  // only for that write so stale drafts can still use Cancel to recover readiness.
  const draftDismissalBusy = () => state().draftSaving;
  const dismissDraft = () => {
    if (draftDismissalBusy()) {
      return false;
    }
    const changed =
      state().draftCommentBody.trim() ||
      (editing()
        ? Object.keys(changedDraftPayload(state())).length > 0
        : draftFingerprint(state()) !== initialDrafts.get(state()));
    if (changed) {
      state().draftDiscardOpen = true;
      props.onRequestUpdate?.();
      return false;
    }
    resetDraftState(state());
    props.onRequestUpdate?.();
    return true;
  };
  const draftDialog = (
    <Dialog
      {...{
        returnFocusTarget: initialReturnFocusTarget,
        label: editing() ? t("factory.editCard") : t("factory.newCard"),
        description: editing() ? t("factory.editCardHelp") : t("factory.newCardHelp"),
        style:
          "--openclaw-modal-width: 700px; --openclaw-modal-max-height: calc(100dvh - 40px); --openclaw-modal-backdrop-filter: blur(1px); --openclaw-modal-backdrop-color: rgba(0, 0, 0, 0.32);",
        onCancel: dismissDraft,
      }}
    >
      <>
        <form
          id={factoryCardModalId}
          class="factory-draft factory-card-draft"
          aria-busy={draftActionsBusy() ? "true" : "false"}
          onInput={(event: InputEvent) => {
            const input = event.target;
            if (input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement) {
                if (syncDraftTextInput(state(), input)) {
                setWorktreeError(null);
                setDraftRevision((revision) => revision + 1);
              }
            }
          }}
          onSubmit={(event: SubmitEvent) => {
            event.preventDefault();
            if (draftActionsBusy()) {
              return;
            }
            void submitDraft();
          }}
        >
          <div class="factory-modal__header">
            <div>
              <h2 id={factoryCardModalTitleId}>
                {editing() ? t("factory.editCard") : t("factory.newCard")}
              </h2>
              <p id={factoryCardModalDescriptionId} class="factory-draft__accessible-label">
                {editing() ? t("factory.editCardHelp") : t("factory.newCardHelp")}
              </p>
            </div>
            <span title={t("common.cancel")}>
              <button
                class="btn btn--icon factory-modal__close"
                type="button"
                aria-label={t("common.cancel")}
                disabled={draftDismissalBusy()}
                onClick={dismissDraft}
              >
                {icons.x}
              </button>
            </span>
          </div>
          <div class="factory-draft__tabs" role="tablist" aria-label={t("factory.editCard")}>
            <button
              type="button"
              role="tab"
              id="factory-card-editor-tab-content"
              aria-controls="factory-card-editor-panel-content"
              aria-selected={activeTab() === "content" ? "true" : "false"}
              tabindex={activeTab() === "content" ? "0" : "-1"}
              onClick={() => setActiveTab("content")}
            >
              {t("factory.detailTabOverview")}
            </button>
            <button
              type="button"
              role="tab"
              id="factory-card-editor-tab-properties"
              aria-controls="factory-card-editor-panel-properties"
              aria-selected={activeTab() === "properties" ? "true" : "false"}
              tabindex={activeTab() === "properties" ? "0" : "-1"}
              onClick={() => setActiveTab("properties")}
            >
              {t("factory.detailTabDetails")}
            </button>
            <button
              type="button"
              role="tab"
              id="factory-card-editor-tab-advanced"
              aria-controls="factory-card-editor-panel-advanced"
              aria-selected={activeTab() === "advanced" ? "true" : "false"}
              tabindex={activeTab() === "advanced" ? "0" : "-1"}
              onClick={() => setActiveTab("advanced")}
            >
              {t("factory.detailTabAdvanced")}
            </button>
            <Show when={editing()}>
              <button
                type="button"
                role="tab"
                id="factory-card-editor-tab-activity"
                aria-controls="factory-card-editor-panel-activity"
                aria-selected={activeTab() === "activity" ? "true" : "false"}
                tabindex={activeTab() === "activity" ? "0" : "-1"}
                onClick={() => setActiveTab("activity")}
              >
                {t("factory.detailTabActivity")}
              </button>
            </Show>
          </div>
          <div class="factory-draft__body">
            <section
              class="factory-draft__main"
              id="factory-card-editor-panel-content"
              role="tabpanel"
              aria-labelledby="factory-card-editor-tab-content"
              hidden={activeTab() !== "content"}
            >
              <Show when={!editing() && state().stores.length > 1}>
                <label class="factory-field">
                  <span>{t("factory.fieldDestinationStore")}</span>
                  <select
                    class="settings-input factory-draft__destination-store"
                    value={state().draftWorkspaceId}
                    disabled={draftActionsBusy()}
                    required
                    onChange={(event) => {
                      state().draftWorkspaceId = event.currentTarget.value;
                      props.onRequestUpdate?.();
                    }}
                  >
                    <option value="">{t("factory.chooseDestinationStore")}</option>
                    <For each={state().stores} keyed={(store) => store.id}>
                      {(store) => (
                        <option value={store().id}>
                          {store().name?.trim() || store().id}
                        </option>
                      )}
                    </For>
                  </select>
                  <span class="factory-requirement__hint">
                    {t("factory.destinationStoreHint")}
                  </span>
                </label>
              </Show>
              <label class="factory-field">
                <span class="factory-draft__accessible-label">{t("factory.fieldTitle")}</span>
                <input
                  class="settings-input factory-draft__title"
                  autofocus
                  placeholder={t("factory.titlePlaceholder")}
                  disabled={draftActionsBusy()}
                  ref={titleValue}
                />
              </label>
              {!editing() ? (
                <div class="factory-template-strip" aria-label={t("factory.templatesLabel")}>
                  <span class="factory-template-strip__label">
                    {t("factory.suggestionsLabel")}
                  </span>
                  <For each={factoryTemplates} keyed={(template) => template.id}>
                    {(template) => (
                      <button
                        class="factory-template-strip__suggestion"
                        type="button"
                        disabled={draftActionsBusy()}
                        onClick={() => {
                          applyTemplate(state(), template().id);
                          props.onRequestUpdate?.();
                        }}
                      >
                        {icons.plus} {t(`factory.template.${template().id}`)}
                      </button>
                    )}
                  </For>
                </div>
              ) : undefined}
              <Show when={editing()}>
                <label class="factory-field factory-draft__description-field">
                  <span>{t("factory.fieldDescription")}</span>
                  <Show when={descriptionStatus() === "loading"}>
                    <p class="factory-draft__field-status">{t("factory.bodyLoading")}</p>
                  </Show>
                  <Show
                    when={descriptionStatus() !== "error"}
                    fallback={
                      <p class="factory-draft__field-status">
                        {t("factory.bodyFailed")}{" "}
                        <button class="btn" type="button" onClick={retryDescription}>
                          {t("common.retry")}
                        </button>
                      </p>
                    }
                  >
                    <textarea
                      class="settings-input factory-draft__description"
                      rows="12"
                      placeholder={t("factory.fieldDescription")}
                      disabled={draftActionsBusy() || descriptionStatus() !== "ready"}
                      ref={descriptionValue}
                    />
                  </Show>
                </label>
              </Show>
              <label class="factory-field">
                <span class="factory-draft__accessible-label">{t("factory.fieldNotes")}</span>
                <textarea
                  class="settings-input factory-draft__notes"
                  rows="3"
                  placeholder={t("factory.notesPlaceholder")}
                  disabled={draftActionsBusy()}
                  ref={notesValue}
                />
              </label>
            </section>
            <section
              class="factory-draft__meta"
              id="factory-card-editor-panel-properties"
              role="tabpanel"
              aria-labelledby="factory-card-editor-tab-properties"
              hidden={activeTab() !== "properties"}
            >
              <DraftChoices<FactoryStatus>
                {...{
                  name: "status",
                  value: state().draftStatus,
                  options: statusOptions(),
                  label: t("factory.fieldStatus"),
                  onChange: (value) => {
                    state().draftStatus = value;
                    props.onRequestUpdate?.();
                  },
                  disabled: draftActionsBusy(),
                }}
              />
              <div class="factory-field">
                <span>{t("factory.fieldRepository")}</span>
                <RepositoryPicker
                  {...{
                    workspaceId: editing()
                      ? state().workspaceId
                      : state().draftWorkspaceId || undefined,
                    value: state().draftRepository,
                    request: props.requestGateway,
                    disabled: draftActionsBusy(),
                    onChange: (value: string) => {
                      state().draftRepository = value;
                      props.onRequestUpdate?.();
                    },
                  }}
                />
              </div>
              <div class="factory-field">
                <span>{t("factory.fieldAgent")}</span>
                <AgentPicker
                  {...{
                    options: assignableAgentOptions(),
                    value: state().draftAgentId,
                    accessibleLabel: t("factory.fieldAgent"),
                    disabled: draftActionsBusy(),
                    onSelect: (value: string) => {
                      state().draftAgentId = value;
                      props.onRequestUpdate?.();
                    },
                  }}
                  class="factory-agent-select"
                />
              </div>
              <DraftChoices<FactoryPriority>
                {...{
                  name: "priority",
                  value: state().draftPriority,
                  options: priorityOptions(),
                  renderIcon: renderPriorityIcon,
                  label: t("factory.fieldPriority"),
                  onChange: (value) => {
                    state().draftPriority = value;
                    props.onRequestUpdate?.();
                  },
                  disabled: draftActionsBusy(),
                }}
              />
              <label class="factory-field">
                <span>{t("factory.fieldLabels")}</span>
                <input
                  class="settings-input factory-draft__labels"
                  spellcheck="false"
                  placeholder={t("factory.labelsPlaceholder")}
                  disabled={draftActionsBusy()}
                  ref={labelsValue}
                />
              </label>
            </section>
            <section
              class="factory-draft__meta factory-draft__advanced"
              id="factory-card-editor-panel-advanced"
              role="tabpanel"
              aria-labelledby="factory-card-editor-tab-advanced"
              hidden={activeTab() !== "advanced"}
            >
              <label class="factory-field">
                <span>{t("factory.fieldIntegration")}</span>
                <select
                  class="settings-input"
                  value={state().draftIntegrationChoice}
                  disabled={draftActionsBusy()}
                  onChange={(event) => {
                    state().draftIntegrationChoice = event.currentTarget.value as
                      "merge" | "pull_request" | "none" | "";
                    props.onRequestUpdate?.();
                  }}
                >
                  <option value="">{t("factory.integrationInherit")}</option>
                  <option value="merge">{t("factory.integrationMerge")}</option>
                  <option value="pull_request">{t("factory.integrationPullRequest")}</option>
                  <option value="none">{t("factory.integrationNone")}</option>
                </select>
                <span class="factory-requirement__hint">
                  {state().draftIntegrationChoice === "none"
                    ? t("factory.integrationMethodNoneHint")
                    : t("factory.integrationMethodHint")}
                </span>
              </label>
              <DraftDeliveryRequirements
                factory={props}
                {...(state().editingCardBase ? { card: state().editingCardBase! } : {})}
                overrides={() => ({
                  ...(state().draftRequireVerification !== null
                    ? { requireVerification: state().draftRequireVerification! }
                    : {}),
                  ...(state().draftRequireIntegration !== null
                    ? { requireIntegration: state().draftRequireIntegration! }
                    : {}),
                })}
                method={state().draftIntegrationChoice}
                disabled={draftActionsBusy()}
                onChange={(field, value) => {
                  if (field === "requireVerification") state().draftRequireVerification = value;
                  else state().draftRequireIntegration = value;
                  setDraftRevision((revision) => revision + 1);
                  props.onRequestUpdate?.();
                }}
              />
              <label class="factory-field">
                <span>{t("factory.fieldWorktreeMode")}</span>
                <WorktreeModeControl
                  {...{
                    value: state().draftWorktreeMode,
                    disabled: draftActionsBusy() || !state().draftRepository.trim(),
                    onChange: (value) => {
                      state().draftWorktreeMode = value;
                      props.onRequestUpdate?.();
                    },
                  }}
                />
              </label>
              <Show when={editing() && managedIntent()}>
                <div class="factory-field factory-draft__managed-worktree">
                  <span>{t("factory.fieldManagedWorktree")}</span>
                  <strong>{t("factory.managedWorktreeProvisionedAtStart")}</strong>
                  <Show when={managedWorktree()?.repoRoot}>
                    {(path) => (
                      <code class="factory-draft__managed-worktree-path" title={path()}>
                        {path()}
                      </code>
                    )}
                  </Show>
                  <Show when={managedWorktree()?.branch}>
                    {(branch) => <span class="factory-chip">{branch()}</span>}
                  </Show>
                </div>
              </Show>
              <Show when={editing() && managedIntent() && (state().draftWorktree || state().draftWorktreeBranch)}>
                <div class="factory-field factory-draft__legacy-worktree">
                  <span>{t("factory.fieldLegacyWorktree")}</span>
                  <code>{state().draftWorktree}</code>
                  <Show when={state().draftWorktreeBranch}>
                    <span class="factory-chip">{state().draftWorktreeBranch}</span>
                  </Show>
                  <p>{t("factory.legacyWorktreeIgnored")}</p>
                  <button
                    class="btn factory-draft__clear-legacy-worktree"
                    type="button"
                    disabled={draftActionsBusy()}
                    onClick={() => {
                      state().draftWorktree = "";
                      state().draftWorktreeBranch = "";
                      setWorktreeError(null);
                      setDraftRevision((revision) => revision + 1);
                      props.onRequestUpdate?.();
                    }}
                  >
                    {t("factory.clearLegacyWorktree")}
                  </button>
                </div>
              </Show>
              <Show when={editing() && !managedIntent() && !managedWorktree()?.repoRoot}>
                <label class="factory-field">
                  <span>{t("factory.fieldWorktree")}</span>
                  <input
                    class="settings-input factory-draft__worktree"
                    spellcheck="false"
                    placeholder={t("factory.worktreePlaceholder")}
                    disabled={draftActionsBusy()}
                    ref={worktreeValue}
                  />
                </label>
                <label class="factory-field">
                  <span>{t("factory.fieldWorktreeBranch")}</span>
                  <input
                    class="settings-input factory-draft__worktree-branch"
                    spellcheck="false"
                    placeholder={t("factory.worktreeBranchPlaceholder")}
                    disabled={draftActionsBusy()}
                    ref={worktreeBranchValue}
                  />
                </label>
                <Show when={worktreeError()}>
                  {(issue) => (
                    <p class="factory-field factory-draft__worktree-error" role="alert">
                      {t(issue().key, issue().values)}
                    </p>
                  )}
                </Show>
              </Show>
            </section>
            {editing() ? (
              <section
                class="factory-field factory-field--wide"
                id="factory-card-editor-panel-activity"
                role="tabpanel"
                aria-labelledby="factory-card-editor-tab-activity"
                aria-describedby="factory-card-comments-title"
                hidden={activeTab() !== "activity"}
              >
                <span id="factory-card-comments-title">
                  {t("factory.badgeComments", { count: String(comments().length) })}
                </span>
                {comments().length ? (
                  <ol>
                    <For each={[...comments()]} keyed={(comment) => comment.id}>
                      {(comment) => <li>{comment().body}</li>}
                    </For>
                  </ol>
                ) : undefined}
                <textarea
                  class="settings-input factory-comments__input"
                  aria-labelledby="factory-card-comments-title"
                  maxlength="2000"
                  disabled={draftActionsBusy()}
                  ref={commentValue}
                />
                <div class="factory-modal__actions">
                  <button
                    class="btn factory-comments__submit"
                    type="button"
                    disabled={draftActionsBusy() || !commentBody().trim()}
                    onClick={() => {
                      void addFactoryCardComment(factoryMutationContext(props));
                    }}
                  >
                    {icons.plus} {t("common.create")}
                  </button>
                </div>
              </section>
            ) : undefined}
          </div>
          <openclaw-modal-actions class="factory-modal__actions">
            <button
              class="btn"
              type="button"
              disabled={draftDismissalBusy()}
              onClick={dismissDraft}
            >
              {t("common.cancel")}
            </button>
            <button
              class="btn primary factory-draft__submit"
              disabled={draftActionsBusy() || !draftTitle().trim()}
            >
              {editing() ? t("common.save") : t("common.create")}
            </button>
          </openclaw-modal-actions>
        </form>
        <FactoryErrorToast
          owner={state()}
          error={visibleError()}
          {...{
            hidden: state().draftDiscardOpen,
          }}
        />
      </>
    </Dialog>
  );
  const keepEditing = () => {
    state().draftDiscardOpen = false;
    props.onRequestUpdate?.();
  };
  const discardTitle = () =>
    editing() ? t("factory.discardChangesTitle") : t("factory.discardCardTitle");
  return (
    <>
      {draftDialog}
      {state().draftDiscardOpen ? (
        <CardDiscardDialog
          {...{
            title: discardTitle(),
            onKeepEditing: keepEditing,
            onDiscard: () => {
              if (state().draftSaving) {
                return;
              }
              resetDraftState(state());
              props.onRequestUpdate?.();
            },
            error: <FactoryErrorToast owner={state()} error={visibleError()} />,
          }}
        />
      ) : undefined}
    </>
  );
}

export function CardDiscardDialog(props: {
  title: string;
  onKeepEditing: () => void;
  onDiscard: () => void;
  error?: import("@solidjs/web").JSX.Element;
}) {
  return (
    <Dialog
      {...{
        label: props.title,
        description: t("factory.discardDraftHelp"),
        style:
          "--openclaw-modal-width: 400px; --openclaw-modal-backdrop-filter: none; --openclaw-modal-backdrop-color: rgba(0, 0, 0, 0.24);",
        onCancel: () => {
          props.onKeepEditing();
          return true;
        },
      }}
    >
      <>
        <section class="factory-discard">
          <h2>{props.title}</h2>
          <p>{t("factory.discardDraftHelp")}</p>
          <openclaw-modal-actions class="factory-discard__actions">
            <button class="btn" type="button" autofocus onClick={() => props.onKeepEditing()}>
              {t("factory.keepEditing")}
            </button>
            <button class="btn danger" type="button" onClick={() => props.onDiscard()}>
              {t("factory.discardDraft")}
            </button>
          </openclaw-modal-actions>
        </section>
        {props.error ?? undefined}
      </>
    </Dialog>
  );
}
