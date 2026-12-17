/** @jsxImportSource @solidjs/web */
import {
  normalizeFactorySessionsBoardSpec,
  type FactorySessionsBoardSpec,
} from "@openclaw/factory-contract";
import {
  action,
  createMemo,
  createOptimistic,
  createSignal,
  Errored,
  For,
  Loading,
  onSettled,
} from "solid-js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { AppearancePicker, Dialog } from "../../components/host-components.tsx";
import { icons } from "../../components/icons.tsx";
import { FactoryErrorToast, FactoryToast } from "../../components/toast.tsx";
import { FactoryBoardGlyph } from "../../components/workboard-board-glyph.tsx";
import { t } from "../../i18n/index.ts";
import { formatUiError } from "../../lib/format-error.ts";
import type { FactoryBoardMetadata, FactoryBoardSummary } from "../../lib/workboard/types.ts";
import { liveInputValue } from "./view-input-value.ts";

export type BoardDraft = {
  id: string;
  name: string;
  icon: string;
  color: string;
  kind: "cards" | "sessions";
  create?: boolean;
  sessions?: FactorySessionsBoardSpec;
};
const originals = new WeakMap<
  BoardDraft,
  Pick<BoardDraft, "name" | "icon" | "color" | "sessions">
>();

export function createBoardDraft(board: FactoryBoardSummary): BoardDraft {
  const fields = { name: board.name ?? board.id, icon: board.icon ?? "", color: board.color ?? "" };
  const draft: BoardDraft = {
    id: board.id,
    ...fields,
    kind: board.kind ?? "cards",
    ...(board.sessions ? { sessions: structuredClone(board.sessions) } : {}),
  };
  originals.set(draft, { ...fields, sessions: structuredClone(draft.sessions) });
  return draft;
}

export function createNewBoardDraft(): BoardDraft {
  const draft: BoardDraft = {
    id: `board-${crypto.randomUUID()}`,
    name: "",
    icon: "",
    color: "",
    kind: "cards",
    create: true,
  };
  originals.set(draft, { name: "", icon: "", color: "" });
  return draft;
}

