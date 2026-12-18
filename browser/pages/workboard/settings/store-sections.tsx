/** @jsxImportSource @solidjs/web */
import type { Accessor, Component, Setter } from "solid-js";
import { Show } from "solid-js";
import type {
  DashboardSettings,
  DashboardSettingsPatch,
} from "../../../lib/factory/dashboard-settings.ts";
import type {
  StoreSettingsPatch,
  ViewerStoreDisplay,
} from "../../../lib/factory/types.ts";
import { emptyColumnModeFrom, type EmptyColumnMode } from "../../../lib/factory/empty-columns.ts";
import { SelectPicker } from "../../../components/host-components.tsx";
import { t } from "../../../i18n/index.ts";
import { SettingsRow } from "./helpers.tsx";

export interface DashboardStoreSectionsProps {
  props: {
    readonly canSave: boolean;
    readonly store?: ViewerStoreDisplay | undefined;
    readonly onSaveStore?: (patch: StoreSettingsPatch) => Promise<ViewerStoreDisplay>;
    readonly settings?: DashboardSettings | undefined;
    readonly settingsError?: string | null;
    readonly onSaveSettings?: (patch: DashboardSettingsPatch) => Promise<DashboardSettings>;
  };
  section: Accessor<string>;
  saving: Accessor<boolean>;
  name: Accessor<string>; setName: Setter<string>;
  icon: Accessor<string>; setIcon: Setter<string>;
  description: Accessor<string>; setDescription: Setter<string>;
  resetName: Accessor<boolean>; setResetName: Setter<boolean>;
  resetIcon: Accessor<boolean>; setResetIcon: Setter<boolean>;
  resetDescription: Accessor<boolean>; setResetDescription: Setter<boolean>;
  inherited: (field: "name" | "icon" | "description") => boolean;
  emptyColumnMode: Accessor<EmptyColumnMode>; setEmptyColumnMode: Setter<EmptyColumnMode>;
  emptyColumnsInherited: Accessor<boolean>;
  resetEmptyColumns: Accessor<boolean>; setResetEmptyColumns: Setter<boolean>;
  worktree: Accessor<"off" | "auto" | "required">; setWorktree: Setter<"off" | "auto" | "required">;
  worktreeBaseRef: Accessor<string>; setWorktreeBaseRef: Setter<string>;
  worktreeName: Accessor<string>; setWorktreeName: Setter<string>;
  wakeUp: Accessor<boolean>; setWakeUp: Setter<boolean>;
  archiveOnDeparture: Accessor<boolean>; setArchiveOnDeparture: Setter<boolean>;
  archiveIdleMs: Accessor<number>; setArchiveIdleMs: Setter<number>;
  resetWorktree: Accessor<boolean>; setResetWorktree: Setter<boolean>;
  resetBaseRef: Accessor<boolean>; setResetBaseRef: Setter<boolean>;
  resetWorktreeName: Accessor<boolean>; setResetWorktreeName: Setter<boolean>;
  resetWakeUp: Accessor<boolean>; setResetWakeUp: Setter<boolean>;
  resetArchiveOnDeparture: Accessor<boolean>; setResetArchiveOnDeparture: Setter<boolean>;
  resetArchiveIdleMs: Accessor<boolean>; setResetArchiveIdleMs: Setter<boolean>;
  capacity: Accessor<string>; setCapacity: Setter<string>;
  nudgeIdleMinutes: Accessor<number>; setNudgeIdleMinutes: Setter<number>;
  nudgeInProgressMinutes: Accessor<number>; setNudgeInProgressMinutes: Setter<number>;
  autoIntegrate: Accessor<boolean>; setAutoIntegrate: Setter<boolean>;
  cleanupOrphanSessions: Accessor<boolean>; setCleanupOrphanSessions: Setter<boolean>;
  autoCloseCompletedEpics: Accessor<boolean>; setAutoCloseCompletedEpics: Setter<boolean>;
  unblockWhenDependenciesClosed: Accessor<boolean>;
  setUnblockWhenDependenciesClosed: Setter<boolean>;
  resetUnblockWhenDependenciesClosed: Accessor<boolean>;
  setResetUnblockWhenDependenciesClosed: Setter<boolean>;
  autoWake: Accessor<boolean>; setAutoWake: Setter<boolean>;
  resetCapacity: Accessor<boolean>; setResetCapacity: Setter<boolean>;
  resetNudgeIdleMinutes: Accessor<boolean>; setResetNudgeIdleMinutes: Setter<boolean>;
  resetNudgeInProgressMinutes: Accessor<boolean>; setResetNudgeInProgressMinutes: Setter<boolean>;
  resetAutoWake: Accessor<boolean>; setResetAutoWake: Setter<boolean>;
  overridden: (key: string) => boolean;
  SourceBadge: Component<{ sourceKey: string; reset: boolean }>;
  UseDefault: Component<{ show: boolean; onUse: () => void }>;
}

