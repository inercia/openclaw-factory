/** @jsxImportSource @solidjs/web */
import { createMemo, createEffect, onCleanup, For, Show } from "solid-js";
import { AgentAvatar } from "../../components/host-components.tsx";
import { icons } from "../../components/icons.tsx";
import { t } from "../../i18n/index.ts";
import { createElementRefs } from "../../lib/element-refs.ts";
import { formatUiExternalText } from "../../lib/format-error.ts";
import { formatDurationCompact } from "../../lib/format.ts";
import type { SchedulerRecoverySummary } from "../../lib/factory/scheduler-service-client.ts";
import { selectCardAlert, type CardAlert } from "../../lib/workboard/card-alerts.ts";
import type { FactoryCard, FactoryLifecycle } from "../../lib/workboard/types.ts";
import type { GatewaySessionRow } from "../../api/types.ts";
import { cardAgentLabel, findCardAgent } from "./agent-filter.ts";
import { RelativeTime } from "./view-card-time.tsx";
import {
  formatPriorityLabel,
  formatUpdatedTime,
  LifecycleIcon,
  PriorityIcon,
  type FactoryProps,
} from "./view-helpers.tsx";
import { SessionStatus, type SessionStatusPresentation } from "./view-session-status.tsx";
import { classifyFactoryCardExecution } from "../../lib/workboard/execution-mode.ts";
function alertLabel(alert: CardAlert) {
  if (alert.kind === "stale") {
    if (alert.ageMs === undefined) {
      return t("factory.sessionStatus.stale");
    }
    const minutes = Math.max(1, Math.floor((alert.ageMs ?? 0) / 60_000));
    return t("factory.cardStaleAge", {
      age: formatDurationCompact(minutes * 60_000) ?? "",
    });
  }
  if (alert.kind === "dependency") {
    return t("factory.dependenciesBlocked", {
      count: String(alert.count),
    });
  }
  if (alert.kind === "scheduling") {
    if (alert.title === "repository missing") return t("factory.schedulingRepositoryMissing");
    if (alert.title === "unassigned") return t("factory.schedulingUnassigned");
    if (alert.title === "assignee is not a Gateway agent") {
      return t("factory.schedulingAssigneeInvalid");
    }
    if (alert.title === "marked manual-only") return t("factory.schedulingManualOnly");
    if (alert.title === "managed worktree reservation is parked") {
      return t("factory.schedulingWorktreeParked");
    }
  }
  return formatUiExternalText(alert.title);
}
export function CardAlertView(input: {
  alerts: CardAlert[];
  descriptionId: string;
  /** Reduced cards keep only the indicator; the description carries the text. */
  markerOnly?: boolean;
}) {
  const alert = createMemo(() => selectCardAlert(input.alerts));
  const fullText = createMemo(() =>
    input.alerts
      .map((entry) =>
        [
          ...new Set(
            [
              alertLabel(entry),
              formatUiExternalText(entry.title),
              formatUiExternalText(entry.detail),
            ].filter(Boolean),
          ),
        ].join(" — "),
      )
      .join("\n"),
  );
  const marker = (severity: string) => (
    <span
      class={["factory-card__alert-marker", `factory-card__alert-marker--${severity}`]}
      title={fullText()}
      aria-hidden="true"
    >
      {severity === "info" ? icons.info : icons.alertTriangle}
    </span>
  );
  return (
    <Show when={alert()}>
      {(activeAlert) => (
        <>
          {input.markerOnly ? (
            marker(activeAlert().severity)
          ) : (
            <div
              class={["factory-card__alert", `factory-card__alert--${activeAlert().severity}`]}
              title={fullText()}
            >
              <span class="factory-truncate">{alertLabel(activeAlert())}</span>
              <span class="factory-card__alert-marker" aria-hidden="true">
                {activeAlert().severity === "info" ? icons.info : icons.alertTriangle}
              </span>
            </div>
          )}
          <span id={input.descriptionId} hidden>
            {fullText()}
          </span>
        </>
      )}
    </Show>
  );
}
export function CardUpdatedTime(input: { updatedAt: number | undefined; now: number }) {
  return (
    <Show
      when={
        input.updatedAt === undefined
          ? undefined
          : {
              value: input.updatedAt,
            }
      }
    >
      {(timestamp) => (
        <time
          class="factory-card__updated"
          datetime={new Date(timestamp().value).toISOString()}
          title={t("factory.detailUpdatedValue", {
            time: formatUpdatedTime(timestamp().value),
          })}
        >
          <RelativeTime timestamp={timestamp().value} now={input.now} />
        </time>
      )}
    </Show>
  );
}
/**
 * When a closed ticket was closed, for the reduced board card. The relative
 * time is the visible label; the absolute timestamp stays in the title, the
 * same contract as CardUpdatedTime.
 */
