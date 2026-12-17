/** @jsxImportSource @solidjs/web */
import type { Accessor } from "solid-js";
import { Show } from "solid-js";
import type { DeliveryPolicy } from "../../../../src/shared/delivery-policy.ts";
import type { DeliverySetupState } from "../../../../src/shared/delivery-setup.ts";
import { SelectPicker } from "../../../components/host-components.tsx";
import { t } from "../../../i18n/index.ts";
import {
  deliveryAgentPickerOptions,
  SettingsRow,
  type DeliveryAgentOption,
} from "./helpers.tsx";

export interface DashboardDeliverySettingsViewModel {
  readonly props: {
    readonly state: DeliverySetupState | undefined;
    readonly loadError?: string | null;
    readonly canSave: boolean;
    readonly agents?: readonly DeliveryAgentOption[] | undefined;
  };
  readonly section: Accessor<string>;
  readonly initial: Accessor<DeliveryPolicy | undefined>;
  readonly saving: Accessor<boolean>;
  readonly mode: Accessor<DeliveryPolicy["integrationMode"]>;
  readonly setMode: (value: DeliveryPolicy["integrationMode"]) => void;
  readonly target: Accessor<string>;
  readonly setTarget: (value: string) => void;
  readonly pullRequestMerge: Accessor<DeliveryPolicy["pullRequest"]["merge"]>;
  readonly setPullRequestMerge: (value: DeliveryPolicy["pullRequest"]["merge"]) => void;
  readonly pullRequestMethod: Accessor<DeliveryPolicy["pullRequest"]["method"]>;
  readonly setPullRequestMethod: (value: DeliveryPolicy["pullRequest"]["method"]) => void;
  readonly execution: Accessor<DeliveryPolicy["integration"]["execution"]>;
  readonly setExecution: (value: DeliveryPolicy["integration"]["execution"]) => void;
  readonly trigger: Accessor<DeliveryPolicy["integration"]["trigger"]>;
  readonly setTrigger: (value: DeliveryPolicy["integration"]["trigger"]) => void;
  readonly integrationAgent: Accessor<string>;
  readonly setIntegrationAgent: (value: string) => void;
  readonly handoff: Accessor<"staged" | "inline">;
  readonly setHandoff: (value: "staged" | "inline") => void;
  readonly required: Accessor<boolean>;
  readonly setRequired: (value: boolean) => void;
  readonly independent: Accessor<boolean>;
  readonly setIndependent: (value: boolean) => void;
  readonly reviewer: Accessor<DeliveryPolicy["review"]["reviewer"]>;
  readonly setReviewer: (value: DeliveryPolicy["review"]["reviewer"]) => void;
  readonly maxRounds: Accessor<number>;
  readonly setMaxRounds: (value: number) => void;
  readonly reviewAgent: Accessor<string>;
  readonly setReviewAgent: (value: string) => void;
  readonly cleanup: Accessor<DeliveryPolicy["cleanup"]["afterIntegration"]>;
  readonly setCleanup: (value: DeliveryPolicy["cleanup"]["afterIntegration"]) => void;
}