export function BoardModal(props: {
  revision?: number;
  draft: BoardDraft;
  pageError?: string | null;
  toastOwner: object;
  client: GatewayBrowserClient | null;
  readonly canWrite: boolean;
  readonly canDelete: boolean;
  onSaved: (board: FactoryBoardMetadata) => void;
  onDeleted: () => void;
  onCancel: () => void;
  onChange: () => void;
}) {
  const initialActiveElement = document.activeElement;
  const initialReturnFocusTarget =
    initialActiveElement instanceof HTMLElement && initialActiveElement !== document.body
      ? initialActiveElement
      : undefined;
  const draft = () => {
    void props.revision;
    return props.draft;
  };
  let disposed = false;
  let busy = false;
  const [saving, setSaving] = createOptimistic(false);
  const [completion, setCompletion] = createSignal<Promise<void>>();
  const completed = createMemo(() => completion()?.then(() => null) ?? null);
  const presentSaving = action(function* (pending: Promise<void>) {
    setSaving(true);
    yield pending;
  });
  onSettled(() => () => {
    disposed = true;
  });
  const nameValue = liveInputValue(() => draft().name);
  const persist = async (initialDraft: BoardDraft, client: GatewayBrowserClient) => {
    busy = true;
    const isCurrent = () => !disposed && props.client === client;
    try {
      const sessions = initialDraft.sessions
        ? normalizeFactorySessionsBoardSpec(initialDraft.sessions)
        : undefined;
      const input: Record<string, string | string[] | boolean> = {
        id: initialDraft.id,
        ...(initialDraft.create ? { create: true } : {}),
      };
      if (initialDraft.create && initialDraft.kind === "sessions") {
        input.kind = "sessions";
      }
      const clearAppearance: string[] = [];
      const original = originals.get(initialDraft);
      for (const field of ["name", "icon", "color"] as const) {
        const value = initialDraft[field].trim();
        if (value !== original?.[field]) {
          if (!value && field !== "name") {
            clearAppearance.push(field);
          } else {
            input[field] = value;
          }
        }
      }
      if (clearAppearance.length > 0) {
        input.clearAppearance = clearAppearance;
      }
      const { board } = await client.request<{ board: FactoryBoardMetadata }>(
        "factory.boards.upsert",
        input,
      );
      if (!isCurrent()) {
        return;
      }
      if (
        sessions &&
        JSON.stringify(initialDraft.sessions?.columns) !==
          JSON.stringify(original?.sessions?.columns)
      ) {
        if (!props.canWrite) {
          throw new Error(t("factory.sessionsBoard.writeUnavailable"));
        }
        await client.request("factory.sessionsBoard.update", {
          boardId: initialDraft.id,
          patch: { columns: sessions.columns },
        });
      }
      if (isCurrent()) {
        props.onSaved(board);
      }
    } catch (error) {
      if (isCurrent()) {
        throw error;
      }
    } finally {
      busy = false;
    }
  };
  const remove = async () => {
    if (!props.client || !props.canWrite || !props.canDelete || busy || draft().create) return;
    if (!window.confirm(`${t("factory.deleteBoardConfirm")}\n\n${t("factory.deleteBoardHelp")}`)) return;
    busy = true;
    const pending = (async () => {
      await props.client!.request("factory.boards.delete", { id: draft().id });
      if (!disposed) props.onDeleted();
    })().finally(() => {
      busy = false;
    });
    void pending.catch(() => undefined);
    void setCompletion(pending);
    await Promise.resolve();
    if (!disposed) await presentSaving(pending).catch(() => undefined);
  };
  const save = async () => {
    if (!props.client || !props.canWrite || busy || !draft().name.trim()) {
      return;
    }
    const pending = persist(draft(), props.client);
    // A disconnected or disposed view must still consume its admitted write.
    void pending.catch(() => undefined);
    void setCompletion(pending);
    // Publish the new outcome before the saving transition can hold it.
    await Promise.resolve();
    if (!disposed) {
      await presentSaving(pending).catch(() => undefined);
    }
  };
  return (
    <Dialog
      {...{
        label: t(draft().create ? "factory.newBoard" : "factory.editBoard"),
        returnFocusTarget: initialReturnFocusTarget,
        style: `--openclaw-modal-width: ${draft().sessions ? "640px" : "420px"}; --openclaw-modal-backdrop-filter: blur(1px);`,
        onCancel: () => {
          if (busy) {
            return false;
          }
          props.onCancel();
          return true;
        },
      }}
    >
      <>
        <form
          class="factory-draft factory-board-draft"
          onSubmit={(event: SubmitEvent) => {
            event.preventDefault();
            void save();
          }}
        >
          <div class="factory-modal__header">
            <h2>{t(draft().create ? "factory.newBoard" : "factory.editBoard")}</h2>
            <button
              class="btn btn--icon factory-modal__close"
              type="button"
              aria-label={t("common.close")}
              disabled={saving()}
              onClick={() => props.onCancel()}
            >
              {icons.x}
            </button>
          </div>
          {draft().create ? (
            <fieldset class="factory-board-kind" disabled={saving() || !props.canWrite}>
              <legend>{t("factory.boardKind")}</legend>
              <For each={["cards", "sessions"] as const} keyed={(kind) => kind}>
                {(kind) => (
                  <label>
                    <input
                      type="radio"
                      name="board-kind"
                      value={kind()}
                      checked={draft().kind === kind()}
                      onChange={() => {
                        draft().kind = kind();
                        props.onChange();
                      }}
                    />
                    {t(
                      kind() === "cards" ? "factory.cardsBoard" : "factory.sessionsBoard.kind",
                    )}
                  </label>
                )}
              </For>
            </fieldset>
          ) : undefined}
          <div class="factory-board-draft__identity">
            <div class="factory-board-draft__preview">
              <FactoryBoardGlyph board={draft()} />
            </div>
            <label class="factory-board-draft__name">
              <span>{t("factory.boardName")}</span>
              <input
                class="settings-input"
                autofocus
                required
                maxlength="120"
                ref={nameValue}
                disabled={saving() || !props.canWrite}
                onInput={(event) => {
                  draft().name = event.currentTarget.value;
                  props.onChange();
                }}
              />
            </label>
          </div>
          <section
            class="factory-board-draft__appearance"
            aria-label={t("factory.boardAppearance")}
          >
            <AppearancePicker
              {...{
                icon: draft().icon || null,
                color: draft().color || null,
                clearable: true,
                onChange: ({ icon, color }) => {
                  draft().icon = icon ?? "";
                  draft().color = color ?? "";
                  props.onChange();
                },
              }}
              disabled={saving() || !props.canWrite}
            />
          </section>
          {draft().sessions ? (
            <SessionsEditor
              draft={draft()}
              canWrite={props.canWrite}
              saving={saving()}
              onChange={props.onChange}
              revision={props.revision}
            />
          ) : undefined}
          {draft().sessions ? (
            <Loading
              on={completion()}
              fallback={
                props.pageError && (
                  <div class="factory-sessions__warning" role="alert">
                    {props.pageError}
                  </div>
                )
              }
            >
              <Errored
                fallback={(error) => (
                  <div class="factory-sessions__warning" role="alert">
                    {formatUiError(error())}
                  </div>
                )}
              >
                {completed()}
                {props.pageError && (
                  <div class="factory-sessions__warning" role="alert">
                    {props.pageError}
                  </div>
                )}
              </Errored>
            </Loading>
          ) : undefined}
          <openclaw-modal-actions class="factory-modal__actions">
            {!draft().create && props.canDelete ? (
              <button
                class="btn danger"
                type="button"
                disabled={saving() || !props.client || !props.canWrite}
                onClick={() => void remove()}
              >
                {t("factory.deleteBoard")}
              </button>
            ) : undefined}
            <button class="btn" type="button" disabled={saving()} onClick={() => props.onCancel()}>
              {t("common.cancel")}
            </button>
            <button
              class="btn primary"
              type="submit"
              disabled={saving() || !props.client || !props.canWrite || !draft().name.trim()}
            >
              {t(draft().create ? "common.create" : "common.save")}
            </button>
          </openclaw-modal-actions>
        </form>
        {!draft().sessions ? (
          <Loading
            on={completion()}
            fallback={<FactoryErrorToast owner={props.toastOwner} error={props.pageError} />}
          >
            <Errored
              fallback={(error) => (
                <FactoryToast
                  owner={draft()}
                  message={formatUiError(error())}
                  key={completion()}
                  tone="error"
                  outcomeSource
                />
              )}
            >
              {completed()}
              <FactoryErrorToast owner={props.toastOwner} error={props.pageError} />
            </Errored>
          </Loading>
        ) : undefined}
      </>
    </Dialog>
  );
}

