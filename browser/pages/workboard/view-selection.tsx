/** @jsxImportSource @solidjs/web */
import { normalizeUniqueTrimmedStringList } from "openclaw/plugin-sdk/string-coerce-runtime";
import { createMemo, Show } from "solid-js";
import { Dialog, SelectPicker } from "../../components/host-components.tsx";
import { icons } from "../../components/icons.tsx";
import { FactoryErrorToast } from "../../components/toast.tsx";
import { factoryHost } from "../../host.ts";
import { t } from "../../i18n/index.ts";
import { bulkStoreBoundaryError } from "../../lib/store-identity.ts";
import { isActiveFactoryCard } from "../../lib/workboard/card-state.ts";
import { matchesFactoryCardScope as matchesFactoryScope } from "../../lib/workboard/card-filter.ts";
import { isEpicCard } from "../../lib/workboard/cascade.ts";
import {
  loadScopePlan,
  type ScopePlan,
  type ScopeRoot,
} from "../../lib/workboard/descendants.ts";
import { updateFactoryCardProperties } from "../../lib/workboard/mutations.ts";
import { getFactoryState } from "../../lib/workboard/runtime.ts";
import {
  applyArchivePlan,
  applyDeletePlan,
  applyMovePlan,
  refreshAfterCascade,
} from "../../lib/workboard/scope-cascade.ts";
import {
  FACTORY_PRIORITIES,
  type FactoryBulkDialog,
  type FactoryBulkScopeKind,
  type FactoryCard,
  type FactoryCascadeReport,
  type FactoryStatus,
} from "../../lib/workboard/types.ts";
import { buildAssignableAgentPickerOptions } from "./agent-filter.ts";
import { DraftChoices } from "./view-draft-choices.tsx";
import {
  canMutate,
  formatPriorityLabel,
  factoryCascadeContext,
  factoryErrorMessage,
  factoryMutationContext,
  factoryViewState,
  renderPriorityIcon,
  formatStatusLabel,
  type FactoryProps,
} from "./view-helpers.tsx";
import { liveInputValue } from "./view-input-value.ts";
import { ScopeReport } from "./view-scope-report.tsx";
const KEEP_AGENT = "factory:keep-agent";
type CardPatch = Partial<Pick<FactoryCard, "priority" | "labels" | "agentId">>;
type BulkScopeRequest =
  | {
      kind: "move";
      status: FactoryStatus;
    }
  | {
      kind: "archive" | "delete";
    };