export function CardClosedTime(input: { closedAt: number | undefined; now: number }) {
  return (
    <Show
      when={
        input.closedAt === undefined
          ? undefined
          : {
              value: input.closedAt,
            }
      }
    >
      {(timestamp) => (
        <time
          class="factory-card__updated factory-card__closed-time"
          datetime={new Date(timestamp().value).toISOString()}
          title={t("factory.cardClosedValue", {
            time: formatUpdatedTime(timestamp().value),
          })}
        >
          <RelativeTime timestamp={timestamp().value} now={input.now} />
        </time>
      )}
    </Show>
  );
}
export function CardPriority(input: { card: FactoryCard }) {
  return (
    <>
      {input.card.priority === "normal" ? null : (
        <span class="factory-card__priority">
          <span aria-hidden="true">
            <PriorityIcon priority={input.card.priority} />
          </span>
          {formatPriorityLabel(input.card.priority)}
        </span>
      )}
    </>
  );
}
type LabelResizeOwner = {
  observer: ResizeObserver;
  labels: Map<Element, (entry: ResizeObserverEntry) => void>;
};
const labelResizeOwners = new WeakMap<Document, LabelResizeOwner>();

function observeLabelWidth(
  element: HTMLElement,
  resized: (entry: ResizeObserverEntry) => void,
): () => void {
  if (typeof ResizeObserver !== "function") {
    return () => {};
  }
  const doc = element.ownerDocument;
  let owner = labelResizeOwners.get(doc);
  if (!owner) {
    const labels = new Map<Element, (entry: ResizeObserverEntry) => void>();
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        try {
          labels.get(entry.target)?.(entry);
        } catch (error) {
          reportError(error);
        }
      }
    });
    owner = { observer, labels };
    labelResizeOwners.set(doc, owner);
  }
  owner.labels.set(element, resized);
  owner.observer.observe(element);
  let active = true;
  return () => {
    if (!active) {
      return;
    }
    active = false;
    owner.labels.delete(element);
    owner.observer.unobserve(element);
    if (!owner.labels.size) {
      owner.observer.disconnect();
      labelResizeOwners.delete(doc);
    }
  };
}