function SessionsEditor(props: {
  draft: BoardDraft;
  canWrite: boolean;
  saving: boolean;
  onChange: () => void;
  revision?: number;
}) {
  const spec = () => {
    void props.revision;
    return props.draft.sessions!;
  };
  const disabled = () => {
    void props.revision;
    return props.saving || !props.canWrite;
  };
  return (
    <fieldset class="factory-sessions-editor" disabled={disabled()}>
      <legend>{t("factory.sessionsBoard.columns")}</legend>
      <For each={[...spec().columns]} keyed={(column) => column.id}>
        {(column, index) => {
          const current = () => {
            void props.revision;
            return column();
          };
          const labelValue = liveInputValue(() => current().label);
          const descriptionValue = liveInputValue(() => current().description);
          const colorValue = liveInputValue(() => current().color ?? "");
          return (
            <div class="factory-sessions-editor__column" data-column-id={current().id}>
              <label>
                <span>{t("factory.sessionsBoard.columnLabel")}</span>
                <input
                  class="settings-input"
                  required
                  maxlength="60"
                  aria-label={t("factory.sessionsBoard.columnLabel")}
                  ref={labelValue}
                  onInput={(event) => {
                    current().label = event.currentTarget.value;
                    props.onChange();
                  }}
                />
              </label>
              <label>
                <span>{t("factory.boardColor")}</span>
                <select
                  class="settings-input"
                  aria-label={t("factory.boardColor")}
                  ref={colorValue}
                  onChange={(event) => {
                    current().color = event.currentTarget.value || undefined;
                    props.onChange();
                  }}
                >
                  <option value="">{t("factory.sessionsBoard.defaultColor")}</option>
                  <For
                    each={["red", "blue", "green", "yellow", "purple", "orange", "pink", "cyan"]}
                    keyed={(color) => color}
                  >
                    {(color) => (
                      <option value={color()}>
                        {t(`factory.sessionsBoard.color.${color()}`)}
                      </option>
                    )}
                  </For>
                </select>
              </label>
              <label class="factory-sessions-editor__description">
                <span>{t("factory.sessionsBoard.description")}</span>
                <textarea
                  class="settings-input"
                  required
                  maxlength="400"
                  rows="2"
                  aria-label={t("factory.sessionsBoard.description")}
                  ref={descriptionValue}
                  onInput={(event) => {
                    current().description = event.currentTarget.value;
                    props.onChange();
                  }}
                />
              </label>
              <label>
                <input
                  type="radio"
                  name="sessions-fallback"
                  checked={Boolean(current().fallback)}
                  onChange={() => {
                    for (const entry of spec().columns) {
                      entry.fallback = entry.id === current().id;
                    }
                    props.onChange();
                  }}
                />
                {t("factory.sessionsBoard.fallback")}
              </label>
              <div class="factory-sessions-editor__actions">
                <For each={[-1, 1]} keyed={(offset) => offset}>
                  {(offset) => (
                    <button
                      class="btn"
                      type="button"
                      disabled={
                        disabled() ||
                        index() + offset() < 0 ||
                        index() + offset() >= spec().columns.length
                      }
                      onClick={() => {
                        spec().columns.splice(index(), 1);
                        spec().columns.splice(index() + offset(), 0, current());
                        props.onChange();
                      }}
                    >
                      {t(
                        offset() < 0
                          ? "factory.sessionsBoard.moveUp"
                          : "factory.sessionsBoard.moveDown",
                      )}
                    </button>
                  )}
                </For>
                <button
                  class="btn"
                  type="button"
                  disabled={disabled() || spec().columns.length <= 2}
                  onClick={() => {
                    spec().columns.splice(index(), 1);
                    props.onChange();
                  }}
                >
                  {t("factory.sessionsBoard.removeColumn")}
                </button>
              </div>
            </div>
          );
        }}
      </For>
      <button
        class="btn"
        type="button"
        disabled={disabled() || spec().columns.length >= 12}
        onClick={() => {
          spec().columns.push({
            id: `column-${crypto.randomUUID().slice(0, 8)}`,
            label: t("factory.sessionsBoard.newColumn"),
            description: "",
          });
          props.onChange();
        }}
      >
        {icons.plus}
        {t("factory.sessionsBoard.addColumn")}
      </button>
      <p class="factory-sessions-editor__help">{t("factory.sessionsBoard.rulesHelp")}</p>
    </fieldset>
  );
}
