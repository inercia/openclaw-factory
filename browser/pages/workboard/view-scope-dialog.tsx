/** @jsxImportSource @solidjs/web */
import { For, Show } from "solid-js";
import { Dialog } from "../../components/host-components.tsx";
import { icons } from "../../components/icons.tsx";
import { t } from "../../i18n/index.ts";
import { cascadePlanCapWarning } from "../../lib/workboard/cascade.ts";
import { isCascadePlanIncomplete } from "../../lib/workboard/mutations.ts";
import type { FactoryScopeDialog } from "../../lib/workboard/types.ts";
import { confirmCardScope } from "./view-card-actions.tsx";
import { factoryViewState, formatStatusLabel, type FactoryProps } from "./view-helpers.tsx";
import { ScopeReport } from "./view-scope-report.tsx";

/** The single confirmation for a write that may reach descendants. */
export function ScopeDialog(props: { factory: FactoryProps }) {
  const state = factoryViewState(() => props.factory);
  return (
    <Show when={state().scopeDialog} keyed>
      {(dialog) => <ScopeDialogContent factory={props.factory} dialog={dialog} />}
    </Show>
  );
}

function ScopeDialogContent(props: { factory: FactoryProps; dialog: FactoryScopeDialog }) {
  const state = factoryViewState(() => props.factory);
  const dialog = () => {
    void props.factory.revision;
    return props.dialog;
  };
  const isDelete = () => dialog().action === "delete";
  const isAssign = () => dialog().action === "assign";
  const status = () => {
    const current = dialog();
    return current.action === "assign" ? undefined : current.targetStatus;
  };
  const report = () => {
    const current = dialog();
    return current.action === "assign" ? undefined : current.report;
  };
  const planError = () => {
    const current = dialog();
    return current.action === "assign" ? current.planError : undefined;
  };
  const descendantPlan = () => {
    const current = dialog();
    return current.action === "assign" ? undefined : current.plan;
  };
  const assignmentPlan = () => {
    const current = dialog();
    return current.action === "assign" ? current.plan : undefined;
  };
  const assignmentPlanWarning = () => {
    const plan = assignmentPlan();
    return plan ? cascadePlanCapWarning(plan) : undefined;
  };
  const assignmentAgent = () => {
    const current = dialog();
    return current.action === "assign" ? current.agentId : "";
  };
  const descendantCount = () =>
    assignmentPlan()?.counts.found ?? descendantPlan()?.records.length ?? 0;
  const title = () =>
    isAssign()
      ? t("factory.scopeAssignTitle", {
          title: dialog().card.title,
          agent: assignmentAgent(),
        })
      : isDelete()
      ? t("factory.scopeDeleteTitle", { title: dialog().card.title })
      : t("factory.scopeMoveTitle", {
          title: dialog().card.title,
          status: formatStatusLabel(status() ?? dialog().card.status),
        });
  const close = () => {
    if (dialog().stage === "running") {
      return false;
    }
    state().scopeDialog = null;
    props.factory.onRequestUpdate?.();
    return true;
  };
  const confirm = (includeDescendants: boolean) => {
    void confirmCardScope(props.factory, dialog(), includeDescendants);
  };
  const incomplete = () => {
    const plan = assignmentPlan();
    return isAssign()
      ? !plan || isCascadePlanIncomplete(plan)
      : Boolean(descendantPlan()?.incomplete);
  };
  return (
    <Dialog
      label={title()}
      style="--openclaw-modal-width: 520px; --openclaw-modal-backdrop-filter: none;"
      onCancel={close}
    >
      <div class="factory-bulk-dialog">
        <div class="factory-modal__header">
          <h2>{title()}</h2>
          <button
            class="btn btn--icon factory-modal__close"
            type="button"
            aria-label={t("common.close")}
            disabled={dialog().stage === "running"}
            onClick={close}
          >
            {icons.x}
          </button>
        </div>
        <Show
          when={dialog().stage === "confirm"}
          fallback={
            <Show
              when={dialog().stage === "done" && report()}
              fallback={<p>{t("factory.scopeApplying")}</p>}
            >
              {(report) => <ScopeReport report={report()} />}
            </Show>
          }
        >
          <p>
            {isAssign()
              ? t("factory.scopeAssignAction", {
                  title: dialog().card.title,
                  agent: assignmentAgent(),
                })
              : isDelete()
              ? t("factory.scopeDeleteAction", { title: dialog().card.title })
              : t("factory.scopeMoveAction", {
                  status: formatStatusLabel(status() ?? dialog().card.status),
                })}
          </p>
          <Show
            when={descendantCount() > 0}
            fallback={
              <p>{t(incomplete() ? "factory.scopeUnknownDescendants" : "factory.scopeNoDescendants")}</p>
            }
          >
            <p>
              {descendantCount() === 1
                ? t("factory.scopeDescendantCountOne")
                : t("factory.scopeDescendantCount", { count: String(descendantCount()) })}
            </p>
            <Show
              when={assignmentPlan()}
              fallback={
                <ul class="factory-detail__list factory-scope-list">
                  <For each={descendantPlan()?.records ?? []}>
                    {(record) => (
                      <li style={{ "padding-left": `${(record.depth - 1) * 12}px` }}>
                        <code>{record.id}</code> {record.title} —{" "}
                        {formatStatusLabel(record.status)}
                      </li>
                    )}
                  </For>
                </ul>
              }
            >
              {(plan) => (
                <>
                  <p>
                    {t("factory.cascadeSummary", {
                      unassigned: String(plan().counts.assign),
                      same: String(plan().counts.same),
                      different: String(plan().counts.conflict + plan().counts.reassign),
                      blocked: String(plan().counts.blocked),
                    })}
                  </p>
                  <ul class="factory-detail__list factory-scope-list">
                    <For each={plan().entries}>
                      {(record) => (
                        <li>
                          <code>{record.id}</code> {record.title} — {record.disposition}
                          <Show when={record.assignee}> ({record.assignee})</Show>
                        </li>
                      )}
                    </For>
                  </ul>
                </>
              )}
            </Show>
            <Show when={!isDelete() && !isAssign()}>
              <p>
                {t("factory.scopeMoveScope", {
                  status: formatStatusLabel(status() ?? dialog().card.status),
                })}
              </p>
            </Show>
            <Show when={isDelete()}>
              <p>{t("factory.scopeDeleteWarning")}</p>
            </Show>
          </Show>
          <Show when={incomplete()}>
            <p class="factory-scope-warning">
              {planError() ??
                assignmentPlanWarning() ??
                t(isAssign() ? "factory.scopeAssignIncomplete" : "factory.scopeIncomplete")}
            </p>
          </Show>
        </Show>
        <openclaw-modal-actions class="factory-modal__actions">
          <Show
            when={dialog().stage === "done"}
            fallback={
              <>
                <button
                  class="btn"
                  type="button"
                  disabled={dialog().stage === "running"}
                  onClick={close}
                >
                  {t("common.cancel")}
                </button>
                <button
                  class={isDelete() ? "btn danger" : "btn primary"}
                  type="button"
                  disabled={dialog().stage === "running"}
                  onClick={() => confirm(false)}
                >
                  {t(isAssign() ? "factory.scopeAssignOnly" : "factory.scopeOnly")}
                </button>
                <button
                  class={isDelete() ? "btn danger" : "btn primary"}
                  type="button"
                  disabled={
                    dialog().stage === "running" || incomplete() || descendantCount() === 0
                  }
                  onClick={() => confirm(true)}
                >
                  {t("factory.scopeInclude", { count: String(descendantCount()) })}
                </button>
              </>
            }
          >
            <button class="btn primary" type="button" autofocus onClick={close}>
              {t("common.close")}
            </button>
          </Show>
        </openclaw-modal-actions>
      </div>
    </Dialog>
  );
}