type BulkScopeDialog = Extract<FactoryBulkDialog, { kind: FactoryBulkScopeKind }>;
const selectionScopes = new WeakMap<object, string>();
export function matchesFactoryCardScope(props: FactoryProps, card: FactoryCard): boolean {
  const state = getFactoryState(props.host);
  return matchesFactoryScope(card, {
    boardFilter: state.boardFilter,
    defaultAgentId: props.agentsList?.defaultId ?? props.defaultAgentId,
    scopeAgentId: props.scopeAgentId,
    agentFilter: state.agentFilter,
    showAgentFilter: props.showAgentFilter !== false,
  });
}
export function reconcileSelectionScope(factory: FactoryProps) {
  const state = getFactoryState(factory.host);
  const scope = JSON.stringify([
    state.boardFilter,
    factory.scopeAgentId ?? null,
    factory.agentsList?.defaultId ?? factory.defaultAgentId ?? null,
    factory.showAgentFilter === false ? null : state.agentFilter,
  ]);
  const previous = selectionScopes.get(factory.host);
  if (previous !== undefined && previous !== scope) {
    state.selectedCardIds = new Set();
    state.bulkDialog = null;
    state.bulkResult = null;
  }
  selectionScopes.set(factory.host, scope);
  const eligible = new Set(
    state.cards
      .filter((card) => isActiveFactoryCard(card) && matchesFactoryCardScope(factory, card))
      .map((card) => card.id),
  );
  for (const id of state.selectedCardIds) {
    if (!eligible.has(id)) {
      state.selectedCardIds.delete(id);
    }
  }
  const dialog = state.bulkDialog;
  if (!dialog) return;
  // A confirmed scope is a frozen decision. Once it is running or has a
  // report, the cards it names may already be gone from the board; only the
  // reading and confirmation stages still follow the live selection.
  if (dialog.kind !== "edit" && dialog.stage !== "reading" && dialog.stage !== "confirm") {
    return;
  }
  const remaining = dialog.cardIds.filter((id) => eligible.has(id));
  if (dialog.kind !== "edit" && remaining.length !== dialog.cardIds.length) {
    state.bulkDialog = null;
    return;
  }
  dialog.cardIds = remaining;
  dialog.observedCards = dialog.observedCards.filter((card) => remaining.includes(card.id));
  if (!remaining.length) {
    state.bulkDialog = null;
  }
}
function scopeRootsOf(cards: readonly FactoryCard[]): ScopeRoot[] {
  return cards.map((card) => ({
    id: card.id,
    title: card.title,
    status: card.status,
    observedUpdatedAt: card.updatedAt,
  }));
}
async function applyBulkEdit(
  props: FactoryProps,
  cardIds: string[],
  patchFor: (card: FactoryCard) => CardPatch,
  observedCards = getFactoryState(props.host).cards.filter((card) => cardIds.includes(card.id)),
) {
  const state = getFactoryState(props.host);
  const boundaryError = bulkStoreBoundaryError(cardIds, state.workspaceId, state.stores);
  if (boundaryError) {
    state.error = boundaryError;
    props.onRequestUpdate?.();
    return;
  }
  if (
    !props.client ||
    !props.connected ||
    !canMutate(props) ||
    state.loading ||
    state.dispatching ||
    state.draftSaving ||
    state.bulkSaving
  ) {
    return;
  }
  const owner = factoryHost();
  const selection = state.selectedCardIds;
  const board = state.boardFilter;
  const agentScope = owner.agents.scopeId;
  const localAgent = state.agentFilter;
  const observations = new Map(observedCards.map((card) => [card.id, card]));
  state.bulkSaving = true;
  state.bulkResult = null;
  state.error = null;
  let completed = 0;
  let skipped = 0;
  let conflicts = 0;
  props.onRequestUpdate?.();
  try {
    for (const cardId of cardIds) {
      if (
        selection !== state.selectedCardIds ||
        board !== state.boardFilter ||
        agentScope !== owner.agents.scopeId ||
        localAgent !== state.agentFilter ||
        owner.signal.aborted ||
        !owner.connection.connected ||
        !owner.connection.canWrite ||
        !canMutate(props)
      ) {
        state.error = t("factory.bulkUnavailable");
        break;
      }
      const card = state.cards.find((entry) => entry.id === cardId);
      if (
        !card ||
        !isActiveFactoryCard(card) ||
        !matchesFactoryCardScope(props, card) ||
        !state.selectedCardIds.has(cardId)
      ) {
        selection.delete(cardId);
        continue;
      }
      const observed = observations.get(cardId);
      if (!observed) {
        state.error = t("factory.bulkUnavailable");
        break;
      }
      // A ticket another action already owns is skipped, not waited for: the
      // rest of the selection still completes and the report names the skip.
      if (state.busyCardIds.has(cardId)) {
        skipped += 1;
        continue;
      }
      const patch = patchFor(observed);
      let conflict = false;
      const applied =
        Object.keys(patch).length === 0 ||
        (await updateFactoryCardProperties({
          ...factoryMutationContext(props),
          card: observed,
          patch,
          // A bulk edit stays one write per selected ticket; cascade is an
          // explicit action on the epic card, where its plan is confirmed.
          cascade: false,
          // The batch owns the report; the record never leaves a global error.
          quiet: true,
          onWriteOutcome: (outcome) => {
            conflict = outcome.status === "conflict";
          },
        }));
      if (!applied) {
        if (conflict) conflicts += 1;
        state.error ??= t("factory.bulkUnavailable");
        break;
      }
      completed += 1;
      selection.delete(cardId);
    }
    if (selection !== state.selectedCardIds) {
      return;
    }
    const result = { completed, skipped, conflicts, total: cardIds.length };
    state.bulkResult = result;
    if (state.error) {
      state.error = `${bulkResultText(result)} ${state.error}`;
      if (state.bulkDialog) {
        state.bulkDialog.cardIds = cardIds.filter((id) => state.selectedCardIds.has(id));
        state.bulkDialog.observedCards = state.cards.filter((card) =>
          state.bulkDialog?.cardIds.includes(card.id),
        );
      }
    } else {
      state.bulkDialog = null;
    }
  } finally {
    state.bulkSaving = false;
    props.onRequestUpdate?.();
  }
}
/**
 * The one wording for a batch result. Skips and conflicts are only named when
 * they happened, so a clean batch keeps its short sentence.
 */