const pendingLabelMeasurements = new Map<HTMLElement, () => (() => () => void) | undefined>();
let labelMeasurementFrame: number | undefined;
function flushLabelMeasurements() {
  labelMeasurementFrame = undefined;
  // Prepare all chips, then read every card before hiding chips on any card.
  const measurements = [...pendingLabelMeasurements.values()].flatMap((prepare) => {
    const measure = prepare();
    return measure ? [measure] : [];
  });
  const updates = measurements.map((measure) => measure());
  pendingLabelMeasurements.clear();
  for (const update of updates) {
    update();
  }
}
function labelOverflowRef(
  labels: () => readonly string[],
  chipsForLabels: () => HTMLElement[],
  overflowElement: () => HTMLElement | undefined,
) {
  let dispose = () => {};
  let refresh: (() => void) | undefined;
  onCleanup(() => dispose());
  createEffect(
    // Overflow copy also follows live locale and deferred catalog changes.
    () => [labels(), t("factory.cardMoreLabels")],
    () => refresh?.(),
  );
  return (element: Element | undefined) => {
    dispose();
    if (!(element instanceof HTMLElement)) {
      return;
    }
    let measuredWidth = -1;
    const update = () => {
      pendingLabelMeasurements.set(element, () => {
        const chips = chipsForLabels();
        const overflow = overflowElement();
        if (!overflow) {
          return undefined;
        }
        for (const chip of chips) {
          chip.hidden = false;
        }
        overflow.hidden = false;
        overflow.textContent = `+${labels().length}`;
        return () => {
          const available = element.clientWidth;
          measuredWidth = available;
          const gap = Number.parseFloat(getComputedStyle(element).columnGap) || 0;
          const widths = chips.map((chip) => chip.getBoundingClientRect().width);
          const total =
            widths.reduce((sum, width) => sum + width, 0) + gap * Math.max(0, chips.length - 1);
          let visible = chips.length;
          if (total > available) {
            let used = overflow.getBoundingClientRect().width;
            visible = 0;
            for (const width of widths) {
              if (used + gap + width > available) {
                break;
              }
              used += gap + width;
              visible++;
            }
          }
          return () => {
            chips.forEach((chip, index) => {
              chip.hidden = index >= visible;
            });
            overflow.hidden = visible === chips.length;
            overflow.textContent = `+${chips.length - visible}`;
            overflow.title = labels().slice(visible).join(", ");
            overflow.setAttribute(
              "aria-label",
              t("factory.cardMoreLabels", {
                count: String(chips.length - visible),
                labels: labels().slice(visible).join(", "),
              }),
            );
          };
        };
      });
      labelMeasurementFrame ??= requestAnimationFrame(flushLabelMeasurements);
    };
    refresh = update;
    const stopResize = observeLabelWidth(element, (entry) => {
      if (entry.contentRect.width !== measuredWidth) {
        update();
      }
    });
    update();
    dispose = () => {
      pendingLabelMeasurements.delete(element);
      if (pendingLabelMeasurements.size === 0 && labelMeasurementFrame !== undefined) {
        cancelAnimationFrame(labelMeasurementFrame);
        labelMeasurementFrame = undefined;
      }
      refresh = undefined;
      stopResize();
    };
  };
}
export function CardWorktreeChip(input: {
  card: FactoryCard;
  session?: GatewaySessionRow | null;
}) {
  const managed = createMemo(() => input.session?.worktree);
  const legacyPath = createMemo(() => input.card.metadata?.tickets?.worktree);
  const path = createMemo(() => managed()?.repoRoot || legacyPath());
  const branch = createMemo(
    () => managed()?.branch || (legacyPath() ? input.card.metadata?.tickets?.worktreeBranch : undefined),
  );
  const isLegacy = createMemo(() => !managed()?.repoRoot && Boolean(legacyPath()));
  const ignoredLegacy = createMemo(
    () => isLegacy() && input.card.metadata?.tickets?.worktreeMode === "managed",
  );
  return (
    <Show when={path()}>
      {(value) => (
        <span
          class={[
            "factory-chip",
            "factory-worktree-chip",
            isLegacy() ? "factory-worktree-chip--legacy" : "factory-worktree-chip--managed",
          ]}
          title={value()}
          aria-label={t(
            ignoredLegacy()
              ? "factory.ignoredLegacyWorktreeBadge"
              : isLegacy()
                ? "factory.legacyWorktreeBadge"
                : "factory.managedWorktreeBadge",
            { path: value() },
          )}
        >
          <span class="factory-worktree-chip__icon" aria-hidden="true">
            {icons.gitMerge}
          </span>
          <Show when={isLegacy()}>
            <span class="factory-worktree-chip__kind">
              {t(ignoredLegacy() ? "factory.ignored" : "factory.legacy")}
            </span>
          </Show>
          <span class="factory-truncate">
            {branch() || t("factory.worktreeBadgeShort")}
          </span>
        </span>
      )}
    </Show>
  );
}

export function CardRepositoryChip(input: { card: FactoryCard }) {
  const path = createMemo(() => input.card.metadata?.tickets?.repository?.trim() ?? "");
  const noCheckout = createMemo(() => {
    const classification = classifyFactoryCardExecution(input.card);
    return classification?.ok === true && classification.mode === "no-checkout";
  });
  const missing = createMemo(() => {
    const type = input.card.metadata?.tickets?.type;
    return (
      !path() &&
      !noCheckout() &&
      input.card.status !== "closed" &&
      type !== undefined &&
      type !== "epic"
    );
  });
  const label = createMemo(() => {
    const value = path();
    return value ? (value.split("/").filter(Boolean).at(-1) ?? value) : "";
  });
  return (
    <Show when={path() || missing()}>
      <span
        class={["factory-chip", "factory-repository-chip", missing() ? "factory-repository-chip--missing" : ""]}
        title={path() || t("factory.repositoryMissing")}
        aria-label={path() ? t("factory.repositoryBadge", { path: path() }) : t("factory.repositoryMissing")}
      >
        <span class="factory-repository-chip__icon" aria-hidden="true">{icons.gitMerge}</span>
        <span class="factory-truncate">{path() ? label() : t("factory.repositoryMissingShort")}</span>
      </span>
    </Show>
  );
}

