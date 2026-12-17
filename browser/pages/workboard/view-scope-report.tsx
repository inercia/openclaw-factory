/** @jsxImportSource @solidjs/web */
import { For, Show } from "solid-js";
import { t } from "../../i18n/index.ts";
import type { FactoryCascadeReport, FactoryCascadeSkipReason } from "../../lib/workboard/types.ts";

function reasonLabel(reason: FactoryCascadeSkipReason): string {
  return t(`factory.scopeReason_${reason.replace(/-/g, "_")}`);
}

/** Gateway text is shown as-is; our own codes are translated. */
const KNOWN_MESSAGES = [
  "changed",
  "children-changed",
  "unreadable",
  "move-failed",
  "delete-failed",
  "delete-guard",
  "archive-failed",
] as const;

function messageLabel(message: string): string {
  const known = KNOWN_MESSAGES.find((code) => code === message);
  return known ? t(`factory.scopeMessage_${known.replace(/-/g, "_")}`) : message;
}

function reportCounts(report: FactoryCascadeReport) {
  return [
    report.moved.length ? t("factory.scopeReportMoved", { count: String(report.moved.length) }) : "",
    report.archived.length
      ? t("factory.scopeReportArchived", { count: String(report.archived.length) })
      : "",
    report.deleted.length
      ? t("factory.scopeReportDeleted", { count: String(report.deleted.length) })
      : "",
    report.unchanged.length
      ? t("factory.scopeReportUnchanged", { count: String(report.unchanged.length) })
      : "",
    report.skipped.length
      ? t("factory.scopeReportSkipped", { count: String(report.skipped.length) })
      : "",
    report.conflicts.length
      ? t("factory.scopeReportConflicts", { count: String(report.conflicts.length) })
      : "",
    report.failed.length ? t("factory.scopeReportFailed", { count: String(report.failed.length) }) : "",
  ]
    .filter(Boolean)
    .join(", ");
}

/** The combined outcome of one confirmed scope, for one card or a selection. */
export function ScopeReport(props: { report: FactoryCascadeReport }) {
  return (
    <div class="factory-scope-report">
      <p>{reportCounts(props.report)}</p>
      <Show when={props.report.skipped.length}>
        <ul class="factory-detail__list">
          <For each={props.report.skipped}>
            {(entry) => (
              <li>
                <code>{entry.id}</code> — {reasonLabel(entry.reason)}
              </li>
            )}
          </For>
        </ul>
      </Show>
      <Show when={props.report.conflicts.length || props.report.failed.length}>
        <ul class="factory-detail__list">
          <For each={[...props.report.conflicts, ...props.report.failed]}>
            {(entry) => (
              <li>
                <code>{entry.id}</code> — {messageLabel(entry.message)}
              </li>
            )}
          </For>
        </ul>
      </Show>
    </div>
  );
}