export function bulkResultText(result: {
  completed: number;
  skipped: number;
  conflicts: number;
  total: number;
}): string {
  const head = t("factory.bulkResult", {
    completed: String(result.completed),
    total: String(result.total),
  });
  if (!result.skipped && !result.conflicts) return head;
  return `${head} ${t("factory.bulkResultDetail", {
    skipped: String(result.skipped),
    conflicts: String(result.conflicts),
  })}`;
}

function reportHasProblems(report: FactoryCascadeReport): boolean {
  return Boolean(report.conflicts.length || report.failed.length || report.skipped.length);
}
async function applyBulkScope(props: FactoryProps, dialog: BulkScopeDialog) {
  const state = getFactoryState(props.host);
  const boundaryError = bulkStoreBoundaryError(dialog.cardIds, state.workspaceId, state.stores);
  if (boundaryError) {
    state.error = boundaryError;
    props.onRequestUpdate?.();
    return;
  }
  const plan = dialog.plan;
  const includeDescendants = dialog.includeDescendants;
  if (
    !plan ||
    includeDescendants === null ||
    dialog.stage !== "confirm" ||
    !props.client ||
    !props.connected ||
    !canMutate(props) ||
    state.loading ||
    state.dispatching ||
    state.draftSaving ||
    state.bulkSaving
  ) {
    return;
  }
  if (dialog.kind === "move" && !dialog.targetStatus) {
    return;
  }
  state.bulkSaving = true;
  state.error = null;
  state.bulkResult = null;
  dialog.stage = "running";
  props.onRequestUpdate?.();
  const context = factoryCascadeContext(props);
  try {
    const targetStatus = dialog.targetStatus;
    const report =
      dialog.kind === "delete"
        ? await applyDeletePlan(context, plan, { includeDescendants })
        : dialog.kind === "archive"
          ? await applyArchivePlan(context, plan, { includeDescendants, revalidate: true })
          : await applyMovePlan(context, plan, targetStatus ?? "open", {
              includeDescendants,
              revalidate: true,
            });
    dialog.report = report;
    dialog.stage = "done";
    // A record that landed or was already in the target state needs no
    // selection; a skipped or failed card stays selected for a retry.
    const settled = new Set([
      ...report.moved,
      ...report.archived,
      ...report.deleted,
      ...report.unchanged,
    ]);
    for (const id of dialog.cardIds) {
      if (settled.has(id)) state.selectedCardIds.delete(id);
    }
    state.bulkResult = {
      completed: dialog.cardIds.filter((id) => settled.has(id)).length,
      skipped: report.skipped.length,
      conflicts: report.conflicts.length,
      total: dialog.cardIds.length,
    };
    await refreshAfterCascade(context);
  } catch (error) {
    dialog.stage = "confirm";
    state.error = error instanceof Error ? error.message : String(error);
  } finally {
    state.bulkSaving = false;
    props.onRequestUpdate?.();
  }
}
/**
 * The one entry point for a bulk move, archive or delete: read the union of
 * the selected cards and their descendants, then either apply a leaf-only
 * action immediately or ask for the same scope the single-card path asks.
 */