export function DashboardDeliverySettings(vm: DashboardDeliverySettingsViewModel) {
  return (
          <Show when={vm.section() === "delivery"}>
            <section
              id="factory-dashboard-settings-delivery"
              class="factory-dashboard-settings__section"
              role="tabpanel"
              aria-label={t("factory.dashboardSettingsDelivery")}
            >
              <div class="factory-dashboard-settings__section-heading">
                <div>
                  <h3>{t("factory.dashboardSettingsDelivery")}</h3>
                  <p>{t("factory.dashboardSettingsDeliveryIntro")}</p>
                </div>
                <Show when={!vm.props.canSave && vm.props.state}>
                  <span class="factory-dashboard-settings__read-only">
                    {t("factory.dashboardSettingsReadOnly")}
                  </span>
                </Show>
              </div>
              <Show when={vm.props.state?.migrationAvailable}>
                <p class="factory-dashboard-settings__upgrade" role="status">
                  {t("factory.dashboardSettingsPolicyUpgrade")}
                </p>
              </Show>
              <Show when={vm.props.loadError}>
                {(message) => (
                  <p class="factory-delivery-form__error" role="alert">
                    {message()}
                  </p>
                )}
              </Show>
              <Show
                when={vm.initial() && vm.props.state}
                fallback={
                  <p class="factory-dashboard-settings__unavailable" role="status">
                    {vm.props.loadError
                      ? t("factory.dashboardSettingsUnavailable")
                      : t("factory.dashboardSettingsLoading")}
                  </p>
                }
              >
                <fieldset class="factory-settings__card" disabled={vm.saving() || !vm.props.canSave}>
                  <legend>{t("factory.dashboardSettingsIntegration")}</legend>
                  <SettingsRow label={t("factory.dashboardSettingsDeliveryMode")} description={t("factory.dashboardSettingsDeliveryModeHelp")}>
                    <SelectPicker
                      accessibleLabel={t("factory.dashboardSettingsDeliveryMode")}
                      value={vm.mode()}
                      disabled={vm.saving() || !vm.props.canSave}
                      options={[
                        { value: "direct_merge", label: t("factory.dashboardSettingsDirectMerge") },
                        { value: "pull_request", label: t("factory.dashboardSettingsPullRequest") },
                      ]}
                      onSelect={(value) => vm.setMode(value as DeliveryPolicy["integrationMode"])}
                    />
                  </SettingsRow>
                  <Show when={vm.mode() === "pull_request"}>
                    <SettingsRow
                      label="Pull request merge"
                      description="Manual requires an operator to merge. Automatic waits for GitHub native auto-merge after its prerequisites are satisfied."
                    >
                      <SelectPicker
                        accessibleLabel="Pull request merge"
                        value={vm.pullRequestMerge()}
                        disabled={vm.saving() || !vm.props.canSave}
                        options={[
                          { value: "manual", label: "Manual" },
                          { value: "automatic", label: "GitHub auto-merge" },
                        ]}
                        onSelect={(value) =>
                          vm.setPullRequestMerge(value as DeliveryPolicy["pullRequest"]["merge"])
                        }
                      />
                    </SettingsRow>
                    <SettingsRow
                      label="Pull request merge method"
                      description="Method Factory expects for the pull request. A different method already enabled in GitHub is reported as a warning."
                    >
                      <SelectPicker
                        accessibleLabel="Pull request merge method"
                        value={vm.pullRequestMethod()}
                        disabled={vm.saving() || !vm.props.canSave}
                        options={[
                          { value: "merge", label: "Merge commit" },
                          { value: "squash", label: "Squash" },
                          { value: "rebase", label: "Rebase" },
                        ]}
                        onSelect={(value) =>
                          vm.setPullRequestMethod(value as DeliveryPolicy["pullRequest"]["method"])
                        }
                      />
                    </SettingsRow>
                  </Show>
                  <SettingsRow
                    for="factory-setting-target-branch"
                    label={t("factory.dashboardSettingsTargetBranch")}
                    description={t("factory.dashboardSettingsTargetBranchHelp")}
                  >
                    <input
                      id="factory-setting-target-branch"
                      class="settings-input"
                      required
                      maxlength="200"
                      value={vm.target()}
                      onInput={(event) => vm.setTarget(event.currentTarget.value)}
                    />
                  </SettingsRow>
                  <SettingsRow
                    label={t("factory.dashboardSettingsIntegrationExecution")}
                    description={t("factory.dashboardSettingsExecutionHelp")}
                  >
                    <SelectPicker
                      accessibleLabel={t("factory.dashboardSettingsIntegrationExecution")}
                      value={vm.execution()}
                      disabled={vm.saving() || !vm.props.canSave}
                      options={[
                        { value: "linked_session_prompt", label: t("factory.dashboardSettingsExecutionLinkedSession") },
                        { value: "manual", label: t("factory.dashboardSettingsExecutionManual") },
                      ]}
                      onSelect={(value) =>
                        vm.setExecution(value as DeliveryPolicy["integration"]["execution"])
                      }
                    />
                  </SettingsRow>
                  <SettingsRow
                    label={t("factory.dashboardSettingsIntegrationTrigger")}
                    description={t("factory.dashboardSettingsTriggerHelp")}
                  >
                    <SelectPicker
                      accessibleLabel={t("factory.dashboardSettingsIntegrationTrigger")}
                      value={vm.trigger()}
                      disabled={vm.saving() || !vm.props.canSave}
                      options={[
                        { value: "automatic", label: t("factory.dashboardSettingsTriggerAutomatic") },
                        { value: "explicit", label: t("factory.dashboardSettingsTriggerExplicit") },
                      ]}
                      onSelect={(value) =>
                        vm.setTrigger(value as DeliveryPolicy["integration"]["trigger"])
                      }
                    />
                  </SettingsRow>
                  <SettingsRow
                    label={t("factory.dashboardSettingsIntegrationAgent")}
                    description={
                      vm.handoff() === "inline"
                        ? t("factory.dashboardSettingsIntegrationAgentInlineHelp")
                        : t("factory.dashboardSettingsIntegrationAgentHelp")
                    }
                  >
                    <SelectPicker
                      accessibleLabel={t("factory.dashboardSettingsIntegrationAgent")}
                      value={vm.integrationAgent()}
                      disabled={vm.saving() || !vm.props.canSave}
                      options={deliveryAgentPickerOptions(vm.props.agents, vm.integrationAgent()).options}
                      onSelect={vm.setIntegrationAgent}
                    />
                    <Show when={deliveryAgentPickerOptions(vm.props.agents, vm.integrationAgent()).unknown}>
                      <small class="factory-settings__invalid" role="status">
                        {t("factory.dashboardSettingsDeliveryAgentUnknown")}
                      </small>
                    </Show>
                  </SettingsRow>
                  <SettingsRow label={t("factory.dashboardSettingsIntegrationHandoff")} description={t("factory.dashboardSettingsHandoffHelp")}>
                    <SelectPicker
                      accessibleLabel={t("factory.dashboardSettingsIntegrationHandoff")}
                      value={vm.handoff()}
                      disabled={vm.saving() || !vm.props.canSave}
                      options={[
                        { value: "staged", label: t("factory.dashboardSettingsStaged") },
                        { value: "inline", label: t("factory.dashboardSettingsInline") },
                      ]}
                      onSelect={(value) => vm.setHandoff(value as "staged" | "inline")}
                    />
                  </SettingsRow>
                </fieldset>
                <fieldset class="factory-settings__card" disabled={vm.saving() || !vm.props.canSave}>
                  <legend>{t("factory.dashboardSettingsReview")}</legend>
                  <SettingsRow
                    for="factory-setting-require-review"
                    label={t("factory.dashboardSettingsRequireReview")}
                    description={t("factory.dashboardSettingsRequireReviewHelp")}
                  >
                    <input
                      id="factory-setting-require-review"
                      type="checkbox"
                      checked={vm.required()}
                      onChange={(event) => {
                        vm.setRequired(event.currentTarget.checked);
                        if (!event.currentTarget.checked) vm.setIndependent(false);
                      }}
                    />
                  </SettingsRow>
                  <SettingsRow
                    for="factory-setting-independent-review"
                    label={t("factory.dashboardSettingsIndependentReview")}
                    description={t("factory.dashboardSettingsIndependentReviewHelp")}
                  >
                    <input
                      id="factory-setting-independent-review"
                      type="checkbox"
                      checked={vm.independent()}
                      disabled={!vm.required()}
                      onChange={(event) => vm.setIndependent(event.currentTarget.checked)}
                    />
                  </SettingsRow>
                  <SettingsRow
                    for="factory-setting-maximum-review-rounds"
                    label={t("factory.dashboardSettingsMaximumReviewRounds")}
                    description={t("factory.dashboardSettingsMaximumReviewRoundsHelp")}
                  >
                    <input
                      id="factory-setting-maximum-review-rounds"
                      class="settings-input"
                      type="number"
                      min="1"
                      max="20"
                      step="1"
                      required
                      value={vm.maxRounds()}
                      onInput={(event) => vm.setMaxRounds(Number(event.currentTarget.value))}
                      onChange={(event) => vm.setMaxRounds(Number(event.currentTarget.value))}
                    />
                  </SettingsRow>
                  <SettingsRow label={t("factory.dashboardSettingsReviewer")} description={t("factory.dashboardSettingsReviewerHelp")}>
                    <SelectPicker
                      accessibleLabel={t("factory.dashboardSettingsReviewer")}
                      value={vm.reviewer()}
                      disabled={vm.saving() || !vm.props.canSave || !vm.required()}
                      options={[
                        { value: "agent", label: t("factory.dashboardSettingsReviewerAgent") },
                        { value: "human", label: t("factory.dashboardSettingsReviewerHuman") },
                        { value: "both", label: t("factory.dashboardSettingsReviewerBoth") },
                      ]}
                      onSelect={(value) => vm.setReviewer(value as DeliveryPolicy["review"]["reviewer"])}
                    />
                  </SettingsRow>
                  <SettingsRow
                    label={t("factory.dashboardSettingsReviewAgent")}
                    description={
                      vm.reviewer() === "human"
                        ? t("factory.dashboardSettingsReviewAgentHumanHelp")
                        : t("factory.dashboardSettingsReviewAgentHelp")
                    }
                  >
                    <SelectPicker
                      accessibleLabel={t("factory.dashboardSettingsReviewAgent")}
                      value={vm.reviewAgent()}
                      disabled={vm.saving() || !vm.props.canSave || vm.reviewer() === "human"}
                      options={deliveryAgentPickerOptions(vm.props.agents, vm.reviewAgent()).options}
                      onSelect={vm.setReviewAgent}
                    />
                    <Show when={deliveryAgentPickerOptions(vm.props.agents, vm.reviewAgent()).unknown}>
                      <small class="factory-settings__invalid" role="status">
                        {t("factory.dashboardSettingsDeliveryAgentUnknown")}
                      </small>
                    </Show>
                  </SettingsRow>
                </fieldset>
                <fieldset class="factory-settings__card" disabled={vm.saving() || !vm.props.canSave}>
                  <legend>{t("factory.dashboardSettingsCleanup")}</legend>
                  <SettingsRow
                    label={t("factory.dashboardSettingsCleanupAfterIntegration")}
                    description={t("factory.dashboardSettingsCleanupHelp")}
                  >
                    <SelectPicker
                      accessibleLabel={t("factory.dashboardSettingsCleanupAfterIntegration")}
                      value={vm.cleanup()}
                      disabled={vm.saving() || !vm.props.canSave}
                      options={[
                        { value: "manual", label: t("factory.dashboardSettingsCleanupManual") },
                        { value: "automatic", label: t("factory.dashboardSettingsCleanupAutomatic") },
                      ]}
                      onSelect={(value) =>
                        vm.setCleanup(value as DeliveryPolicy["cleanup"]["afterIntegration"])
                      }
                    />
                  </SettingsRow>
                </fieldset>
              </Show>
            </section>
          </Show>


  );
}