export function CardNoCheckoutChip(input: { card: FactoryCard }) {
  const workdir = createMemo(() => input.card.metadata?.tickets?.workdir?.trim() ?? "");
  const noCheckout = createMemo(() => {
    const classification = classifyFactoryCardExecution(input.card);
    return classification?.ok === true && classification.mode === "no-checkout";
  });
  const tooltip = createMemo(() => workdir()
    ? t("factory.noCheckoutWorkdirTooltip", { path: workdir() })
    : t("factory.noCheckoutAgentDefaultTooltip"));
  return (
    <Show when={noCheckout()}>
      <span
        class="factory-chip factory-no-checkout-chip"
        title={tooltip()}
        aria-label={tooltip()}
      >
        <span class="factory-truncate">{t("factory.noCheckoutBadge")}</span>
      </span>
    </Show>
  );
}

export function CardMeta(input: {
  card: FactoryCard;
  archived: boolean;
  session?: GatewaySessionRow | null;
}) {
  const labels = createMemo(() => input.card.labels, {
    equals: (previous, next) =>
      previous.length === next.length && previous.every((label, index) => label === next[index]),
  });
  const chips = createElementRefs<HTMLElement>();
  const integrationMode = createMemo(() =>
    input.card.metadata?.tickets?.integrationChoice ??
    input.card.metadata?.delivery?.integrationMode,
  );
  const hasWorktree = createMemo(
    () => Boolean(
      input.session?.worktree?.repoRoot ||
      input.card.metadata?.tickets?.worktree ||
      input.card.metadata?.tickets?.repository ||
      (input.card.status !== "closed" && input.card.metadata?.tickets?.type !== "epic"),
    ),
  );
  const noCheckout = createMemo(() => {
    const classification = classifyFactoryCardExecution(input.card);
    return classification?.ok === true && classification.mode === "no-checkout";
  });
  let overflow: HTMLElement | undefined;
  const orderedChips = () =>
    labels().flatMap((label) => {
      const chip = chips.get(label);
      return chip ? [chip] : [];
    });
  return (
    <>
      {!labels().length && !input.archived && !hasWorktree() && !integrationMode() && !noCheckout() ? null : (
        <div class="factory-card__meta">
          <CardNoCheckoutChip card={input.card} />
          <CardRepositoryChip card={input.card} />
          <CardWorktreeChip card={input.card} session={input.session} />
          <Show when={integrationMode()}>
            {(mode) => (
              <span class="factory-chip" title="Effective ticket integration mode">
                {mode() === "direct_merge" ? "merge" : mode()}
              </span>
            )}
          </Show>
          {labels().length ? (
            <div
              class="factory-card__labels"
              ref={labelOverflowRef(labels, orderedChips, () => overflow)}
            >
              <For each={labels()} keyed={(label) => label}>
                {(label) => (
                  <span
                    class="factory-chip factory-truncate factory-card__label"
                    title={label()}
                    ref={chips.ref(() => label())}
                  >
                    {label()}
                  </span>
                )}
              </For>
              <span
                class="factory-chip factory-card__label-overflow"
                hidden
                ref={(element) => {
                  overflow = element;
                }}
              />
            </div>
          ) : null}
          {input.archived ? (
            <span class="factory-card__archived">{t("factory.archived")}</span>
          ) : null}
        </div>
      )}
    </>
  );
}
export function CardCounts(input: {
  card: FactoryCard;
  recovery?: SchedulerRecoverySummary;
  scheduling?: import("../../lib/workboard/card-alerts.ts").CardSchedulingBlock;
}) {
  const metadata = createMemo(() => input.card.metadata);
  const attempts = createMemo(() => metadata()?.attempts?.length ?? 0);
  const ticket = createMemo(() => input.card.metadata?.tickets);
  const counts = createMemo(() =>
    ticket()
      ? [
          {
            count: ticket()!.dependencyCount,
            label: "factory.badgeDependencies",
            icon: "fileText" as const,
          },
          {
            count: ticket()!.dependentCount,
            label: "factory.badgeDependents",
            icon: "info" as const,
          },
          {
            count: ticket()!.commentCount,
            label: "factory.badgeComments",
            icon: "messageSquare" as const,
          },
        ].filter((entry) => entry.count > 0)
      : [
      {
        count: metadata()?.comments?.length ?? 0,
        label: "factory.badgeComments",
        icon: "messageSquare" as const,
      },
      {
        count: metadata()?.proof?.length ?? 0,
        label: "factory.badgeProof",
        icon: "fileText" as const,
      },
      {
        count: (metadata()?.artifacts?.length ?? 0) + (metadata()?.attachments?.length ?? 0),
        label: "factory.cardFiles",
        icon: "paperclip" as const,
      },
      {
        count: metadata()?.diagnostics?.length ?? 0,
        label: "factory.cardWarnings",
        icon: "info" as const,
      },
      {
        count: attempts(),
        label: "factory.badgeAttempts",
        icon: "refresh" as const,
      },
      {
        count: metadata()?.failureCount ?? 0,
        label: "factory.badgeFailures",
        icon: "alertTriangle" as const,
      },
    ].filter((entry) => entry.count > 0),
  );
  return (
    <Show when={counts().length > 0 || input.recovery || input.scheduling}>
      <div class="factory-card__counts">
        <Show when={input.scheduling}>
          {(scheduling) => {
            const label = () => `Scheduler ineligible: ${scheduling().title}. ${scheduling().detail}`;
            return (
              <span
                class="factory-card__scheduler-block"
                title={label()}
                aria-label={label()}
              >
                <i aria-hidden="true">{icons.lock}</i>
                <Show when={scheduling().count !== undefined}>
                  {scheduling().count}
                </Show>
              </span>
            );
          }}
        </Show>
        <For each={counts()} keyed={(entry) => entry.label}>
          {(entry) => (
            <span
              title={t(entry().label, {
                count: String(entry().count),
              })}
              aria-label={t(entry().label, {
                count: String(entry().count),
              })}
            >
              <i aria-hidden="true">{icons[entry().icon]}</i>
              {entry().count}
            </span>
          )}
        </For>
        <Show when={input.recovery}>
          {(recovery) => {
            const exhausted = () => recovery().state === "exhausted";
            const label = () => t(
              exhausted() ? "factory.schedulerRecoveryExhausted" : "factory.schedulerRecoveryWaiting",
              {
                attempts: String(recovery().attempts),
                limit: String(recovery().limit),
                phase: recovery().phase.replaceAll("_", " "),
                reason: recovery().reason,
              },
            );
            return (
              <span
                class={exhausted()
                  ? "factory-card__recovery-exhausted"
                  : "factory-card__recovery-waiting"}
                title={label()}
                aria-label={label()}
              >
                <i aria-hidden="true">{exhausted() ? icons.stop : icons.calendarClock}</i>
                {recovery().attempts}/{recovery().limit}
              </span>
            );
          }}
        </Show>
      </div>
    </Show>
  );
}
function AgentChip(input: { factory: FactoryProps; card: FactoryCard }) {
  // factory: an unassigned ticket has no agent; the card shows nothing rather than
  // a default agent the store never named.
  const assignee = () => input.card.agentId?.trim();
  const label = createMemo(() => cardAgentLabel(input.card, input.factory.agentsList));
  return (
    <Show when={assignee() && findCardAgent(input.card, input.factory.agentsList)}>
      <span
        class="factory-agent-chip factory-agent-avatar"
        title={label()}
        role="img"
        aria-label={label()}
      >
        <AgentAvatar
          {...{
            agentId: assignee()!,
            label: label(),
          }}
        />
      </span>
    </Show>
  );
}
export function CardSession(input: {
  factory: FactoryProps;
  card: FactoryCard;
  lifecycle: FactoryLifecycle;
  status: SessionStatusPresentation;
}) {
  const hasSession = createMemo(() => input.lifecycle.state !== "unlinked");
  const sessionName = createMemo(() =>
    hasSession()
      ? (input.lifecycle.session?.displayName ??
        input.lifecycle.session?.label ??
        t("factory.fieldSession"))
      : cardAgentLabel(input.card, input.factory.agentsList),
  );
  const visible = createMemo(() => hasSession() || Boolean(input.card.agentId?.trim()));
  return (
    <Show when={visible()}>
      <div class={["factory-card__session", `factory-card__session--${input.status.tone}`]}>
        <AgentChip factory={input.factory} card={input.card} />
        <span class="factory-card__session-name factory-truncate" title={sessionName()}>
          {sessionName()}
          <Show when={input.card.agentId && input.factory.agentsList && !findCardAgent(input.card, input.factory.agentsList)}>
            <span title={input.card.agentId}> — not a Gateway agent</span>
          </Show>
        </span>
        <span class="factory-card__session-state">
          {hasSession() && !input.status.visible ? (
            <span
              class="factory-card__session-marker"
              role="img"
              aria-label={input.status.label}
              title={input.status.detail}
            >
              <LifecycleIcon lifecycle={input.lifecycle} />
            </span>
          ) : null}
          <SessionStatus
            presentation={input.status}
            context={{
              id: `factory-card-status-${input.card.id}`,
              sessionName: sessionName(),
            }}
          />
        </span>
      </div>
    </Show>
  );
}
