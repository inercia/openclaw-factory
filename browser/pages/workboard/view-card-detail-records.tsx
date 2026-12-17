/** @jsxImportSource @solidjs/web */
import type { FactoryRunAttempt, FactoryProof } from "@openclaw/factory-contract";
import { For, Show, createMemo } from "solid-js";
import type { JSX } from "@solidjs/web";
import { icons } from "../../components/icons.tsx";
import { t } from "../../i18n/index.ts";
import { formatUiExternalText } from "../../lib/format-error.ts";
import type { FactoryCard, FactoryDependencyState } from "../../lib/workboard/types.ts";
import { formatStatusLabel, formatUpdatedTime } from "./view-helpers.tsx";

export function DependencyDetailList(props: { dependencies: FactoryDependencyState }) {
  return (
    <Show when={props.dependencies.parents.length}>
      <section class="factory-detail__section">
        <h3>{t("factory.dependencies")}</h3>
        <ul class="factory-detail__list factory-detail__dependencies">
          <For each={props.dependencies.parents} keyed={(parent) => parent.id}>
            {(parent) => (
              <li
                class={{
                  "is-done": parent().done,
                  "is-blocked":
                    !parent().done && (parent().missing || parent().status !== undefined),
                }}
              >
                {parent().done || (!parent().missing && parent().status === undefined) ? (
                  <span class="factory-detail__dependency-spacer" />
                ) : (
                  icons.alertTriangle
                )}
                <span>{parent().title}</span>
                <span>
                  {parent().missing
                    ? t("factory.dependencyStatusMissing")
                    : parent().status
                      ? formatStatusLabel(parent().status!)
                      : t("factory.dependencyStatusNotLoaded")}
                </span>
              </li>
            )}
          </For>
        </ul>
      </section>
    </Show>
  );
}

export function DetailRow(props: { label: string; value: unknown }) {
  const text = () =>
    typeof props.value === "string" || typeof props.value === "number"
      ? String(props.value).trim()
      : "";
  return (
    <Show when={text()}>
      <div class="factory-detail__row">
        <span>{props.label}</span>
        <strong>{text()}</strong>
      </div>
    </Show>
  );
}

function DetailList(props: { title: string; values: readonly string[] }) {
  const entries = createMemo(() =>
    props.values
      .map((value, index) => ({ index, text: value.trim() }))
      .filter((entry) => entry.text),
  );
  return (
    <Show when={entries().length}>
      <section class="factory-detail__section">
        <h3>{props.title}</h3>
        <ol class="factory-detail__list">
          <For each={entries()} keyed={(entry) => entry.index}>
            {(entry) => <li>{entry().text}</li>}
          </For>
        </ol>
      </section>
    </Show>
  );
}

function DetailTime(props: { value: number | undefined }) {
  const time = createMemo(() => {
    const value = props.value;
    const label = formatUpdatedTime(value);
    return value === undefined || !label
      ? undefined
      : { label, iso: new Date(value).toISOString() };
  });
  return (
    <Show when={time()}>
      {(value) => (
        <time class="factory-detail__record-date" datetime={value().iso}>
          {value().label}
        </time>
      )}
    </Show>
  );
}

const attemptStatusKeys: Record<FactoryRunAttempt["status"], string> = {
  running: "factory.lifecycleRunning",
  succeeded: "factory.lifecycleDone",
  failed: "factory.lifecycleFailed",
  blocked: "factory.status.blocked",
  stopped: "factory.lifecycleStopped",
};

