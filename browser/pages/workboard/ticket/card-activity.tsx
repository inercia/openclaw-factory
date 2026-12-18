/** @jsxImportSource @solidjs/web */
import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { t } from "../../../i18n/index.ts";
import type { TicketComments, TicketComment } from "../../../lib/factory/body.ts";
import { latestBlockedReport, pendingQuestions } from "../../../lib/factory/blocked.ts";
import { retryFactoryBusy } from "../../../lib/factory/busy-retry.ts";
import { SESSION_ACTIVE_MESSAGE } from "../../../lib/factory/session-launch.ts";
import type { ViewerDeliveryStatus } from "../../../lib/factory/types.ts";
import {
  parseLegacyDeliveryProgress,
  parseProgressEntries,
  type ProgressEntry,
} from "../../../lib/factory/progress.ts";
import {
  isOrderCommentLine,
  isOrderOnlyComment,
  isPromptCommentLine,
  parseOrderComments,
  parsePromptComments,
  summarizePromptComments,
  type OrderKind,
  type OrderRecord,
  type OrderState,
  type PromptClass,
  type PromptInitiator,
  type PromptRecord,
} from "../../../lib/factory/order-record.ts";
import type { FactoryCard } from "../../../lib/workboard/types.ts";
import { formatUpdatedTime, type FactoryProps } from "../view-helpers.tsx";