async function requestBulkScope(
  props: FactoryProps,
  cardIds: string[],
  request: BulkScopeRequest,
) {
  const state = getFactoryState(props.host);
  const boundaryError = bulkStoreBoundaryError(cardIds, state.workspaceId, state.stores);
  if (boundaryError) {
    state.error = boundaryError;
    props.onRequestUpdate?.();
    return;
  }
  if (
    !props.client ||
    !props.connected ||
    !canMutate(props) ||
    state.loading ||
    state.dispatching ||
    state.draftSaving ||
    state.bulkSaving
  ) {
    return;
  }
  const observedCards = state.cards.filter((card) => cardIds.includes(card.id));
  if (observedCards.length !== cardIds.length) {
    return;
  }
  const board = state.boardFilter;
  const agentScope = factoryHost().agents.scopeId;
  const localAgent = state.agentFilter;
  const stillSelected = () => {
    const current = getFactoryState(props.host);
    return (
      current.boardFilter === board &&
      factoryHost().agents.scopeId === agentScope &&
      current.agentFilter === localAgent &&
      cardIds.every((id) => current.selectedCardIds.has(id))
    );
  };
  const reading: BulkScopeDialog = {
    kind: request.kind,
    cardIds,
    observedCards,
    ...(request.kind === "move" ? { targetStatus: request.status } : {}),
    plan: null,
    stage: "reading",
    includeDescendants: null,
  };
  // Delete always asks, and the existing delete dialog can show its reading
  // state while the descendants are fetched. Move and archive keep their
  // immediate leaf path, so they wait for that read before opening anything.
  if (request.kind === "delete") {
    state.bulkDialog = reading;
    state.error = null;
    state.bulkResult = null;
    props.onRequestUpdate?.();
  }
  let plan: ScopePlan;
  try {
    plan = await loadScopePlan(props.client, scopeRootsOf(observedCards));
  } catch {
    if (state.bulkDialog === reading) state.bulkDialog = null;
    state.error = t("factory.bulkScopeReadFailed");
    props.onRequestUpdate?.();
    return;
  }
  if (!stillSelected()) {
    if (state.bulkDialog === reading) state.bulkDialog = null;
    props.onRequestUpdate?.();
    return;
  }
  // Delete showed its reading state in the dialog the person may have
  // cancelled; move and archive must not replace an overlay opened meanwhile.
  if (request.kind === "delete" ? state.bulkDialog !== reading : state.bulkDialog !== null) {
    return;
  }
  const dialog: BulkScopeDialog = {
    ...reading,
    plan,
    stage: "confirm",
    // A plan without descendants has nothing to choose; an incomplete read
    // never offers the include option, so only the selected cards can be
    // changed.
    includeDescendants: plan.records.length ? null : false,
  };
  if (state.bulkDialog === reading) {
    Object.assign(reading, dialog);
    props.onRequestUpdate?.();
    return;
  }
  const leaf = !plan.records.length && !plan.incomplete;
  if (request.kind !== "delete" && leaf) {
    // A leaf action keeps the old immediate flow, so it never paints a dialog
    // just to close it. A problem still leaves the report on screen.
    state.bulkResult = null;
    state.error = null;
    await applyBulkScope(props, dialog);
    if (dialog.report && reportHasProblems(dialog.report)) {
      state.bulkDialog = dialog;
    }
    props.onRequestUpdate?.();
    return;
  }
  state.bulkDialog = dialog;
  props.onRequestUpdate?.();
}
function agentOptions(factory: FactoryProps) {
  return buildAssignableAgentPickerOptions(
    factory.agentsList ?? null,
    "",
    factory.agentsList?.defaultId ?? factory.defaultAgentId ?? undefined,
  ).map((option) =>
    Object.assign({}, option, {
      description: option.badge,
    }),
  );
}
export function SelectionActions(input: {
  factory: FactoryProps;
  focusSelectedCard: () => void;
}) {
  const state = factoryViewState(() => input.factory);
  const cardIds = createMemo(() =>
    state()
      .cards.filter((card) => state().selectedCardIds.has(card.id))
      .map((card) => card.id),
  );
  // A busy ticket no longer blocks the whole selection: the batch skips it and
  // reports the skip instead of waiting for it (ob-3i5.226.5).
  const busy = createMemo(
    () => state().loading || state().dispatching || state().bulkSaving || state().draftSaving,
  );
  const disabled = createMemo(
    () => !canMutate(input.factory) || !input.factory.connected || busy(),
  );
  const openEdit = () => {
    state().error = null;
    const observedCards = state().cards.filter((card) => cardIds().includes(card.id));
    state().bulkDialog = {
      kind: "edit",
      cardIds: cardIds(),
      observedCards,
      priority: "",
      agentId: KEEP_AGENT,
      labels: "",
      labelMode: "keep",
    };
    input.factory.onRequestUpdate?.();
  };
  return (
    <div
      class="factory-selection"
      role="group"
      aria-label={t("factory.selectionLabel")}
      aria-busy={state().bulkSaving ? "true" : "false"}
    >
      <span class="factory-selection__count" role="status">
        {t(cardIds().length === 1 ? "factory.selectedCountOne" : "factory.selectedCount", {
          count: String(cardIds().length),
        })}
      </span>
      <SelectPicker
        {...{
          value: "",
          accessibleLabel: t("factory.bulkMoveLabel"),
          disabled: disabled(),
          options: [
            {
              value: "",
              label: t("factory.bulkMoveLabel"),
              disabled: true,
            },
            ...state().statuses.map((status) => ({
              value: status,
              label: formatStatusLabel(status),
            })),
          ],
          onSelect: (value) => {
            const status = state().statuses.find((entry) => entry === value);
            if (status) {
              void requestBulkScope(input.factory, cardIds(), {
                kind: "move",
                status,
              });
            }
          },
        }}
        class={"factory-selection__picker"}
      />
      <SelectPicker
        {...{
          value: KEEP_AGENT,
          accessibleLabel: t("factory.bulkAssign"),
          disabled: disabled(),
          options: [
            {
              value: KEEP_AGENT,
              label: t("factory.bulkAssign"),
              disabled: true,
            },
            ...agentOptions(input.factory),
          ],
          onSelect: (agentId) => {
            if (agentOptions(input.factory).some((option) => option.value === agentId)) {
              void applyBulkEdit(input.factory, cardIds(), () => ({
                agentId,
              }));
            }
          },
        }}
        class={"factory-selection__picker"}
      />
      <button class="btn" type="button" disabled={disabled()} onClick={openEdit}>
        {icons.edit}
        <span>{t("factory.bulkEdit")}</span>
      </button>
      <span class="factory-selection__separator" aria-hidden="true" />
      <button
        class="btn"
        type="button"
        disabled={disabled()}
        onClick={() =>
          void requestBulkScope(input.factory, cardIds(), {
            kind: "archive",
          })
        }
      >
        {icons.archive}
        <span>{t("factory.bulkArchive")}</span>
      </button>
      <button
        class="btn factory-selection__delete"
        type="button"
        disabled={disabled()}
        onClick={() =>
          void requestBulkScope(input.factory, cardIds(), {
            kind: "delete",
          })
        }
      >
        {icons.trash}
        <span>{t("factory.bulkDelete")}</span>
      </button>
      <button
        class="btn btn--icon factory-selection__clear"
        type="button"
        title={t("factory.clearSelection")}
        aria-label={t("factory.clearSelection")}
        disabled={busy()}
        onClick={() => {
          input.focusSelectedCard();
          state().selectedCardIds.clear();
          input.factory.onRequestUpdate?.();
        }}
      >
        {icons.x}
      </button>
    </div>
  );
}
function editPatch(
  draft: Extract<
    FactoryBulkDialog,
    {
      kind: "edit";
    }
  >,
  card: FactoryCard,
): CardPatch {
  const patch: CardPatch = {};
  if (draft.priority) {
    patch.priority = draft.priority;
  }
  if (draft.agentId !== KEEP_AGENT) {
    patch.agentId = draft.agentId;
  }
  const labels = normalizeUniqueTrimmedStringList(draft.labels.split(","));
  switch (draft.labelMode) {
    case "keep":
      break;
    case "add":
      patch.labels = [...new Set([...card.labels, ...labels])];
      break;
    case "replace":
      patch.labels = labels;
      break;
    case "remove":
      patch.labels = card.labels.filter((label) => !labels.includes(label));
      break;
  }
  return patch;
}
export function SelectionDialog(props: { factory: FactoryProps }) {
  const draft = () => {
    void props.factory.revision;
    return getFactoryState(props.factory.host).bulkDialog;
  };
  return (
    <Show when={draft()} keyed>
      {(current) =>
        current.kind === "edit" ? (
          <BulkEditDialog factory={props.factory} draft={current} />
        ) : (
          <BulkScopeDialog factory={props.factory} draft={current} />
        )
      }
    </Show>
  );
}
function SelectionLabelsInput(props: {
  draft: Extract<
    FactoryBulkDialog,
    {
      kind: "edit";
    }
  >;
  disabled: boolean;
}) {
  const bindValue = liveInputValue(() => props.draft.labels);
  return (
    <input
      class="settings-input"
      aria-label={t("factory.fieldLabels")}
      placeholder={t("factory.bulkLabelsPlaceholder")}
      ref={bindValue}
      disabled={props.disabled}
      onInput={(event) => {
        props.draft.labels = event.currentTarget.value;
      }}
    />
  );
}
function BulkEditDialog(props: {
  factory: FactoryProps;
  draft: Extract<FactoryBulkDialog, { kind: "edit" }>;
}) {
  const state = factoryViewState(() => props.factory);
  const draft = () => {
    void props.factory.revision;
    return props.draft;
  };
  const title = () => t("factory.bulkEditTitle", { count: String(draft().cardIds.length) });
  const changed = () =>
    Boolean(
      draft().priority || draft().agentId !== KEEP_AGENT || draft().labelMode !== "keep",
    );
  const close = () => {
    if (state().bulkSaving) {
      return false;
    }
    state().bulkDialog = null;
    props.factory.onRequestUpdate?.();
    return true;
  };
  const save = () => {
    const current = draft();
    void applyBulkEdit(
      props.factory,
      current.cardIds,
      (card) => editPatch(current, card),
      current.observedCards,
    );
  };
  return (
    <Dialog
      label={title()}
      style="--openclaw-modal-width: 460px; --openclaw-modal-backdrop-filter: none;"
      onCancel={close}
    >
      <form
        class="factory-bulk-dialog"
        onSubmit={(event: SubmitEvent) => {
          event.preventDefault();
          save();
        }}
      >
        <div class="factory-modal__header">
          <h2>{title()}</h2>
          <button
            class="btn btn--icon factory-modal__close"
            type="button"
            aria-label={t("common.close")}
            disabled={state().bulkSaving}
            onClick={close}
          >
            {icons.x}
          </button>
        </div>
        <p>{t("factory.bulkEditHelp")}</p>
        <Show when={draft().observedCards.some(isEpicCard)}>
          <p class="factory-bulk-dialog__note">{t("factory.bulkEpicNote")}</p>
        </Show>
        <DraftChoices
          name="priority"
          radioName="bulk-priority"
          labelId="factory-bulk-priority-label"
          disabled={state().bulkSaving}
          value={draft().priority}
          options={FACTORY_PRIORITIES.map((value) => ({
            value,
            label: formatPriorityLabel(value),
          }))}
          renderIcon={renderPriorityIcon}
          onChange={(value) => {
            draft().priority = value;
            props.factory.onRequestUpdate?.();
          }}
          label={
            <>
              <span id="factory-bulk-priority-label">{t("factory.fieldPriority")}</span>
              <button
                class="factory-bulk-dialog__reset"
                type="button"
                disabled={state().bulkSaving || !draft().priority}
                onClick={() => {
                  draft().priority = "";
                  props.factory.onRequestUpdate?.();
                }}
              >
                {t("factory.bulkKeep")}
              </button>
            </>
          }
        />
        <div class="field">
          <span>{t("factory.fieldAgent")}</span>
          <SelectPicker
            value={draft().agentId}
            disabled={state().bulkSaving}
            accessibleLabel={t("factory.fieldAgent")}
            options={[
              {
                value: KEEP_AGENT,
                label: t("factory.bulkKeep"),
              },
              ...agentOptions(props.factory),
            ]}
            onSelect={(value) => {
              draft().agentId = value;
              props.factory.onRequestUpdate?.();
            }}
          />
        </div>
        <div class="field">
          <span>{t("factory.fieldLabels")}</span>
          <SelectPicker
            value={draft().labelMode}
            disabled={state().bulkSaving}
            accessibleLabel={t("factory.fieldLabels")}
            options={(["keep", "add", "replace", "remove"] as const).map((value) => ({
              value,
              label: t(`factory.bulkLabels_${value}`),
            }))}
            onSelect={(value) => {
              draft().labelMode =
                (["keep", "add", "replace", "remove"] as const).find(
                  (entry) => entry === value,
                ) ?? "keep";
              props.factory.onRequestUpdate?.();
            }}
          />
          <Show when={draft().labelMode !== "keep"}>
            <SelectionLabelsInput draft={draft()} disabled={state().bulkSaving} />
          </Show>
        </div>
        <openclaw-modal-actions class="factory-modal__actions">
          <button class="btn" type="button" autofocus disabled={state().bulkSaving} onClick={close}>
            {t("common.cancel")}
          </button>
          <button
            class="btn primary"
            type="submit"
            disabled={
              state().bulkSaving ||
              !changed() ||
              !props.factory.connected ||
              !canMutate(props.factory)
            }
          >
            {state().bulkSaving ? t("factory.bulkApplying") : t("factory.bulkApply")}
          </button>
        </openclaw-modal-actions>
      </form>
      <FactoryErrorToast
        owner={state()}
        error={factoryErrorMessage(state(), props.factory.pageError)}
      />
    </Dialog>
  );
}
function BulkScopeDialog(props: { factory: FactoryProps; draft: BulkScopeDialog }) {
  const state = factoryViewState(() => props.factory);
  const draft = () => {
    void props.factory.revision;
    return props.draft;
  };
  const plan = (): ScopePlan | null => draft().plan;
  const selectedCount = () => {
    const current = plan();
    if (!current) return draft().cardIds.length;
    return current.roots.length + current.records.filter((node) => node.selected).length;
  };
  const descendantCount = () => plan()?.records.length ?? 0;
  const unionCount = () => (plan()?.roots.length ?? 0) + descendantCount();
  const incomplete = () => Boolean(plan()?.incomplete);
  const nodes = () => {
    const current = plan();
    if (!current) return [];
    return [
      ...current.roots,
      ...[...current.records].sort((left, right) => left.depth - right.depth),
    ];
  };
  const title = () => {
    const current = draft();
    const count = String(selectedCount());
    if (current.kind === "archive") return t("factory.bulkArchiveTitle", { count });
    if (current.kind === "move") {
      return t("factory.bulkMoveTitle", {
        count,
        status: formatStatusLabel(current.targetStatus ?? "open"),
      });
    }
    return t("factory.bulkDeleteTitle", { count });
  };
  const help = () => {
    switch (draft().kind) {
      case "archive":
        return t("factory.bulkArchiveHelp");
      case "move":
        return t("factory.bulkMoveHelp");
      default:
        return t("factory.bulkDeleteHelp");
    }
  };
  const submitLabel = () => {
    if (state().bulkSaving) return t("factory.bulkApplying");
    switch (draft().kind) {
      case "archive":
        return t("factory.bulkArchive");
      case "move":
        return t("factory.bulkMove");
      default:
        return t("factory.bulkDelete");
    }
  };
  const close = () => {
    if (draft().stage === "running") {
      return false;
    }
    state().bulkDialog = null;
    props.factory.onRequestUpdate?.();
    return true;
  };
  const setScope = (includeDescendants: boolean) => {
    draft().includeDescendants = includeDescendants;
    props.factory.onRequestUpdate?.();
  };
  const canSubmit = () => {
    const current = draft();
    return (
      current.stage === "confirm" &&
      current.plan !== null &&
      current.includeDescendants !== null &&
      props.factory.connected &&
      canMutate(props.factory) &&
      !state().bulkSaving
    );
  };
  return (
    <Dialog
      label={title()}
      style="--openclaw-modal-width: 560px; --openclaw-modal-backdrop-filter: none;"
      onCancel={close}
    >
      <form
        class="factory-bulk-dialog"
        onSubmit={(event: SubmitEvent) => {
          event.preventDefault();
          const current = draft();
          if (canSubmit()) void applyBulkScope(props.factory, current);
        }}
      >
        <div class="factory-modal__header">
          <h2>{title()}</h2>
          <button
            class="btn btn--icon factory-modal__close"
            type="button"
            aria-label={t("common.close")}
            disabled={draft().stage === "running"}
            onClick={close}
          >
            {icons.x}
          </button>
        </div>
        <Show
          when={draft().stage === "done" && draft().report}
          fallback={
            <>
              <p>{help()}</p>
              <Show
                when={draft().stage === "reading"}
                fallback={
                  <>
                    <Show
                      when={descendantCount() > 0}
                      fallback={
                        <p>
                          {t(
                            incomplete()
                              ? "factory.bulkScopeUnknownDescendants"
                              : "factory.bulkScopeNoDescendants",
                          )}
                        </p>
                      }
                    >
                      <p>
                        {t("factory.bulkScopeUnion", {
                          selected: String(selectedCount()),
                          descendants: String(descendantCount()),
                        })}
                      </p>
                      <ul class="factory-detail__list factory-scope-list">
                        {nodes().map((node) => (
                          <li style={{ "padding-left": `${node.depth * 12}px` }}>
                            <code>{node.id}</code> {node.title} —{" "}
                            {formatStatusLabel(node.status)}
                          </li>
                        ))}
                      </ul>
                      <fieldset
                        class="factory-choice-field"
                        disabled={draft().stage !== "confirm"}
                      >
                        <legend>{t("factory.bulkScopeChoose")}</legend>
                        <div class="factory-segments">
                          <label class="factory-segment">
                            <input
                              type="radio"
                              name="factory-bulk-scope"
                              checked={draft().includeDescendants === false}
                              onChange={() => setScope(false)}
                            />
                            <span>
                              {t("factory.bulkScopeSelected", {
                                count: String(selectedCount()),
                              })}
                            </span>
                          </label>
                          <label class="factory-segment">
                            <input
                              type="radio"
                              name="factory-bulk-scope"
                              checked={draft().includeDescendants === true}
                              disabled={incomplete()}
                              onChange={() => setScope(true)}
                            />
                            <span>
                              {t("factory.bulkScopeDescendants", {
                                count: String(unionCount()),
                              })}
                            </span>
                          </label>
                        </div>
                      </fieldset>
                      <Show when={draft().includeDescendants === false}>
                        <p class="factory-scope-warning">
                          {t("factory.bulkScopeOnlyWarning", {
                            count: String(descendantCount()),
                          })}
                        </p>
                      </Show>
                      <Show when={draft().includeDescendants === true && draft().kind === "delete"}>
                        <p class="factory-scope-warning">{t("factory.scopeDeleteWarning")}</p>
                      </Show>
                    </Show>
                  </>
                }
              >
                <p>{t("factory.bulkScopeReading")}</p>
              </Show>
              <Show when={incomplete()}>
                <p class="factory-scope-warning">{t("factory.bulkScopeIncomplete")}</p>
              </Show>
            </>
          }
        >
          {(report) => <ScopeReport report={report()} />}
        </Show>
        <openclaw-modal-actions class="factory-modal__actions">
          <Show
            when={draft().stage === "done"}
            fallback={
              <>
                <button
                  class="btn"
                  type="button"
                  disabled={draft().stage === "running"}
                  onClick={close}
                >
                  {t("common.cancel")}
                </button>
                <button
                  class={draft().kind === "delete" ? "btn danger" : "btn primary"}
                  type="submit"
                  disabled={!canSubmit()}
                >
                  {submitLabel()}
                </button>
              </>
            }
          >
            <button class="btn primary" type="button" autofocus onClick={close}>
              {t("common.close")}
            </button>
          </Show>
        </openclaw-modal-actions>
      </form>
      <FactoryErrorToast
        owner={state()}
        error={factoryErrorMessage(state(), props.factory.pageError)}
      />
    </Dialog>
  );
}