function AttemptDetails(props: { attempts: readonly FactoryRunAttempt[] }) {
  return (
    <Show when={props.attempts.length}>
      <section class="factory-detail__section">
        <h3>{t("factory.badgeAttempts", { count: String(props.attempts.length) })}</h3>
        <ol class="factory-detail__records">
          <For each={props.attempts} keyed={(entry) => entry.id}>
            {(entry, index) => (
              <li>
                <div class="factory-detail__record-heading">
                  <strong>
                    {t("factory.detailAttemptTitle", { number: String(index() + 1) })}
                  </strong>
                  <span>{t(attemptStatusKeys[entry().status])}</span>
                </div>
                {entry().model ? <p>{entry().model}</p> : undefined}
                {entry().sessionKey ? (
                  <p class="factory-detail__record-reference">{entry().sessionKey}</p>
                ) : undefined}
                {entry().error ? <p>{formatUiExternalText(entry().error)}</p> : undefined}
                <div class="factory-detail__record-date">
                  <DetailTime value={entry().startedAt} />
                  {formatUpdatedTime(entry().startedAt) && formatUpdatedTime(entry().endedAt)
                    ? " → "
                    : undefined}
                  <DetailTime value={entry().endedAt} />
                </div>
              </li>
            )}
          </For>
        </ol>
      </section>
    </Show>
  );
}

const proofStatusKeys: Record<FactoryProof["status"], string> = {
  passed: "factory.proofPassed",
  failed: "factory.lifecycleFailed",
  skipped: "factory.proofSkipped",
  unknown: "factory.proofUnknown",
};

function ProofDetails(props: { proof: readonly FactoryProof[] }) {
  return (
    <Show when={props.proof.length}>
      <section class="factory-detail__section">
        <h3>{t("factory.detailProof")}</h3>
        <ol class="factory-detail__records">
          <For each={props.proof} keyed={(entry) => entry.id}>
            {(entry) => (
              <li>
                <div class="factory-detail__record-heading">
                  <strong>{entry().label || t("factory.detailProof")}</strong>
                  <span>{t(proofStatusKeys[entry().status])}</span>
                </div>
                {entry().command ? <code>{entry().command}</code> : undefined}
                {entry().url ? (
                  <p class="factory-detail__record-reference">{entry().url}</p>
                ) : undefined}
                {entry().note ? <p>{entry().note}</p> : undefined}
                <DetailTime value={entry().createdAt} />
              </li>
            )}
          </For>
        </ol>
      </section>
    </Show>
  );
}

function joinDetailParts(...values: unknown[]): string {
  return values.filter(Boolean).join(" - ");
}

function detailValues<T>(entries: readonly T[], ...fields: Array<keyof T>): string[] {
  return entries.map((entry) => joinDetailParts(...fields.map((field) => entry[field])));
}

function getDetailSections(card: FactoryCard) {
  const links = card.metadata?.links ?? [];
  const artifacts = card.metadata?.artifacts ?? [];
  const attachments = card.metadata?.attachments ?? [];
  const diagnostics = card.metadata?.diagnostics ?? [];
  const workerLogs = card.metadata?.workerLogs ?? [];
  const workerProtocol = card.metadata?.workerProtocol;
  const detailSections: Array<readonly [string, readonly string[]]> = [
    [
      t("factory.badgeLinks", { count: String(links.length) }),
      detailValues(links, "type", "title", "targetCardId", "url"),
    ],
    [
      t("factory.badgeArtifacts", { count: String(artifacts.length) }),
      detailValues(artifacts, "label", "url", "path", "mimeType"),
    ],
    [
      t("factory.badgeAttachments", { count: String(attachments.length) }),
      detailValues(attachments, "fileName", "mimeType", "note"),
    ],
    [
      t("factory.detailDiagnostics"),
      diagnostics.map((entry) =>
        joinDetailParts(
          `${entry.severity}: ${formatUiExternalText(entry.title)}`,
          formatUiExternalText(entry.detail),
          t("factory.detailOccurrences", { count: String(entry.count) }),
          t("factory.detailFirstSeen", { time: formatUpdatedTime(entry.firstSeenAt) }),
          t("factory.detailLastSeen", { time: formatUpdatedTime(entry.lastSeenAt) }),
        ),
      ),
    ],
    [
      t("factory.detailWorkerLogs"),
      workerLogs.map((entry) => `${entry.level}: ${formatUiExternalText(entry.message)}`),
    ],
    [
      t("factory.detailWorkerProtocol"),
      workerProtocol
        ? [
            workerProtocol.state,
            formatUiExternalText(workerProtocol.detail),
            workerProtocol.updatedAt
              ? t("factory.detailUpdatedValue", {
                  time: formatUpdatedTime(workerProtocol.updatedAt),
                })
              : "",
          ]
        : [],
    ],
  ];
  return detailSections;
}