export function DispatchHistory(props: {
  comments: TicketComments | undefined;
  status: "idle" | "loading" | "ready" | "error";
  reload: () => void;
}) {
  const orders = createMemo(() =>
    parseOrderComments(props.comments?.comments ?? [], "openclaw-factory-plugin")
      .sort((left, right) =>
        Date.parse(right.commentAt ?? right.at) - Date.parse(left.commentAt ?? left.at),
      ),
  );
  return (
    <Show when={orders().length > 0 || props.status === "error" || props.comments?.commentsError}>
      <details class="factory-detail__section factory-dispatch-history">
        <summary>{t("factory.dispatchHistory")} ({orders().length})</summary>
        <Show when={props.status === "loading" && !props.comments}>
          <p class="factory-detail__empty">{t("factory.bodyLoading")}</p>
        </Show>
        <Show when={props.status === "error" || props.comments?.commentsError}>
          <p class="factory-detail__empty">
            {t("factory.dispatchHistoryFailed")} {" "}
            <button type="button" class="btn" onClick={props.reload}>
              {t("common.retry")}
            </button>
          </p>
        </Show>
        <Show when={orders().length > 0}>
          <ul class="factory-detail__list">
            <For each={orders()}>
              {(order) => (
                <li class="factory-dispatch-history__row">
                  <time datetime={order.commentAt ?? order.at}>
                    {formatUpdatedTime(Date.parse(order.commentAt ?? order.at))}
                  </time>
                  <span class={`factory-chip factory-dispatch-history__state factory-dispatch-history__state--${order.state}`}>
                    {t(`factory.dispatchState_${order.state}`)}
                  </span>
                  <span>{order.kind} · {order.episode}</span>
                  <code>{order.sessionKey}</code>
                  <Show when={!order.trusted}>
                    <span class="factory-chip">{t("factory.dispatchUntrusted")}</span>
                  </Show>
                  <Show when={order.reason}>
                    <span>{order.reason}</span>
                  </Show>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </details>
    </Show>
  );
}

export function TicketActivity(props: {
  card: FactoryCard;
  client: FactoryProps["client"];
  connected: boolean;
  comments: TicketComments | undefined;
  status: "idle" | "loading" | "ready" | "error";
  reload: () => void;
  writable: boolean;
  onRequestUpdate: () => void;
}) {
  const [draft, setDraft] = createSignal("");
  const [sending, setSending] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  // Untagged comments only. Classification uses the parsed marker result, not
  // a substring check, so a report that also carries untagged continuation
  // lines stays in Progress instead of being duplicated here.
  const rows = createMemo(() =>
    (props.comments?.comments ?? []).filter(
      (comment) =>
        parseProgressEntries(comment.text).length === 0 &&
        !isOrderOnlyComment(comment.text) &&
        !comment.text.split(/\r?\n/).some(isPromptCommentLine),
    ),
  );

  const submit = () => {
    const client = props.client;
    const text = draft().trim();
    if (!client || !text || sending()) return;
    setSending(true);
    setError(null);
    void client
      .request<{ added?: boolean }>("factory.cards.comment", { id: props.card.id, body: text })
      .then(() => {
        // Clear only after the write is acknowledged; the reload confirms it.
        setDraft("");
        props.reload();
        props.onRequestUpdate();
      })
      .catch((failure: { message?: string }) => {
        setError(failure?.message ?? t("factory.commentFailed"));
      })
      .finally(() => setSending(false));
  };

  return (
    <section class="factory-detail__section factory-detail__activity">
      <Show when={props.status === "loading" && !props.comments}>
        <p class="factory-detail__empty">{t("factory.bodyLoading")}</p>
      </Show>
      <Show when={props.status === "error" || props.comments?.commentsError}>
        <p class="factory-detail__empty">
          {t("factory.commentsFailed")}{" "}
          <button type="button" class="btn" onClick={() => props.reload()}>
            {t("common.retry")}
          </button>
        </p>
      </Show>
      <Show when={props.status === "ready" && !props.comments?.commentsError && rows().length === 0}>
        <p class="factory-detail__empty">{t("factory.noComments")}</p>
      </Show>
      <Show when={rows().length > 0}>
        <table class="factory-detail__activity-table">
          <colgroup>
            <col class="factory-detail__activity-col-time" />
            <col />
          </colgroup>
          <thead>
            <tr>
              <th scope="col">{t("factory.activityTime")}</th>
              <th scope="col">{t("factory.activityText")}</th>
            </tr>
          </thead>
          <tbody>
            <For each={rows()}>
              {(comment) => (
                <tr>
                  <td class="factory-detail__activity-time">
                    <time datetime={comment.createdAt}>
                      {formatUpdatedTime(Date.parse(comment.createdAt))}
                    </time>
                    <Show when={comment.author}>
                      <span class="factory-detail__activity-author">{comment.author}</span>
                    </Show>
                  </td>
                  <td class="factory-detail__activity-text">{comment.text}</td>
                </tr>
              )}
            </For>
          </tbody>
        </table>
      </Show>
      <Show when={props.writable}>
        <div class="factory-detail__comment-compose">
          <textarea
            class="settings-input factory-detail__note"
            aria-label={t("factory.commentPlaceholder")}
            rows="2"
            maxlength="4000"
            placeholder={t("factory.commentPlaceholder")}
            value={draft()}
            disabled={sending()}
            onInput={(event) => setDraft(event.currentTarget.value)}
          />
          <button
            type="button"
            class="btn"
            disabled={sending() || !draft().trim()}
            onClick={submit}
          >
            {sending() ? t("factory.commentSending") : t("factory.addComment")}
          </button>
        </div>
      </Show>
      <Show when={error()}>
        <p class="factory-detail__empty" role="alert">
          {error()}
        </p>
      </Show>
    </section>
  );
}

interface ReportProgressRow {
  readonly kind: "report";
  readonly comment: TicketComment;
  readonly entries: readonly ProgressEntry[];
  /** The comment carries blocked questions: the row needs attention. */
  readonly blocked: boolean;
}

interface OrderProgressRow {
  readonly kind: "order";
  readonly order: OrderRecord;
}

interface PromptProgressRow {
  readonly kind: "prompt";
  readonly prompt: PromptRecord;
}

type ProgressRow = ReportProgressRow | OrderProgressRow | PromptProgressRow;

const ORDER_AUTHOR = "openclaw-factory-plugin";

function orderKindLabel(kind: OrderKind): string {
  const key = kind === "action"
    ? "review"
    : kind === "dispatch"
      ? "scheduler"
      : kind;
  return t(`factory.dispatchOrderKind.${key}`);
}

function orderStateLabel(state: OrderState): string {
  return t(`factory.dispatchOrderState.${state}`);
}

const PROMPT_SUMMARY_CLASSES: readonly PromptClass[] = [
  "START",
  "RESUME",
  "UNBLOCK",
  "DISCUSS",
  "ACTION",
  "NUDGE",
  "VERIFY",
  "REVIEW",
  "INTEGRATE",
  "RECONCILE",
];
const PROMPT_SUMMARY_INITIATORS: readonly PromptInitiator[] = ["user", "system"];

function promptInitiatorLabel(initiator: PromptInitiator): string {
  return t(`factory.promptInitiator.${initiator}`);
}

function orderSortTime(row: ProgressRow): number {
  if (row.kind === "order") return Date.parse(row.order.at);
  if (row.kind === "prompt") return Date.parse(row.prompt.createdAt ?? "");
  return Date.parse(row.comment.createdAt);
}

function progressTextWithoutOrders(text: string): string {
  return text.split(/\r?\n/)
    .filter((line) => !isOrderCommentLine(line) && !isPromptCommentLine(line))
    .join("\n");
}

/**
 * factory: the Progress tab. Only comments that follow the progress convention
 * appear here, marker stripped, as a table. The Comments tab keeps the untagged
 * thread, so a comment belongs to exactly one tab.
 */
export function TicketProgress(props: {
  card: FactoryCard;
  active: boolean;
  client: FactoryProps["client"];
  comments: TicketComments | undefined;
  notes?: string;
  status: "idle" | "loading" | "ready" | "error";
  reload: () => void;
  writable: boolean;
  live: boolean;
  onRequestUpdate: () => void;
  onOpenSession: (sessionKey: string) => void;
  onRequestSessionRecovery: () => void;
}) {
  const [deliveryHead, setDeliveryHead] = createSignal<string | undefined>();
  const [deliveryMode, setDeliveryMode] = createSignal<"direct_merge" | "pull_request" | "agent_assisted" | "none" | undefined>();
  const deliveryReadKey = createMemo(() =>
    `${props.active ? "active" : "hidden"}\u0000${props.card.id}\u0000${props.comments?.comments.length ?? 0}`,
  );
  createEffect(
    () => [deliveryReadKey(), props.client] as const,
    () => {
      const client = props.client;
      if (!props.active || !client) return;
      let stale = false;
      const controller = new AbortController();
      void retryFactoryBusy(
        () => client.request<ViewerDeliveryStatus>("factory.cards.deliveryStatus", { id: props.card.id }),
        { signal: controller.signal },
      )
        .then((value) => {
          if (!stale) {
            setDeliveryHead(value?.headSha);
            setDeliveryMode(value?.integration?.mode ?? (value?.requirements?.integration === false ? "none" : undefined));
          }
        })
        .catch(() => undefined);
      onCleanup(() => {
        stale = true;
        controller.abort();
      });
    },
  );
  // One row per agent report or collapsed dispatch order, newest first. A
  // mixed comment is deliberately split: its report and its order remain in
  // Progress, while the Comments tab still enforces a single-tab boundary.
  const promptSummary = createMemo(() =>
    summarizePromptComments(parsePromptComments(props.comments?.comments ?? [], ORDER_AUTHOR)),
  );
  const promptCountText = (value: number, kind: "all" | PromptClass | PromptInitiator) => {
    if (kind === "all") return t("factory.promptSentTotal", { count: String(value) });
    if (kind === "NUDGE") return t("factory.promptSentNudges", { count: String(value) });
    return t("factory.promptSentCount", { kind, count: String(value) });
  };
  const rows = createMemo<ProgressRow[]>(() => {
    const comments = props.comments?.comments ?? [];
    const reports: ReportProgressRow[] = comments.flatMap((comment) => {
      const entries = parseProgressEntries(progressTextWithoutOrders(comment.text));
      if (!entries.length) return [];
      return [
        {
          kind: "report" as const,
          comment,
          entries,
          blocked: entries.some((entry) => entry.kind === "blocked-question"),
        },
      ];
    });
    const hasFinalDelivery = reports.some((report) =>
      report.entries.some((entry) => entry.kind === "delivery"),
    );
    const legacyDelivery = !hasFinalDelivery && props.card.status === "closed"
      ? parseLegacyDeliveryProgress(props.notes)
      : [];
    if (legacyDelivery.length > 0) {
      reports.push({
        kind: "report",
        comment: {
          id: `legacy-delivery:${props.card.id}`,
          text: legacyDelivery[0]!.body,
          createdAt: new Date(props.card.updatedAt).toISOString(),
        },
        entries: legacyDelivery,
        blocked: false,
      });
    }
    const orders: OrderProgressRow[] = parseOrderComments(comments, ORDER_AUTHOR)
      .filter((order) => order.trusted)
      .map((order) => ({ kind: "order", order }));
    const prompts: PromptProgressRow[] = parsePromptComments(comments, ORDER_AUTHOR)
      .filter((prompt) => prompt.trusted)
      .map((prompt) => ({ kind: "prompt", prompt }));
    return [...reports, ...orders, ...prompts]
      .sort((left, right) => orderSortTime(right) - orderSortTime(left));
  });
  const blockedReports = createMemo(() => rows().flatMap((row) =>
    row.kind === "report" && row.entries.some(
      (entry) => entry.kind === "blocked-text" || entry.kind === "blocked-question",
    )
      ? [{
          time: orderSortTime(row),
          questions: row.entries.filter((entry) => entry.kind === "blocked-question"),
        }]
      : [],
  ));
  const answerQuestion = (row: ReportProgressRow, number: number) => {
    const time = orderSortTime(row);
    const reports = blockedReports();
    // An answer has no report ID. Use only the immediately preceding report;
    // tied timestamps cannot identify which report was active at submission.
    const index = reports.findIndex((candidate) => candidate.time <= time);
    const candidate = reports[index];
    if (!candidate || candidate.time === time || reports[index + 1]?.time === candidate.time) return;
    return candidate.questions[number - 1]?.body;
  };
  const report = createMemo(() => latestBlockedReport(props.comments?.comments ?? []));
  const isCurrentReport = (row: ProgressRow) =>
    row.kind === "report" && report()?.commentId === row.comment.id;
  const formOpen = (row: ReportProgressRow) =>
    props.writable &&
    row.blocked &&
    isCurrentReport(row) &&
    (report()?.questions.length ?? 0) > 0;
  const currentReportRow = (row: ReportProgressRow) =>
    row.blocked && isCurrentReport(row);
  const pending = createMemo(() => {
    const blocked = report();
    return blocked ? pendingQuestions(blocked) : [];
  });
  /**
   * Bodies for the Text cell; the marker is already stripped. The current
   * report repeats its questions in the numbered form, so they are omitted
   * from the cell to avoid showing the same text twice. A stale report keeps
   * its question text because it has no form.
   */
  const visibleEntries = (row: ReportProgressRow) => {
    const hasForm = formOpen(row);
    return row.entries.filter((entry) => !hasForm || entry.kind !== "blocked-question");
  };

  const rowTime = (row: ProgressRow) => {
    if (row.kind === "prompt") {
      return <time datetime={row.prompt.createdAt}>
        {formatUpdatedTime(Date.parse(row.prompt.createdAt ?? ""))}
      </time>;
    }
    if (row.kind === "report") {
      return (
        <>
          <time datetime={row.comment.createdAt}>
            {formatUpdatedTime(Date.parse(row.comment.createdAt))}
          </time>
          <Show when={row.comment.author}>
            <span class="factory-detail__activity-author">{row.comment.author}</span>
          </Show>
        </>
      );
    }
    const order = row.order;
    const shortSession = order.sessionKey.split(":").filter(Boolean).at(-1) ?? order.sessionKey;
    return (
      <>
        <time
          datetime={order.at}
          title={t("factory.dispatchOrderSession", { session: order.sessionKey })}
        >
          {formatUpdatedTime(Date.parse(order.at))}
        </time>
        <span class="factory-detail__activity-author">{order.author}</span>
        <span class="factory-detail__activity-session" title={order.sessionKey}>
          {shortSession}
        </span>
        <Show when={order.state !== "pending" && order.commentAt}>
          <time class="factory-detail__activity-outcome-time" datetime={order.commentAt}>
            {t("factory.dispatchOrderOutcomeTime", {
              time: formatUpdatedTime(Date.parse(order.commentAt!)),
            })}
          </time>
        </Show>
      </>
    );
  };

  const rowContent = (row: ProgressRow) => {
    if (row.kind === "prompt") {
      return (
        <div class="factory-detail__prompt-record">
          <div class="factory-detail__prompt-primary">
            <span class="factory-chip factory-detail__prompt-class">
              {row.prompt.promptClass}
            </span>
            <strong>{row.prompt.name}</strong>
          </div>
          <div class="factory-detail__prompt-secondary">
            {promptInitiatorLabel(row.prompt.initiator)}
          </div>
        </div>
      );
    }
    if (row.kind === "order") {
      const order = row.order;
      return (
        <div class="factory-detail__dispatch-order">
          <div class="factory-detail__dispatch-order-badges">
            <span class="factory-chip factory-detail__order-kind factory-detail__order-kind--legacy">
              {t("factory.promptLegacy")}
            </span>
            <span class="factory-chip factory-detail__order-kind">
              {orderKindLabel(order.kind)}
            </span>
            <span class={`factory-chip factory-detail__order-state factory-detail__order-state--${order.state}`}>
              {orderStateLabel(order.state)}
            </span>
          </div>
          <Show when={order.from !== order.phase}>
            <p
              class="factory-detail__activity-body"
              aria-label={t("factory.dispatchOrderPhase", {
                from: order.from,
                phase: order.phase,
              })}
            >
              {t("factory.dispatchOrderPhase", { from: order.from, phase: order.phase })}
            </p>
          </Show>
          <Show when={order.state === "failed" && order.reason}>
            <p class="factory-detail__activity-body">{order.reason}</p>
          </Show>
        </div>
      );
    }
    return (
      <>
        <Show when={row.entries.some((entry) => entry.kind === "check" || entry.kind === "review")}>
          <div class="factory-detail__delivery-record">
            <For each={row.entries.filter((entry) => entry.kind === "check" || entry.kind === "review")}>
              {(entry) => (
                <>
                  <span class="factory-chip factory-delivery-record__kind">{entry.kind === "check" ? t("factory.deliveryCheck") : t("factory.deliveryReview")}</span>
                  <span class={`factory-chip factory-delivery-record__result factory-delivery-record__result--${entry.result?.toLowerCase()}`}>
                    {entry.result}
                  </span>
                  <button
                    type="button"
                    class="factory-chip factory-delivery-record__sha"
                    title="Copy commit SHA"
                    onClick={() => void navigator.clipboard?.writeText(entry.sha ?? "")}
                  >
                    {entry.sha?.slice(0, 8)}
                  </button>
                  <Show when={deliveryHead() && entry.sha !== deliveryHead()?.slice(0, entry.sha?.length)}>
                    <span class="factory-chip factory-delivery-record__outdated">{t("factory.deliveryRecordOutdated")}</span>
                  </Show>
                </>
              )}
            </For>
          </div>
        </Show>
        <Show when={row.entries.some((entry) => entry.kind === "malformed-record")}>
          <span class="factory-chip factory-delivery-record__malformed">{t("factory.deliveryRecordMalformed")}</span>
        </Show>
        <Show when={row.entries.some((entry) => entry.kind === "delivery" || entry.kind === "delivery-legacy")}>
          <div class="factory-detail__delivery-record factory-delivery-record__final">
            <For each={row.entries.filter((entry) => entry.kind === "delivery" || entry.kind === "delivery-legacy")}>
              {(entry) => (
                <>
                  <span class="factory-chip factory-delivery-record__kind">Delivery</span>
                  <Show when={entry.kind === "delivery"} fallback={<span class="factory-chip">Legacy note</span>}>
                    <span class="factory-chip factory-delivery-record__result factory-delivery-record__result--ok">
                      {entry.deliveryOutcome === "INTEGRATED" ? "Integrated" : "Verified"}
                    </span>
                  </Show>
                  <Show when={entry.kind === "delivery" && deliveryMode()}>
                    <span class="factory-chip">{deliveryMode() === "none" ? "No integration" : deliveryMode()!.replaceAll("_", " ")}</span>
                  </Show>
                  <Show when={entry.source}>
                    {(source) => <button type="button" class="factory-chip factory-delivery-record__sha" title="Copy source SHA" onClick={() => void navigator.clipboard?.writeText(source())}>{source().slice(0, 8)}</button>}
                  </Show>
                  <Show when={entry.targetBranch && entry.resultingSha}>
                    <span class="factory-chip">{entry.targetBranch}@{entry.resultingSha?.slice(0, 8)}</span>
                  </Show>
                </>
              )}
            </For>
          </div>
          <For each={row.entries.filter((entry) => entry.kind === "delivery")}>
            {(entry) => (
              <dl class="factory-detail__delivery-fields">
                <Show when={entry.verificationResult}><dt>Result</dt><dd>{entry.verificationResult}</dd></Show>
                <Show when={entry.checks}><dt>Checks</dt><dd>{entry.checks}</dd></Show>
                <Show when={entry.limitations}><dt>Limitations</dt><dd>{entry.limitations}</dd></Show>
              </dl>
            )}
          </For>
        </Show>
        <For each={visibleEntries(row)}>
          {(entry) => {
            const number = entry.number;
            if (entry.kind !== "blocked-answer" || number === undefined) {
              if (entry.kind === "delivery") return null;
              return <p class="factory-detail__activity-body">{entry.body}</p>;
            }
            return (
              <>
                <p class="factory-detail__activity-body">
                  {t("factory.answerToQuestion", { number: String(number), answer: entry.body })}
                </p>
                <Show when={answerQuestion(row, number)}>
                  {(question) => <p class="factory-detail__activity-body">{question()}</p>}
                </Show>
              </>
            );
          }}
        </For>
        {/* The form belongs only to the newest report while the ticket is
            blocked. Stored answers remain visible and are never re-sent. */}
        <Show when={currentReportRow(row)}>
          <Show
            when={props.writable}
            fallback={<p class="factory-detail__empty">{t("factory.answerReadOnly")}</p>}
          >
            <Show when={(report()?.questions.length ?? 0) > 0}>
              <ol class="factory-detail__list factory-detail__progress-answers">
                <For each={report()!.questions}>
                  {(question) => (
                    <li>
                      <Show
                        when={answerOf(question.number)}
                        fallback={
                          <label class="factory-detail__text">
                            {question.number}. {question.text}
                            <textarea
                              class="settings-input factory-detail__note"
                              rows="2"
                              maxlength="2000"
                              placeholder={t("factory.answerPlaceholder")}
                              value={answers()[question.number] ?? ""}
                              disabled={sending()}
                              onInput={(event) => {
                                setSendError(null);
                                setAnswers({
                                  ...answers(),
                                  [question.number]: event.currentTarget.value,
                                });
                              }}
                            />
                          </label>
                        }
                      >
                        {(answer) => (
                          <>
                            <span class="factory-detail__text">
                              {question.number}. {question.text}
                            </span>
                            <p class="factory-detail__activity-body">
                              <span class="factory-detail__activity-author">
                                {t("factory.answerRecorded")}
                              </span>{" "}
                              {answer().text}
                            </p>
                          </>
                        )}
                      </Show>
                    </li>
                  )}
                </For>
              </ol>
              <Show when={submittable().length > 0}>
                <button
                  type="button"
                  class="btn primary factory-detail__answer-submit"
                  disabled={!canSubmit()}
                  title={props.live ? SESSION_ACTIVE_MESSAGE : undefined}
                  aria-describedby={props.live ? "factory-detail-answer-live" : undefined}
                  onClick={submit}
                >
                  {sending()
                    ? t("factory.answerSending")
                    : props.live
                      ? t("factory.answerWaiting")
                      : t("factory.answerSubmit")}
                </button>
                <Show when={props.live}>
                  <p
                    id="factory-detail-answer-live"
                    class="factory-detail__empty factory-detail__answer-status"
                    role="status"
                  >
                    {t("factory.answerLiveWait")}
                  </p>
                </Show>
              </Show>
              <Show when={submittable().length === 0}>
                <p class="factory-detail__empty">{t("factory.answerAllRecorded")}</p>
              </Show>
            </Show>
          </Show>
          <Show when={sendError()}>
            <>
              <p class="factory-detail__empty" role="alert">
                {sendError()}
              </p>
              <Show when={sessionRecoveryRequired()}>
                <button type="button" class="btn" onClick={props.onRequestSessionRecovery}>
                  {t("factory.answerReviewSessionRecovery")}
                </button>
              </Show>
            </>
          </Show>
        </Show>
      </>
    );
  };
  const [drafts, setDrafts] = createSignal<Record<string, Record<number, string>>>({});
  const [sending, setSending] = createSignal(false);
  const [sendError, setSendError] = createSignal<string | null>(null);
  const [sessionRecoveryRequired, setSessionRecoveryRequired] = createSignal(false);
  const answers = () => drafts()[report()?.commentId ?? ""] ?? {};
  const setAnswers = (next: Record<number, string>) => {
    const reportId = report()?.commentId;
    if (!reportId) return;
    setDrafts((current) => ({ ...current, [reportId]: next }));
  };
  const answerOf = (number: number) => (answers()[number] ?? "").trim()
    ? undefined
    : report()?.answers.find((answer) => answer.number === number);
  const submittable = createMemo(() => {
    const current = report();
    if (!current) return [];
    const pendingNumbers = new Set(pending().map((question) => question.number));
    return current.questions.filter((question) =>
      pendingNumbers.has(question.number) || Boolean((answers()[question.number] ?? "").trim()),
    );
  });
  const canSubmit = () =>
    !sending() &&
    !props.live &&
    !sessionRecoveryRequired() &&
    submittable().some((question) => (answers()[question.number] ?? "").trim());

  const recoveryCode = (code: unknown): boolean => typeof code === "string" && [
    "AMBIGUOUS_LINK",
    "LINK_UNKNOWN",
    "SESSION_LINK_CHANGED",
    "SESSION_MISSING",
    "SESSION_RESTORE_FAILED",
    "SESSION_WORKTREE_AMBIGUOUS",
    "SESSION_WORKTREE_REPAIR_UNAVAILABLE",
    "SESSION_WORKTREE_UNVERIFIED",
  ].includes(code);

  const submit = () => {
    const client = props.client;
    const blocked = report();
    // The rendered disabled state can become stale between a lifecycle update
    // and a browser event. Recheck the live prop at the mutation boundary.
    if (!client || !blocked || sending() || props.live) return;
    const filled = submittable()
      .map((question) => ({ number: question.number, text: (answers()[question.number] ?? "").trim() }))
      .filter((answer) => answer.text);
    if (!filled.length) return;
    setSending(true);
    setSendError(null);
    void client
      .request<{
        sessionKey?: string;
        phaseDispatch?: {
          state: "accepted" | "partial" | "failed";
          code?: string;
          reason?: string;
        };
      }>("factory.cards.unblock", {
        id: props.card.id,
        reportId: blocked.commentId,
        answers: filled,
      })
      .then((result) => {
        const dispatch = result?.phaseDispatch;
        if (dispatch && dispatch.state !== "accepted") {
          const recovery = recoveryCode(dispatch.code);
          setSessionRecoveryRequired(recovery);
          setSendError(recovery
            ? t("factory.answerSessionRecovery", { reason: dispatch.reason ?? t("factory.unblockFailed") })
            : dispatch.state === "partial"
            ? t("factory.answerDispatchUncertain", { reason: dispatch.reason ?? t("factory.unblockFailed") })
            : t("factory.answerDispatchFailed", { reason: dispatch.reason ?? t("factory.unblockFailed") }));
          return;
        }
        setSessionRecoveryRequired(false);
        setAnswers({});
        props.reload();
        props.onRequestUpdate();
        if (result?.sessionKey) props.onOpenSession(result.sessionKey);
      })
      .catch((error: { message?: string }) => {
        // A partial write may have already landed. Keep the rendered form and
        // draft stable so retry remains possible without duplicating the
        // answer; the transport re-reads and deduplicates before dispatch.
        setSendError(error?.message ?? t("factory.unblockFailed"));
      })
      .finally(() => setSending(false));
  };

  return (
    <section class="factory-detail__section factory-detail__progress">
      <Show when={props.status === "loading" && !props.comments}>
        <p class="factory-detail__empty">{t("factory.bodyLoading")}</p>
      </Show>
      <Show when={props.status === "error" || props.comments?.commentsError}>
        <p class="factory-detail__empty">
          {t("factory.commentsFailed")}{" "}
          <button type="button" class="btn" onClick={() => props.reload()}>
            {t("common.retry")}
          </button>
        </p>
      </Show>
      <Show when={props.status === "ready" && !props.comments?.commentsError && rows().length === 0}>
        <p class="factory-detail__empty">{t("factory.noProgress")}</p>
      </Show>
      <Show when={promptSummary().sent > 0}>
        <section class="factory-detail__prompt-summary" aria-label={t("factory.promptSummaryLabel")}>
          <strong>{promptCountText(promptSummary().sent, "all")}</strong>
          <div class="factory-detail__prompt-summary-groups">
            <span class="factory-detail__prompt-summary-group" aria-label={t("factory.promptSummaryByClass")}>
              <For each={PROMPT_SUMMARY_CLASSES.filter((kind) => (promptSummary().byClass.get(kind) ?? 0) > 0)}>
                {(kind) => (
                  <span class="factory-chip">
                    {promptCountText(promptSummary().byClass.get(kind) ?? 0, kind)}
                  </span>
                )}
              </For>
            </span>
            <span class="factory-detail__prompt-summary-group" aria-label={t("factory.promptSummaryByInitiator")}>
              <For each={PROMPT_SUMMARY_INITIATORS.filter((initiator) => (promptSummary().byInitiator.get(initiator) ?? 0) > 0)}>
                {(initiator) => (
                  <span class="factory-chip">
                    {t("factory.promptSentByInitiator", {
                      initiator: promptInitiatorLabel(initiator),
                      count: String(promptSummary().byInitiator.get(initiator) ?? 0),
                    })}
                  </span>
                )}
              </For>
            </span>
          </div>
        </section>
      </Show>
      <Show when={rows().length > 0}>
        <table class="factory-detail__activity-table factory-detail__activity-table--progress">
          <colgroup>
            <col class="factory-detail__activity-col-time" />
            <col />
          </colgroup>
          <thead>
            <tr>
              <th scope="col">{t("factory.activityTime")}</th>
              <th scope="col">{t("factory.activityText")}</th>
            </tr>
          </thead>
          <tbody>
            <For each={rows()}>
              {(row) => (
                <tr
                  class={[
                    "factory-detail__activity-row",
                    row.kind === "prompt"
                      ? "factory-detail__activity-row--prompt"
                      : row.kind === "order"
                      ? "factory-detail__activity-row--order"
                      : "factory-detail__activity-row--progress",
                    row.kind === "report" && row.blocked
                      ? "factory-detail__activity-row--blocked"
                      : "",
                  ]}
                >
                  <td class="factory-detail__activity-time">
                    {rowTime(row)}
                  </td>
                  <td class="factory-detail__activity-text">
                    {rowContent(row)}
                  </td>
                </tr>
              )}
            </For>
          </tbody>
        </table>
      </Show>
    </section>
  );
}
