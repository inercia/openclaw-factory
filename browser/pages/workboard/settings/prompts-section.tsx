/** @jsxImportSource @solidjs/web */
import type { Accessor, Component } from "solid-js";
import type { JSX } from "@solidjs/web";
import { createMemo, For, Show } from "solid-js";
import type {
  DashboardPromptAction,
  DashboardSettings,
  DashboardSettingsPatch,
} from "../../../lib/factory/dashboard-settings.ts";
import {
  promptRows,
  type PromptTemplateKey,
} from "../../../lib/factory/prompt-settings.ts";
import { t } from "../../../i18n/index.ts";
import {
  PROMPT_SYNTAX_EXAMPLES,
  previewPromptTemplate,
  promptVariableGroups,
  type PromptEditorKind,
} from "../../../lib/factory/prompt-settings-help.ts";
import { SettingsRow } from "./helpers.tsx";

export interface DashboardPromptSettingsViewModel {
  readonly props: {
    readonly settings?: DashboardSettings | undefined;
    readonly settingsError?: string | null;
    readonly canSave: boolean;
    readonly onSaveSettings?: (patch: DashboardSettingsPatch) => Promise<DashboardSettings>;
  };
  readonly saving: Accessor<boolean>;
  readonly actionDrafts: Accessor<DashboardPromptAction[]>;
  readonly addAction: () => void;
  readonly promptRowsList: Accessor<ReturnType<typeof promptRows>>;
  readonly setPromptList: (element: HTMLUListElement) => void;
  readonly selectedPrompt: Accessor<string>;
  readonly setSelectedPrompt: (id: string) => void;
  readonly promptIcon: (value: string) => JSX.Element;
  readonly section: Accessor<string>;
  readonly SourceBadge: Component<{ sourceKey: string; reset: boolean }>;
  readonly templateReset: (key: PromptTemplateKey) => boolean;
  readonly removeAction: (index: number) => void;
  readonly selectedTemplate: Accessor<PromptTemplateKey | undefined>;
  readonly promptTitles: () => Record<PromptTemplateKey, string>;
  readonly templateDrafts: Accessor<Record<PromptTemplateKey, string>>;
  readonly setTemplateDrafts: (update: (draft: Record<PromptTemplateKey, string>) => Record<PromptTemplateKey, string>) => void;
  readonly setTemplateReset: (key: PromptTemplateKey, value: boolean) => void;
  readonly UseDefault: Component<{ show: boolean; onUse: () => void }>;
  readonly overridden: (key: string) => boolean;
  readonly selectedActionIndex: Accessor<number | undefined>;
  readonly actionIndex: () => number;
  readonly updateAction: (index: number, change: Partial<DashboardPromptAction>) => void;
  readonly moveAction: (index: number, delta: -1 | 1) => void;
  readonly promptDraftError: Accessor<string | undefined>;
  readonly resetActions: Accessor<boolean>;
  readonly setResetActions: (value: boolean) => void;
}