export function DashboardStoreSettingsSections(input: DashboardStoreSectionsProps) {
  const {
    props, section, saving, name, setName, icon, setIcon, description, setDescription,
    resetName, setResetName, resetIcon, setResetIcon, resetDescription, setResetDescription,
    inherited, emptyColumnMode, setEmptyColumnMode, emptyColumnsInherited, resetEmptyColumns,
    setResetEmptyColumns, worktree, setWorktree, worktreeBaseRef, setWorktreeBaseRef,
    worktreeName, setWorktreeName, wakeUp, setWakeUp, archiveOnDeparture,
    setArchiveOnDeparture, archiveIdleMs, setArchiveIdleMs, resetWorktree, setResetWorktree,
    resetBaseRef, setResetBaseRef, resetWorktreeName, setResetWorktreeName, resetWakeUp,
    setResetWakeUp, resetArchiveOnDeparture, setResetArchiveOnDeparture, resetArchiveIdleMs,
    setResetArchiveIdleMs, capacity, setCapacity, nudgeIdleMinutes, setNudgeIdleMinutes,
    nudgeInProgressMinutes, setNudgeInProgressMinutes, autoIntegrate, setAutoIntegrate,
    cleanupOrphanSessions, setCleanupOrphanSessions, autoCloseCompletedEpics,
    setAutoCloseCompletedEpics, unblockWhenDependenciesClosed,
    setUnblockWhenDependenciesClosed, resetUnblockWhenDependenciesClosed,
    setResetUnblockWhenDependenciesClosed, autoWake, setAutoWake, resetCapacity, setResetCapacity,
    resetNudgeIdleMinutes, setResetNudgeIdleMinutes, resetNudgeInProgressMinutes,
    setResetNudgeInProgressMinutes, resetAutoWake, setResetAutoWake, overridden,
    SourceBadge, UseDefault,
  } = input;
  return <>
          <Show when={section() === "general"}>
            <section
              id="factory-dashboard-settings-general"
              class="factory-dashboard-settings__section"
              role="tabpanel"
              aria-label={t("factory.dashboardSettingsGeneral")}
            >
              <div class="factory-dashboard-settings__section-heading">
                <div>
                  <h3>{t("factory.dashboardSettingsGeneral")}</h3>
                  <p>{t("factory.dashboardSettingsGeneralIntro")}</p>
                </div>
                <Show when={!props.canSave && props.store}>
                  <span class="factory-dashboard-settings__read-only">
                    {t("factory.dashboardSettingsReadOnly")}
                  </span>
                </Show>
              </div>
              <Show
                when={props.store && props.onSaveStore}
                fallback={
                  <p class="factory-dashboard-settings__unavailable" role="status">
                    {t("factory.dashboardSettingsStoreUnavailable")}
                  </p>
                }
              >
                <fieldset class="factory-settings__card" disabled={saving() || !props.canSave}>
                  <SettingsRow
                    for="factory-setting-name"
                    description={t("factory.dashboardSettingsNameHelp")}
                    label={<>
                      {t("factory.dashboardSettingsName")}
                      <em class="factory-dashboard-settings__badge">
                        {resetName() || inherited("name")
                          ? t("factory.dashboardSettingsInherited")
                          : t("factory.dashboardSettingsSet")}
                      </em>
                    </>}
                  >
                    <input
                      id="factory-setting-name"
                      class="settings-input"
                      maxlength="80"
                      value={name()}
                      onInput={(event) => {
                        setName(event.currentTarget.value);
                        setResetName(false);
                      }}
                    />
                    <Show when={!inherited("name") || resetName()}>
                      <button
                        class="btn"
                        type="button"
                        onClick={() => {
                          setName(props.store?.name ?? "");
                          setResetName(true);
                        }}
                      >
                        {t("factory.dashboardSettingsReset")}
                      </button>
                    </Show>
                  </SettingsRow>
                  <SettingsRow
                    for="factory-setting-icon"
                    description={t("factory.dashboardSettingsIconHelp")}
                    label={<>
                      {t("factory.dashboardSettingsIcon")}
                      <em class="factory-dashboard-settings__badge">
                        {resetIcon() || inherited("icon")
                          ? t("factory.dashboardSettingsInherited")
                          : t("factory.dashboardSettingsSet")}
                      </em>
                    </>}
                  >
                    <input
                      id="factory-setting-icon"
                      class="settings-input"
                      maxlength="40"
                      value={icon()}
                      onInput={(event) => {
                        setIcon(event.currentTarget.value);
                        setResetIcon(false);
                      }}
                    />
                    <Show when={!inherited("icon") || resetIcon()}>
                      <button
                        class="btn"
                        type="button"
                        onClick={() => {
                          setIcon("layers");
                          setResetIcon(true);
                        }}
                      >
                        {t("factory.dashboardSettingsReset")}
                      </button>
                    </Show>
                  </SettingsRow>
                  <label>
                    <span>
                      {t("factory.dashboardSettingsDescription")}
                      <em class="factory-dashboard-settings__badge">
                        {resetDescription() || inherited("description")
                          ? t("factory.dashboardSettingsInherited")
                          : t("factory.dashboardSettingsSet")}
                      </em>
                    </span>
                    <small>{t("factory.dashboardSettingsDescriptionHelp")}</small>
                    <textarea
                      class="settings-input"
                      maxlength="500"
                      rows="3"
                      value={description()}
                      onInput={(event) => {
                        setDescription(event.currentTarget.value);
                        setResetDescription(false);
                      }}
                    />
                    <Show when={!inherited("description") || resetDescription()}>
                      <button
                        class="btn"
                        type="button"
                        onClick={() => {
                          setDescription(props.store?.description ?? "");
                          setResetDescription(true);
                        }}
                      >
                        {t("factory.dashboardSettingsReset")}
                      </button>
                    </Show>
                  </label>
                </fieldset>
              </Show>
            </section>
          </Show>

          <Show when={section() === "layout"}>
            <section
              id="factory-dashboard-settings-layout"
              class="factory-dashboard-settings__section"
              role="tabpanel"
              aria-label={t("factory.dashboardSettingsBoardLayout")}
            >
              <div class="factory-dashboard-settings__section-heading">
                <div>
                  <h3>{t("factory.dashboardSettingsBoardLayout")}</h3>
                  <p>{t("factory.dashboardSettingsBoardLayoutIntro")}</p>
                </div>
                <Show when={!props.canSave && props.store}>
                  <span class="factory-dashboard-settings__read-only">
                    {t("factory.dashboardSettingsReadOnly")}
                  </span>
                </Show>
              </div>
              <Show
                when={props.store && props.onSaveStore}
                fallback={
                  <p class="factory-dashboard-settings__unavailable" role="status">
                    {t("factory.dashboardSettingsStoreUnavailable")}
                  </p>
                }
              >
                <fieldset class="factory-settings__card" disabled={saving() || !props.canSave}>
                  <SettingsRow
                    for="factory-setting-empty-columns"
                    label={<>
                      {t("factory.emptyColumns")}
                      <em class="factory-dashboard-settings__badge">
                        {resetEmptyColumns() || emptyColumnsInherited()
                          ? t("factory.dashboardSettingsInherited")
                          : t("factory.dashboardSettingsSet")}
                      </em>
                    </>}
                    description={t("factory.dashboardSettingsEmptyColumnsHelp")}
                  >
                    <select
                      id="factory-setting-empty-columns"
                      class="settings-input"
                      value={emptyColumnMode()}
                      onChange={(event) => {
                        setEmptyColumnMode(event.currentTarget.value as EmptyColumnMode);
                        setResetEmptyColumns(false);
                      }}
                    >
                      <option value="show">{t("factory.emptyColumnsShow")}</option>
                      <option value="collapse">{t("factory.emptyColumnsCollapse")}</option>
                      <option value="hide">{t("factory.emptyColumnsHide")}</option>
                    </select>
                    <Show when={!emptyColumnsInherited() || resetEmptyColumns()}>
                      <button
                        class="btn"
                        type="button"
                        onClick={() => {
                          setEmptyColumnMode(
                            props.store ? emptyColumnModeFrom(props.store.columns) : "show",
                          );
                          setResetEmptyColumns(true);
                        }}
                      >
                        {t("factory.dashboardSettingsReset")}
                      </button>
                    </Show>
                  </SettingsRow>
                  <small>{t("factory.dashboardSettingsBoardLayoutHelp")}</small>
                </fieldset>
              </Show>
            </section>
          </Show>

          <Show when={section() === "sessions"}>
            <section
              id="factory-dashboard-settings-sessions"
              class="factory-dashboard-settings__section"
              role="tabpanel"
              aria-label={t("factory.dashboardSettingsSessions")}
            >
              <div class="factory-dashboard-settings__section-heading">
                <div>
                  <h3>{t("factory.dashboardSettingsSessions")}</h3>
                  <p>{t("factory.dashboardSettingsSessionsIntro")}</p>
                </div>
                <Show when={!props.canSave && props.settings}>
                  <span class="factory-dashboard-settings__read-only">
                    {t("factory.dashboardSettingsReadOnly")}
                  </span>
                </Show>
              </div>
              <Show when={props.settingsError}>
                {(message) => (
                  <p class="factory-delivery-form__error" role="alert">
                    {message()}
                  </p>
                )}
              </Show>
              <Show
                when={props.settings && props.onSaveSettings}
                fallback={
                  <p class="factory-dashboard-settings__unavailable" role="status">
                    {props.settingsError
                      ? t("factory.dashboardSettingsUnavailable")
                      : t("factory.dashboardSettingsLoading")}
                  </p>
                }
              >
                <fieldset class="factory-settings__card" disabled={saving() || !props.canSave}>
                  <SettingsRow
                    description={t("factory.dashboardSettingsWorktreeHelp")}
                    label={<>{t("factory.dashboardSettingsWorktree")}<SourceBadge sourceKey="sessions.worktree" reset={resetWorktree()} /></>}
                  >
                    <SelectPicker
                      accessibleLabel={t("factory.dashboardSettingsWorktree")}
                      value={worktree()}
                      disabled={saving() || !props.canSave}
                      options={[
                        { value: "off", label: t("factory.dashboardSettingsWorktreeOff") },
                        { value: "auto", label: t("factory.dashboardSettingsWorktreeAuto") },
                        { value: "required", label: t("factory.dashboardSettingsWorktreeRequired") },
                      ]}
                      onSelect={(value: string) => {
                        setWorktree(value as "off" | "auto" | "required");
                        setResetWorktree(false);
                      }}
                    />
                    <UseDefault
                      show={overridden("sessions.worktree") || resetWorktree()}
                      onUse={() => setResetWorktree(true)}
                    />
                  </SettingsRow>
                  <SettingsRow
                    for="factory-setting-worktree-base-ref"
                    description={t("factory.dashboardSettingsWorktreeBaseRefHelp")}
                    label={<>
                      {t("factory.dashboardSettingsWorktreeBaseRef")}
                      <SourceBadge
                        sourceKey="sessions.worktreeBaseRef"
                        reset={resetBaseRef()}
                      />
                    </>}
                  >
                    <input
                      id="factory-setting-worktree-base-ref"
                      class="settings-input"
                      maxlength="200"
                      value={worktreeBaseRef()}
                      onInput={(event) => {
                        setWorktreeBaseRef(event.currentTarget.value);
                        setResetBaseRef(false);
                      }}
                    />
                    <UseDefault
                      show={overridden("sessions.worktreeBaseRef") || resetBaseRef()}
                      onUse={() => setResetBaseRef(true)}
                    />
                  </SettingsRow>
                  <SettingsRow
                    for="factory-setting-worktree-name"
                    description={t("factory.dashboardSettingsWorktreeNameHelp")}
                    label={<>
                      {t("factory.dashboardSettingsWorktreeName")}
                      <SourceBadge
                        sourceKey="sessions.worktreeName"
                        reset={resetWorktreeName()}
                      />
                    </>}
                  >
                    <input
                      id="factory-setting-worktree-name"
                      class="settings-input"
                      maxlength="200"
                      value={worktreeName()}
                      onInput={(event) => {
                        setWorktreeName(event.currentTarget.value);
                        setResetWorktreeName(false);
                      }}
                    />
                    <UseDefault
                      show={overridden("sessions.worktreeName") || resetWorktreeName()}
                      onUse={() => setResetWorktreeName(true)}
                    />
                  </SettingsRow>
                  <SettingsRow
                    for="factory-setting-wake-up"
                    description={t("factory.dashboardSettingsWakeUpHelp")}
                    label={<>
                      {t("factory.dashboardSettingsWakeUp")}
                      <SourceBadge sourceKey="sessions.wakeUpEnabled" reset={resetWakeUp()} />
                    </>}
                  >
                    <input
                      id="factory-setting-wake-up"
                      type="checkbox"
                      checked={wakeUp()}
                      onChange={(event) => {
                        setWakeUp(event.currentTarget.checked);
                        setResetWakeUp(false);
                      }}
                    />
                    <UseDefault
                      show={overridden("sessions.wakeUpEnabled") || resetWakeUp()}
                      onUse={() => setResetWakeUp(true)}
                    />
                  </SettingsRow>
                  <SettingsRow
                    for="factory-setting-archive-on-departure"
                    description={t("factory.dashboardSettingsArchiveOnDepartureHelp")}
                    label={<>
                      {t("factory.dashboardSettingsArchiveOnDeparture")}
                    <SourceBadge
                      sourceKey="sessions.archiveOnDeparture"
                      reset={resetArchiveOnDeparture()}
                    />
                    </>}
                  >
                    <input
                      id="factory-setting-archive-on-departure"
                      type="checkbox"
                      checked={archiveOnDeparture()}
                      onChange={(event) => {
                        setArchiveOnDeparture(event.currentTarget.checked);
                        setResetArchiveOnDeparture(false);
                      }}
                    />
                    <UseDefault
                      show={
                        overridden("sessions.archiveOnDeparture") || resetArchiveOnDeparture()
                      }
                      onUse={() => setResetArchiveOnDeparture(true)}
                    />
                  </SettingsRow>
                  <SettingsRow
                    for="factory-setting-archive-idle-ms"
                    description={t("factory.dashboardSettingsArchiveIdleMsHelp")}
                    label={<>
                      {t("factory.dashboardSettingsArchiveIdleMs")}
                      <SourceBadge
                        sourceKey="sessions.archiveOnDepartureIdleMs"
                        reset={resetArchiveIdleMs()}
                      />
                    </>}
                  >
                    <input
                      id="factory-setting-archive-idle-ms"
                      class="settings-input"
                      type="number"
                      min="0"
                      step="1000"
                      value={archiveIdleMs()}
                      onInput={(event) => {
                        const parsed = Number(event.currentTarget.value);
                        setArchiveIdleMs(Number.isFinite(parsed) ? parsed : 0);
                        setResetArchiveIdleMs(false);
                      }}
                    />
                    <UseDefault
                      show={overridden("sessions.archiveOnDepartureIdleMs") || resetArchiveIdleMs()}
                      onUse={() => setResetArchiveIdleMs(true)}
                    />
                  </SettingsRow>
                  <small>{t("factory.dashboardSettingsSessionsHelp")}</small>
                </fieldset>
              </Show>
            </section>
          </Show>

          <Show when={section() === "scheduling"}>
            <section
              id="factory-dashboard-settings-scheduling"
              class="factory-dashboard-settings__section"
              role="tabpanel"
              aria-label={t("factory.dashboardSettingsScheduling")}
            >
              <div class="factory-dashboard-settings__section-heading">
                <div>
                  <h3>{t("factory.dashboardSettingsScheduling")}</h3>
                  <p>{t("factory.dashboardSettingsSchedulingIntro")}</p>
                </div>
                <Show when={!props.canSave && props.settings}>
                  <span class="factory-dashboard-settings__read-only">
                    {t("factory.dashboardSettingsReadOnly")}
                  </span>
                </Show>
              </div>
              <Show
                when={props.settings && props.onSaveSettings}
                fallback={
                  <p class="factory-dashboard-settings__unavailable" role="status">
                    {props.settingsError
                      ? t("factory.dashboardSettingsUnavailable")
                      : t("factory.dashboardSettingsLoading")}
                  </p>
                }
              >
                <fieldset class="factory-settings__card" disabled={saving() || !props.canSave}>
                  <SettingsRow
                    for="factory-setting-capacity"
                    description={t("factory.dashboardSettingsCapacityHelp")}
                    label={<>
                      {t("factory.dashboardSettingsCapacity")}
                      <SourceBadge
                        sourceKey="scheduler.capacity"
                        reset={resetCapacity()}
                      />
                    </>}
                  >
                    <input
                      id="factory-setting-capacity"
                      class="settings-input"
                      type="number"
                      step="1"
                      value={capacity()}
                      onInput={(event) => {
                        setCapacity(event.currentTarget.value);
                        setResetCapacity(false);
                      }}
                    />
                    <UseDefault
                      show={overridden("scheduler.capacity") || resetCapacity()}
                      onUse={() => setResetCapacity(true)}
                    />
                  </SettingsRow>
                  <SettingsRow
                    for="factory-setting-nudge-idle-minutes"
                    label={<>
                      {t("factory.dashboardSettingsNudgeIdleMinutes")}
                      <SourceBadge
                        sourceKey="scheduler.nudgeIdleMinutes"
                        reset={resetNudgeIdleMinutes()}
                      />
                    </>}
                    description={t("factory.dashboardSettingsNudgeIdleMinutesHelp")}
                  >
                    <input
                      id="factory-setting-nudge-idle-minutes"
                      class="settings-input"
                      type="number"
                      step="1"
                      value={nudgeIdleMinutes()}
                      onInput={(event) => {
                        const parsed = Number(event.currentTarget.value);
                        setNudgeIdleMinutes(Number.isFinite(parsed) ? parsed : 0);
                        setResetNudgeIdleMinutes(false);
                      }}
                    />
                    <UseDefault
                      show={overridden("scheduler.nudgeIdleMinutes") || resetNudgeIdleMinutes()}
                      onUse={() => setResetNudgeIdleMinutes(true)}
                    />
                  </SettingsRow>
                  <SettingsRow
                    for="factory-setting-nudge-in-progress-minutes"
                    label={<>
                      {t("factory.dashboardSettingsNudgeInProgressMinutes")}
                      <SourceBadge
                        sourceKey="scheduler.nudgeInProgressMinutes"
                        reset={resetNudgeInProgressMinutes()}
                      />
                    </>}
                    description={t("factory.dashboardSettingsNudgeInProgressMinutesHelp")}
                  >
                    <input
                      id="factory-setting-nudge-in-progress-minutes"
                      class="settings-input"
                      type="number"
                      step="1"
                      value={nudgeInProgressMinutes()}
                      onInput={(event) => {
                        const parsed = Number(event.currentTarget.value);
                        setNudgeInProgressMinutes(Number.isFinite(parsed) ? parsed : 0);
                        setResetNudgeInProgressMinutes(false);
                      }}
                    />
                    <UseDefault
                      show={
                        overridden("scheduler.nudgeInProgressMinutes") ||
                        resetNudgeInProgressMinutes()
                      }
                      onUse={() => setResetNudgeInProgressMinutes(true)}
                    />
                  </SettingsRow>
                  <SettingsRow
                    for="factory-setting-auto-integrate"
                    label="Automatically integrate ready tickets"
                    description="When the scheduler is running, automatically dispatch a dedicated integrator agent for eligible ready_to_integrate tickets. Manual Integrate uses the same route."
                  >
                    <input
                      id="factory-setting-auto-integrate"
                      type="checkbox"
                      checked={autoIntegrate()}
                      onChange={(event) => setAutoIntegrate(event.currentTarget.checked)}
                    />
                  </SettingsRow>
                  <SettingsRow
                    for="factory-setting-cleanup-orphan-sessions"
                    label={t("factory.dashboardSettingsCleanupOrphanSessions")}
                    description={t("factory.dashboardSettingsCleanupOrphanSessionsHelp")}
                  >
                    <input
                      id="factory-setting-cleanup-orphan-sessions"
                      type="checkbox"
                      checked={cleanupOrphanSessions()}
                      onChange={(event) => setCleanupOrphanSessions(event.currentTarget.checked)}
                    />
                  </SettingsRow>
                  <SettingsRow
                    for="factory-setting-auto-close-completed-epics"
                    label={t("factory.dashboardSettingsAutoCloseCompletedEpics")}
                    description={t("factory.dashboardSettingsAutoCloseCompletedEpicsHelp")}
                  >
                    <input
                      id="factory-setting-auto-close-completed-epics"
                      type="checkbox"
                      checked={autoCloseCompletedEpics()}
                      onChange={(event) => setAutoCloseCompletedEpics(event.currentTarget.checked)}
                    />
                  </SettingsRow>
                  <SettingsRow
                    for="factory-setting-unblock-when-dependencies-closed"
                    label={<>
                      {t("factory.dashboardSettingsUnblockWhenDependenciesClosed")}
                      <SourceBadge
                        sourceKey="scheduler.unblockWhenDependenciesClosed"
                        reset={resetUnblockWhenDependenciesClosed()}
                      />
                    </>}
                    description={t("factory.dashboardSettingsUnblockWhenDependenciesClosedHelp")}
                  >
                    <input
                      id="factory-setting-unblock-when-dependencies-closed"
                      type="checkbox"
                      checked={unblockWhenDependenciesClosed()}
                      onChange={(event) => {
                        setUnblockWhenDependenciesClosed(event.currentTarget.checked);
                        setResetUnblockWhenDependenciesClosed(false);
                      }}
                    />
                    <UseDefault
                      show={
                        overridden("scheduler.unblockWhenDependenciesClosed") ||
                        resetUnblockWhenDependenciesClosed()
                      }
                      onUse={() => setResetUnblockWhenDependenciesClosed(true)}
                    />
                  </SettingsRow>
                  <SettingsRow
                    for="factory-setting-auto-wake"
                    description={t("factory.dashboardSettingsAutoWakeHelp")}
                    label={<>
                      {t("factory.dashboardSettingsAutoWake")}
                      <SourceBadge sourceKey="deferrals.autoWake" reset={resetAutoWake()} />
                    </>}
                  >
                    <input
                      id="factory-setting-auto-wake"
                      type="checkbox"
                      checked={autoWake()}
                      onChange={(event) => {
                        setAutoWake(event.currentTarget.checked);
                        setResetAutoWake(false);
                      }}
                    />
                    <UseDefault
                      show={overridden("deferrals.autoWake") || resetAutoWake()}
                      onUse={() => setResetAutoWake(true)}
                    />
                  </SettingsRow>
                  <small>{t("factory.dashboardSettingsSchedulingHelp")}</small>
                </fieldset>
              </Show>
            </section>
          </Show>
  </>;
}