export function technicalDetailsData(card: FactoryCard, linkedSessionKey: string | undefined) {
  const attempts = [...(card.metadata?.attempts ?? [])];
  const proof = [...(card.metadata?.proof ?? [])];
  const automation = card.metadata?.automation;
  const metadata = card.metadata;
  const notifications = [...(metadata?.notifications ?? [])];
  const metadataFields: Array<readonly [string, string | number | undefined]> = [
    [t("factory.fieldSession"), linkedSessionKey],
    [t("factory.detailRun"), card.runId ?? card.execution?.runId],
    [t("factory.detailTenant"), automation?.tenant],
    [
      t("factory.detailTemplate"),
      metadata?.templateId ? t(`factory.template.${metadata.templateId}`) : undefined,
    ],
    [t("factory.detailFailures"), metadata?.failureCount],
    [t("factory.fieldLegacyWorktree"), metadata?.tickets?.worktree],
    [t("factory.fieldLegacyWorktree") + ` (${t("factory.fieldWorktreeBranch")})`, metadata?.tickets?.worktreeBranch],
    [
      t("factory.fieldStatus"),
      metadata?.stale
        ? `${t("factory.badgeStale")}: ${formatUiExternalText(metadata.stale.reason)}`
        : undefined,
    ],
    [
      t("factory.detailClaim"),
      metadata?.claim ? formatUiExternalText(metadata.claim.ownerId) : undefined,
    ],
    [
      t("factory.detailHeartbeat"),
      metadata?.claim ? formatUpdatedTime(metadata.claim.lastHeartbeatAt) : undefined,
    ],
  ];
  const detailSections = getDetailSections(card);
  const hasTechnicalDetails = Boolean(
    linkedSessionKey ||
    card.runId ||
    card.execution?.runId ||
    automation?.tenant ||
    metadataFields.some(([, value]) => value !== undefined && value !== "") ||
    notifications.length ||
    attempts.length ||
    proof.length ||
    detailSections.some(([, values]) => values.some((value) => value.trim())),
  );
  return {
    attempts,
    proof,
    automation,
    metadataFields,
    notifications,
    detailSections,
    hasTechnicalDetails,
  };
}

export function TechnicalDetails(props: {
  data: ReturnType<typeof technicalDetailsData>;
  active: boolean;
  /** Content that belongs to the Details tab but not to technical metadata. */
  content?: JSX.Element;
}) {
  return (
    <section
      class="factory-detail__tabpanel factory-detail__technical"
      id="factory-detail-panel-details"
      role="tabpanel"
      aria-labelledby="factory-detail-tab-details"
      tabindex="0"
      hidden={!props.active}
    >
      {props.content}
      <Show when={props.data.hasTechnicalDetails}>
        <h3>{t("factory.detailTechnical")}</h3>
        <div class="factory-detail__technical-properties">
          <For each={props.data.metadataFields} keyed={(field) => field[0]}>
            {(field) => <DetailRow label={field()[0]} value={field()[1]} />}
          </For>
        </div>
        <Show when={props.data.notifications.length}>
          <section class="factory-detail__section">
            <h3>{t("factory.detailNotifications")}</h3>
            <ol class="factory-detail__list">
              <For each={props.data.notifications} keyed={(notification) => notification.id}>
                {(notification) => <li>{formatUiExternalText(notification().message)}</li>}
              </For>
            </ol>
          </section>
        </Show>
        <AttemptDetails attempts={props.data.attempts} />
        <ProofDetails proof={props.data.proof} />
        <For each={props.data.detailSections} keyed={(section) => section[0]}>
          {(section) => <DetailList title={section()[0]} values={section()[1]} />}
        </For>
      </Show>
    </section>
  );
}