export function DashboardPromptSettings(vm: DashboardPromptSettingsViewModel) {
  const selectedKind = createMemo<PromptEditorKind | undefined>(() =>
    vm.selectedTemplate() ??
    (vm.selectedActionIndex() !== undefined ? "action" : undefined),
  );
  const selectedText = createMemo(() => {
    const template = vm.selectedTemplate();
    if (template) return vm.templateDrafts()[template];
    if (vm.selectedActionIndex() !== undefined) {
      return vm.actionDrafts()[vm.actionIndex()]?.text ?? "";
    }
    return "";
  });
  const preview = createMemo(() => {
    const kind = selectedKind();
    return kind
      ? previewPromptTemplate(
          kind,
          selectedText(),
          vm.props.settings?.promptContext?.plugin,
          vm.actionDrafts().length,
        )
      : undefined;
  });
  const variableGroups = createMemo(() => {
    const kind = selectedKind();
    return kind ? promptVariableGroups(kind) : [];
  });

  return (
          <Show when={vm.section() === "prompts"}>
            <section
              id="factory-dashboard-settings-prompts"
              class="factory-dashboard-settings__section factory-dashboard-settings__section--prompts"
              role="tabpanel"
              aria-label={t("factory.dashboardSettingsPrompts")}
            >
              <div class="factory-dashboard-settings__section-heading factory-prompts__heading">
                <h3>{t("factory.dashboardSettingsPrompts")}</h3>
                <Show when={vm.props.settings && vm.props.onSaveSettings}>
                  <Show when={vm.props.canSave} fallback={
                    <span class="factory-dashboard-settings__read-only">
                      {t("factory.dashboardSettingsReadOnly")}
                    </span>
                  }>
                    <button
                      class="btn"
                      type="button"
                      disabled={vm.saving() || vm.actionDrafts().length >= 20}
                      onClick={vm.addAction}
                    >
                      {t("factory.dashboardSettingsPromptsAdd")}
                    </button>
                  </Show>
                </Show>
              </div>
              <Show
                when={vm.props.settings && vm.props.onSaveSettings}
                fallback={
                  <p class="factory-dashboard-settings__unavailable" role="status">
                    {vm.props.settingsError
                      ? t("factory.dashboardSettingsPromptsMissing")
                      : t("factory.dashboardSettingsLoading")}
                  </p>
                }
              >
                <div class="factory-prompts">
                  <ul class="factory-prompts__list" role="list" ref={vm.setPromptList}>
                    <For each={vm.promptRowsList()}>
                      {(row) => (
                        <li class="factory-prompts__item">
                          <button
                            type="button"
                            class="factory-prompts__row"
                            data-prompt-row={row.id}
                            aria-pressed={vm.selectedPrompt() === row.id ? "true" : "false"}
                            onClick={() => vm.setSelectedPrompt(row.id)}
                          >
                            <span class="factory-prompts__summary">
                              <span class="factory-prompts__icon" aria-hidden="true">
                                {vm.promptIcon(row.icon)}
                              </span>
                              <span class="factory-prompts__name">{row.title}</span>
                            </span>
                            <span class="factory-prompts__preview">{row.preview}</span>
                          </button>
                          <Show when={row.kind !== "action" && row.kind}>
                            {(key) => (
                              <vm.SourceBadge
                                sourceKey={`prompts.${key()}`}
                                reset={vm.templateReset(key())}
                              />
                            )}
                          </Show>
                          <Show when={vm.props.canSave && row.index !== undefined}>
                            <button
                              class="btn factory-prompts__delete"
                              type="button"
                              aria-label={`${t("factory.dashboardSettingsPromptsActionRemove")}: ${row.title}`}
                              disabled={vm.saving()}
                              onClick={() => vm.removeAction(row.index!)}
                            >
                              {t("factory.dashboardSettingsPromptsActionRemove")}
                            </button>
                          </Show>
                        </li>
                      )}
                    </For>
                  </ul>
                  <div class="factory-prompts__editor">
                    <Show when={vm.selectedTemplate()} keyed>
                      {(key) => (
                        <fieldset class="factory-settings__card" disabled={vm.saving() || !vm.props.canSave}>
                          <legend>{vm.promptTitles()[key]}</legend>
                          <label>
                            <span>{t("factory.dashboardSettingsPromptsText")}</span>
                            <textarea
                              class="settings-input"
                              rows="10"
                              maxlength="4000"
                              value={vm.templateDrafts()[key]}
                              onInput={(event) => {
                                const value = event.currentTarget.value;
                                vm.setTemplateDrafts((draft) => ({ ...draft, [key]: value }));
                                vm.setTemplateReset(key, false);
                              }}
                            />
                          </label>
                          <vm.UseDefault
                            show={vm.overridden(`prompts.${key}`) || vm.templateReset(key)}
                            onUse={() => vm.setTemplateReset(key, true)}
                          />
                        </fieldset>
                      )}
                    </Show>
                    <Show when={vm.selectedActionIndex() !== undefined}>
                      <fieldset class="factory-settings__card" disabled={vm.saving() || !vm.props.canSave}>
                        <legend>
                          {vm.actionDrafts()[vm.actionIndex()]?.title ??
                            t("factory.dashboardSettingsPromptsAction")}
                        </legend>
                        <label>
                          <span>{t("factory.dashboardSettingsPromptsActionTitle")}</span>
                          <small>{t("factory.dashboardSettingsPromptsActionTitleHelp")}</small>
                          <input
                            class="settings-input"
                            maxlength="40"
                            value={vm.actionDrafts()[vm.actionIndex()]?.title ?? ""}
                            onInput={(event) =>
                              vm.updateAction(vm.actionIndex(), { title: event.currentTarget.value })
                            }
                          />
                        </label>
                        <label>
                          <span>{t("factory.dashboardSettingsPromptsActionIcon")}</span>
                          <small>{t("factory.dashboardSettingsPromptsActionIconHelp")}</small>
                          <input
                            class="settings-input"
                            maxlength="40"
                            value={vm.actionDrafts()[vm.actionIndex()]?.icon ?? ""}
                            onInput={(event) =>
                              vm.updateAction(vm.actionIndex(), {
                                icon: event.currentTarget.value || undefined,
                              })
                            }
                          />
                        </label>
                        <SettingsRow
                          for="factory-setting-action-confirm"
                          label={t("factory.dashboardSettingsPromptsActionConfirm")}
                    description={t("factory.dashboardSettingsPromptsActionConfirmHelp")}
                        >
                          <input
                            id="factory-setting-action-confirm"
                            type="checkbox"
                            checked={vm.actionDrafts()[vm.actionIndex()]?.confirm === true}
                            onChange={(event) =>
                              vm.updateAction(vm.actionIndex(), {
                                confirm: event.currentTarget.checked,
                              })
                            }
                          />
                        </SettingsRow>
                        <label>
                          <span>{t("factory.dashboardSettingsPromptsActionText")}</span>
                          <small>{t("factory.dashboardSettingsPromptsActionTextHelp")}</small>
                          <textarea
                            class="settings-input"
                            rows="8"
                            maxlength="4000"
                            value={vm.actionDrafts()[vm.actionIndex()]?.text ?? ""}
                            onInput={(event) =>
                              vm.updateAction(vm.actionIndex(), { text: event.currentTarget.value })
                            }
                          />
                        </label>
                        <div class="factory-prompts__actions">
                          <button
                            class="btn"
                            type="button"
                            disabled={vm.actionIndex() === 0}
                            onClick={() => vm.moveAction(vm.actionIndex(), -1)}
                          >
                            {t("factory.dashboardSettingsPromptsActionUp")}
                          </button>
                          <button
                            class="btn"
                            type="button"
                            disabled={vm.actionIndex() >= vm.actionDrafts().length - 1}
                            onClick={() => vm.moveAction(vm.actionIndex(), 1)}
                          >
                            {t("factory.dashboardSettingsPromptsActionDown")}
                          </button>
                        </div>
                      </fieldset>
                    </Show>
                    <Show when={selectedKind()}>
                      <aside class="factory-prompts__help" aria-label={t("factory.dashboardSettingsPromptsSyntax")}>
                        <details>
                          <summary>{t("factory.dashboardSettingsPromptsSyntax")}</summary>
                          <p>{t("factory.dashboardSettingsPromptsSyntaxHelp")}</p>
                          <h4>{t("factory.dashboardSettingsPromptsExamples")}</h4>
                          <div class="factory-prompts__examples">
                            <For each={PROMPT_SYNTAX_EXAMPLES}>
                              {(example) => <pre><code>{example}</code></pre>}
                            </For>
                          </div>
                          <h4>{t("factory.dashboardSettingsPromptsVariables")}</h4>
                          <div class="factory-prompts__schemas">
                            <For each={variableGroups()}>
                              {(group) => (
                                <details open={group.id === "ticket"}>
                                  <summary>
                                    {group.id === "ticket"
                                      ? t("factory.dashboardSettingsPromptsTopLevel")
                                      : group.id === "plugin"
                                        ? t("factory.dashboardSettingsPromptsPluginSchema")
                                        : t("factory.dashboardSettingsPromptsBoardSchema")}
                                    {` (${group.variables.length})`}
                                  </summary>
                                  <ul>
                                    <For each={group.variables}>
                                      {(name) => <li><code>{`{{${name}}}`}</code></li>}
                                    </For>
                                  </ul>
                                </details>
                              )}
                            </For>
                          </div>
                        </details>
                      </aside>
                    </Show>
                    <Show when={preview()}>
                      {(result) => (
                        <aside class="factory-prompts__render-preview">
                          <h4>{t("factory.dashboardSettingsPromptsPreview")}</h4>
                          <p>{t("factory.dashboardSettingsPromptsPreviewHelp")}</p>
                          <Show
                            when={result().error === undefined}
                            fallback={<p class="factory-delivery-form__error" role="alert">{result().error}</p>}
                          >
                            <Show when={result().editableOutput !== undefined}>
                              <div class="factory-prompts__preview-provenance">
                                <details open>
                                  <summary>{t("factory.dashboardSettingsPromptsPreviewEditable")}</summary>
                                  <pre>{result().editableOutput}</pre>
                                </details>
                                <Show when={result().injectedFacts}>
                                  <details>
                                    <summary>{t("factory.dashboardSettingsPromptsPreviewInjected")}</summary>
                                    <pre>{result().injectedFacts}</pre>
                                  </details>
                                </Show>
                                <details>
                                  <summary>{t("factory.dashboardSettingsPromptsPreviewFixed")}</summary>
                                  <pre>{result().fixedSuffix}</pre>
                                </details>
                              </div>
                            </Show>
                            <pre aria-label={t("factory.dashboardSettingsPromptsPreview")}>{result().output ?? ""}</pre>
                          </Show>
                          <Show when={result().variables.length > 0}>
                            <details>
                              <summary>{t("factory.dashboardSettingsPromptsPreviewValues")}</summary>
                              <dl class="factory-prompts__preview-values">
                                <For each={result().variables}>
                                  {(variable) => (
                                    <>
                                      <dt><code>{variable.name}</code></dt>
                                      <dd data-state={variable.state}>
                                        {variable.state === "unavailable"
                                          ? t("factory.dashboardSettingsPromptsUnavailable")
                                          : variable.state === "false"
                                            ? t("factory.dashboardSettingsPromptsFalse")
                                            : variable.state === "empty"
                                              ? t("factory.dashboardSettingsPromptsEmpty")
                                              : variable.display}
                                      </dd>
                                    </>
                                  )}
                                </For>
                              </dl>
                            </details>
                          </Show>
                        </aside>
                      )}
                    </Show>
                    <Show when={vm.promptDraftError()}>
                      {(message) => (
                        <p class="factory-delivery-form__error" role="alert">
                          {message()}
                        </p>
                      )}
                    </Show>
                    <div class="factory-prompts__toolbar">
                      <vm.UseDefault
                        show={
                          vm.overridden("prompts.actions") || vm.resetActions()
                        }
                        onUse={() => vm.setResetActions(true)}
                      />
                    </div>
                    <small>{t("factory.dashboardSettingsPromptsHelp")}</small>
                  </div>
                </div>
              </Show>
            </section>
          </Show>

  );
}
