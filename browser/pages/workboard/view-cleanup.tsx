/** @jsxImportSource @solidjs/web */
import { createSignal, For, Show } from "solid-js";
import { icons } from "../../components/icons.tsx";
import { Dialog } from "../../components/host-components.tsx";
import { t } from "../../i18n/index.ts";
import { factoryHost } from "../../host.ts";
import { formatUiError, formatUiExternalText } from "../../lib/format-error.ts";
import { deleteFactoryCard } from "../../lib/workboard/mutations.ts";
import { getFactoryState } from "../../lib/workboard/runtime.ts";
import {
  readLinkedSessionScan,
  type UnknownSessionRow,
  type UnknownSessionRowReason,
} from "../../lib/factory/session-link.ts";
import {
  factoryMutationContext,
  SessionRunSpinner,
  type FactoryProps,
} from "./view-helpers.tsx";
import { factoryPopoverRef, closeFactoryPopoverOnAction } from "./view-popover.ts";
import {
  cleanupScopeLabel,
  danglingDependencyEdges,
  planCleanup,
  runCleanup,
  type CleanupOutcome,
  type CleanupSkip,
  type CleanupTarget,
} from "./cleanup-scope.ts";
import {
  deleteLinkedSession,
  planCleanupSessions,
  runCleanupWithSessions,
  type CleanupSessionPlan,
  type CleanupSessionSkipReason,
  type CleanupWithSessionsOutcome,
} from "./cleanup-sessions.ts";
import {
  ticketResolutionFromError,
  ticketResolutionFromPayload,
  cleanupCapabilityError,
  planSessionCleanup,
  runSessionCleanup,
  type SessionCleanupItem,
  type SessionCleanupOutcome,
  type SessionCleanupPlan,
  type SessionCleanupReason,
} from "./session-cleanup.ts";
import { factoryBoardName } from "../../lib/workboard/board-presentation.ts";

const CLEANUP_MENU_ID = "factory-cleanup-menu";

type SessionsPhase = "closed" | "scanning" | "confirm" | "running" | "outcome" | "error";

/** The link scan behind the Delete completed checkbox. */
type LinkScanPhase = "idle" | "scanning" | "ready" | "error";

const cleanupControlStates = new WeakMap<object, ReturnType<typeof createCleanupControlState>>();

function createCleanupControlState() {
  return {
    confirming: createSignal(false),
    running: createSignal(false),
    outcome: createSignal<CleanupOutcome | null>(null),
    sessionsPhase: createSignal<SessionsPhase>("closed"),
    sessionsPlan: createSignal<SessionCleanupPlan | null>(null),
    sessionsOutcome: createSignal<SessionCleanupOutcome | null>(null),
    sessionsError: createSignal<string | null>(null),
    targets: createSignal<readonly CleanupTarget[]>([]),
    skippedOpenAncestor: createSignal<readonly CleanupSkip[]>([]),
    includeOpenEpicChildren: createSignal(false),
    danglingEdges: createSignal<readonly { issueId: string; dependsOnId: string }[]>([]),
    linkPhase: createSignal<LinkScanPhase>("idle"),
    linkedPlan: createSignal<CleanupSessionPlan | null>(null),
    linkError: createSignal<string | null>(null),
    deleteSessions: createSignal(false),
    sessionReport: createSignal<CleanupWithSessionsOutcome | null>(null),
    sessionsToken: 0,
    linkToken: 0,
  };
}

function cleanupControlState(host: object) {
  const existing = cleanupControlStates.get(host);
  if (existing) return existing;
  const created = createCleanupControlState();
  cleanupControlStates.set(host, created);
  return created;
}

const sessionReasonKey = (reason: SessionCleanupReason): string => {
  switch (reason.code) {
    case "ticket-gone":
      return t("factory.sessionsCleanupReasonTicketGone");
    case "ticket-exists":
      return reason.status
        ? t("factory.sessionsCleanupReasonTicketExists", { status: reason.status })
        : t("factory.sessionsCleanupReasonTicketExistsUnknown");
    case "ticket-unknown":
      return t("factory.sessionsCleanupReasonTicketUnknown", {
        detail: formatUiExternalText(reason.detail, "read failed"),
      });
    case "active-run":
      return t("factory.sessionsCleanupReasonActiveRun");
    case "run-unknown":
      return t("factory.sessionsCleanupReasonRunUnknown");
    case "session-id-unknown":
      return t("factory.sessionsCleanupReasonSessionIdUnknown");
    case "already-archived":
      return t("factory.sessionsCleanupReasonAlreadyArchived");
  }
};

const unknownRowReason = (reason: UnknownSessionRowReason): string => {
  switch (reason) {
    case "compact":
      return t("factory.sessionsCleanupUnknownCompact");
    case "invalid-link":
      return t("factory.sessionsCleanupUnknownLink");
    case "missing-key":
      return t("factory.sessionsCleanupUnknownKey");
    case "unreadable":
      return t("factory.sessionsCleanupUnknownRow");
  }
};

/** One sentence for a run that stopped before every target was attempted. */
const cleanupStoppedText = (outcome: CleanupOutcome): string =>
  t("factory.cleanupStopped", {
    deleted: String(outcome.deleted),
    remaining: String(outcome.halted?.remaining.length ?? 0),
    reason: outcome.halted?.reason ?? "",
  });

/** Why one linked session was left alone while its ticket was deleted. */
const sessionSkipKey = (reason: CleanupSessionSkipReason): string => {
  switch (reason) {
    case "active-run":
      return t("factory.sessionsCleanupReasonActiveRun");
    case "run-unknown":
      return t("factory.sessionsCleanupReasonRunUnknown");
    case "session-id-unknown":
      return t("factory.sessionsCleanupReasonSessionIdUnknown");
    case "ticket-delete-failed":
      return t("factory.deleteCompletedSessionsReasonTicketFailed");
  }
};

/**
 * ticket: the cleanup entry point (ob-3i5.25, ob-3i5.72). One menu with Delete
 * completed and the manual, ticket-linked session cleanup. The menu exists as a
 * surface so later cleanup actions do not need another icon in the toolbar.
 */
export function CleanupControl(props: {
  factory: FactoryProps;
  disabled?: boolean;
}) {
  // The candidates must follow the board as it reloads, not the first render.
  const state = () => {
    void props.factory.revision;
    return getFactoryState(props.factory.host);
  };
  // The page can publish a fresh presentation while a mutation notifies the
  // board. Preserve this control's in-flight flow on the shared runtime state.
  const control = cleanupControlState(state());
  const [confirming, setConfirming] = control.confirming;
  const [running, setRunning] = control.running;
  const [outcome, setOutcome] = control.outcome;
  const [sessionsPhase, setSessionsPhase] = control.sessionsPhase;
  const [sessionsPlan, setSessionsPlan] = control.sessionsPlan;
  const [sessionsOutcome, setSessionsOutcome] = control.sessionsOutcome;
  const [sessionsError, setSessionsError] = control.sessionsError;
  // Delete completed can also delete the sessions linked to its tickets
  // (ob-3i5.97). The scan and its plan belong to the open confirmation.
  const [targets, setTargets] = control.targets;
  const [skippedOpenAncestor, setSkippedOpenAncestor] = control.skippedOpenAncestor;
  const [includeOpenEpicChildren, setIncludeOpenEpicChildren] = control.includeOpenEpicChildren;
  const [danglingEdges, setDanglingEdges] = control.danglingEdges;
  const [linkPhase, setLinkPhase] = control.linkPhase;
  const [linkedPlan, setLinkedPlan] = control.linkedPlan;
  const [linkError, setLinkError] = control.linkError;
  const [deleteSessions, setDeleteSessions] = control.deleteSessions;
  const [sessionReport, setSessionReport] = control.sessionReport;
  let trigger: HTMLButtonElement | undefined;
  let panel: HTMLElement | undefined;

  const cleanupBusy = () =>
    running() || targets().some((target) => state().busyCardIds.has(target.id));
  // A closed or reopened dialog must ignore the scan that was running for it.

  const boardFilter = () => state().boardFilter;
  const cards = () =>
    state().cards.map((card) => ({
      id: card.id,
      status: card.status,
      updatedAt: card.updatedAt,
      ...(card.metadata?.tickets?.type ? { type: card.metadata.tickets.type } : {}),
      ...(card.metadata?.tickets?.boardId ? { boardId: card.metadata.tickets.boardId } : {}),
      ...(card.metadata?.tickets?.parentId
        ? { parentId: card.metadata.tickets.parentId }
        : {}),
      ...(card.metadata?.archivedAt ? { archived: true } : {}),
    }));
  const scopeText = () =>
    cleanupScopeLabel(boardFilter(), (id) => {
      const board = state().boards.find((entry) => entry.id === id);
      return board ? factoryBoardName(board) : id;
    });
  /** What Delete completed would do with the current opt-ins. */
  const plan = (includeOpen = includeOpenEpicChildren()) =>
    planCleanup(cards(), boardFilter(), { includeOpenEpicChildren: includeOpen });
  /** How many closed tickets an open epic still owns, under the default rule. */
  const openEpicChildCount = () =>
    planCleanup(cards(), boardFilter()).skippedOpenAncestor.length;
  /** The refreshed rows with their edges, for the after-run integrity check. */
  const edgeCards = () =>
    state().cards.map((card) => ({
      id: card.id,
      dependencies: card.metadata?.tickets?.dependencies ?? [],
    }));

  /** The Gateway request for core session methods; the transport is for factory reads. */
  const gatewayRequest = (method: string, params?: unknown) =>
    props.factory.requestGateway
      ? props.factory.requestGateway(method, params)
      : factoryHost().request(method, params as Record<string, unknown> | undefined);

  const closeMenu = () => {
    panel?.hidePopover?.();
    trigger?.setAttribute("aria-expanded", "false");
  };

  const canAdmin = () => factoryHost().connection.canAdmin;
  const linkedCount = () => linkedPlan()?.linked.length ?? 0;
  /** The checkbox is offered only when it can actually delete something. */
  const sessionOptionEnabled = () =>
    linkPhase() === "ready" && linkedCount() > 0 && canAdmin();
  const sessionOptionHelp = () => {
    if (linkPhase() === "idle" || linkPhase() === "scanning") {
      return t("factory.deleteCompletedSessionsScanning");
    }
    if (linkPhase() === "error") {
      return linkError() ?? t("factory.deleteCompletedSessionsScanFailed");
    }
    if (linkedCount() === 0) {
      return t("factory.deleteCompletedSessionsNone");
    }
    if (!canAdmin()) {
      return t("factory.deleteCompletedSessionsNeedsAdmin");
    }
    return t("factory.deleteCompletedSessionsCount", {
      linked: String(linkedCount()),
      total: String(targets().length),
    });
  };

  /**
   * Resolves linked sessions while the board and link data are available.
   * A failed scan only disables the optional cascade; the ticket deletion
   * still works, exactly as before.
   */
  const scanLinkedSessions = async (pending: readonly CleanupTarget[]) => {
    const token = ++control.linkToken;
    setLinkedPlan(null);
    setLinkError(null);
    setLinkPhase("scanning");
    try {
      if (!props.factory.connected || !props.factory.client) {
        throw new Error(t("factory.deleteCompletedSessionsDisconnected"));
      }
      const workspaceId = state().workspaceId;
      if (!workspaceId) {
        throw new Error(t("factory.deleteCompletedSessionsNoWorkspace"));
      }
      const scan = await readLinkedSessionScan({ request: gatewayRequest });
      if (token !== control.linkToken) return;
      setLinkedPlan(
        planCleanupSessions({
          workspaceId,
          candidateIds: pending.map((target) => target.id),
          sessions: scan.linked,
          unknownRows: scan.unknownRows,
        }),
      );
      setLinkPhase("ready");
    } catch (error) {
      if (token !== control.linkToken) return;
      setLinkError(
        formatUiError(error, t("factory.deleteCompletedSessionsScanFailed")),
      );
      setLinkPhase("error");
    }
  };

  const openConfirmation = () => {
    if (cleanupBusy()) return;
    closeMenu();
    // The candidates and their fences are fixed when the dialog opens, so a
    // later reload cannot widen the set the reader confirmed.
    const next = plan();
    const pending = next.targets;
    control.linkToken += 1;
    setTargets(pending);
    setSkippedOpenAncestor(next.skippedOpenAncestor);
    setIncludeOpenEpicChildren(false);
    setDanglingEdges([]);
    setDeleteSessions(false);
    setOutcome(null);
    setSessionReport(null);
    setConfirming(true);
    props.factory.onRequestUpdate?.();
    void scanLinkedSessions(pending);
  };
  const cancel = () => {
    if (cleanupBusy()) return;
    control.linkToken += 1;
    setConfirming(false);
    setDeleteSessions(false);
    props.factory.onRequestUpdate?.();
    trigger?.focus();
  };
  const closeReport = () => {
    setSessionReport(null);
    setOutcome(null);
    props.factory.onRequestUpdate?.();
    trigger?.focus();
  };
  const confirm = async () => {
    const pending = targets();
    if (
      !pending.length ||
      running() ||
      pending.some((target) => state().busyCardIds.has(target.id))
    ) {
      return;
    }
    const plan = linkedPlan();
    const withSessions =
      deleteSessions() && linkPhase() === "ready" && plan !== null;
    // The run is bound to the store and workspace the confirmation was opened
    // for, so a later delete can never resolve against a different store.
    const scope = {
      workspaceId: state().workspaceId,
      client: props.factory.client,
    };
    /**
     * Asked before every deletion. The run lives in the page, not in the
     * dialog, so it must notice that the board moved underneath it.
     */
    const haltReason = (): string | null => {
      let connected = false;
      try {
        connected = factoryHost().connection.connected;
      } catch {
        return t("factory.cleanupStoppedConnection");
      }
      if (!connected) return t("factory.cleanupStoppedConnection");
      const live = state();
      if (live.workspaceId !== scope.workspaceId) {
        return t("factory.cleanupStoppedStore");
      }
      if (live.mutationReadiness !== "ready") {
        return t("factory.cleanupStoppedConnection");
      }
      if (scope.client && props.factory.client !== scope.client) {
        return t("factory.cleanupStoppedConnection");
      }
      return null;
    };
    setRunning(true);
    // Close the confirmation before the first deletion: the run belongs to the
    // page. A full reload, a tab close or a plugin reload interrupts it; each
    // delete is atomic and whatever is left can be cleaned again.
    setConfirming(false);
    control.linkToken += 1;
    setOutcome(null);
    setSessionReport(null);
    props.factory.onRequestUpdate?.();
    const includeOpen = includeOpenEpicChildren();
    const remove = (target: CleanupTarget) =>
      deleteFactoryCard({
        ...factoryMutationContext(props.factory),
        cardId: target.id,
        expectedUpdatedAt: target.expectedUpdatedAt,
        allowOpenEpicChildren: includeOpen,
      });
    // With the checkbox off, no sessions.delete is sent at all: the unchecked
    // path stays the ticket-only cleanup it has always been.
    let result: CleanupOutcome = { deleted: 0, failed: [] };
    let combined: CleanupWithSessionsOutcome | null = null;
    try {
      if (withSessions && plan) {
        combined = await runCleanupWithSessions(
          pending,
          plan,
          remove,
          (candidate) => deleteLinkedSession(gatewayRequest, candidate),
          { halt: haltReason },
        );
        result = combined;
      } else {
        result = await runCleanup(pending, remove, { halt: haltReason });
      }
    } finally {
      // Every exit path re-enables the trigger; a thrown run must not leave the
      // Cleanup control disabled.
      setRunning(false);
    }
    // Verify the run did not leave edges pointing at a ticket it just deleted.
    const failedIds = new Set(result.failed.map((entry) => entry.id));
    const unrun = new Set(result.halted?.remaining ?? []);
    setDanglingEdges(
      danglingDependencyEdges(
        edgeCards(),
        pending
          .map((target) => target.id)
          .filter((id) => !failedIds.has(id) && !unrun.has(id)),
      ),
    );
    setOutcome(result);
    setSessionReport(combined);
    setDeleteSessions(false);
    if (combined && combined.sessions.deleted.length > 0) {
      void factoryHost().sessions.refresh().catch(() => undefined);
    }
    // Without a result dialog, focus returns to the control that started it.
    if (!combined) trigger?.focus();
    props.factory.onRequestUpdate?.();
  };

  const closeSessions = () => {
    control.sessionsToken += 1;
    setSessionsPhase("closed");
    setSessionsPlan(null);
    setSessionsOutcome(null);
    setSessionsError(null);
    props.factory.onRequestUpdate?.();
    trigger?.focus();
  };

  const openSessionsCleanup = () => {
    if (cleanupBusy()) return;
    closeMenu();
    setConfirming(false);
    control.sessionsToken += 1;
    const token = control.sessionsToken;
    setSessionsPlan(null);
    setSessionsOutcome(null);
    setSessionsError(null);
    setSessionsPhase("scanning");
    props.factory.onRequestUpdate?.();
    void (async () => {
      try {
        if (!props.factory.connected || !props.factory.client) {
          throw new Error(t("factory.sessionsCleanupDisconnected"));
        }
        const workspaceId = state().workspaceId;
        if (!workspaceId) {
          throw new Error(t("factory.sessionsCleanupNoWorkspace"));
        }
        const scan = await readLinkedSessionScan({ request: gatewayRequest });
        if (token !== control.sessionsToken) return;
        const plan = await planSessionCleanup({
          workspaceId,
          sessions: scan.linked,
          unknownRows: scan.unknownRows,
          resolveTicket: async (id, ticketId) => {
            try {
              const payload = await gatewayRequest("factory.viewer.issues.read", {
                workspaceId: id,
                issueId: ticketId,
              });
              return ticketResolutionFromPayload(payload);
            } catch (error) {
              // Only NOT_FOUND means gone; any other failure stays unknown.
              return ticketResolutionFromError(error);
            }
          },
        });
        if (token !== control.sessionsToken) return;
        setSessionsPlan(plan);
        setSessionsPhase("confirm");
      } catch (error) {
        if (token !== control.sessionsToken) return;
        setSessionsError(
          formatUiError(error, t("factory.sessionsCleanupScanFailed")),
        );
        setSessionsPhase("error");
      }
    })();
  };

  const runSessions = async () => {
    const plan = sessionsPlan();
    if (!plan || sessionsPhase() === "running") return;
    const blocked = cleanupCapabilityError(plan, factoryHost().connection);
    if (blocked) {
      setSessionsError(
        blocked === "delete"
          ? t("factory.sessionsCleanupNeedsAdmin")
          : t("factory.sessionsCleanupNeedsWrite"),
      );
      return;
    }
    setSessionsError(null);
    setSessionsPhase("running");
    const result = await runSessionCleanup(plan, {
      delete: (item: SessionCleanupItem) =>
        gatewayRequest("sessions.delete", {
          key: item.key,
          ...(item.sessionId ? { expectedSessionId: item.sessionId } : {}),
          ...(item.lifecycleRevision
            ? { expectedLifecycleRevision: item.lifecycleRevision }
            : {}),
          deleteTranscript: true,
        }),
      archive: async (item: SessionCleanupItem) => {
        const ticket = ticketResolutionFromPayload(await gatewayRequest("factory.viewer.issues.read", {
          workspaceId: plan.workspaceId,
          issueId: item.ticketId,
        }));
        if (ticket.state !== "exists" || (ticket.codeWork && ticket.status !== "closed")) {
          throw new Error("Ticket custody changed; scan linked sessions again.");
        }
        return gatewayRequest("sessions.patch", {
          key: item.key,
          ...(item.sessionId ? { expectedSessionId: item.sessionId } : {}),
          ...(item.lifecycleRevision
            ? { expectedLifecycleRevision: item.lifecycleRevision }
            : {}),
          archived: true,
        });
      },
    });
    setSessionsOutcome(result);
    setSessionsPhase("outcome");
    props.factory.onRequestUpdate?.();
    void factoryHost().sessions.refresh().catch(() => undefined);
  };

  const capabilityBlock = () => {
    const plan = sessionsPlan();
    if (!plan) return null;
    return cleanupCapabilityError(plan, factoryHost().connection);
  };

  const skippedItems = () =>
    (sessionsPlan()?.items ?? []).filter((item) => item.action === "skip");

  return (
    <>
      <button
        // Same family as the other toolbar actions (ob-3i5.36): Cleanup is a
        // bordered button, not a borderless icon control.
        class="btn factory-action factory-cleanup"
        type="button"
        ref={(element) => {
          trigger = element;
        }}
        aria-label={t("factory.cleanup")}
        title={t("factory.cleanupHelp")}
        aria-haspopup="menu"
        aria-expanded="false"
        aria-busy={running() ? "true" : undefined}
        popovertarget={CLEANUP_MENU_ID}
        disabled={props.disabled || cleanupBusy()}
      >
        {/* The background run keeps the label and swaps the archive icon for
            the shared spinner, so the control still names what is happening. */}
        <Show when={running()} fallback={icons.archive}>
          <SessionRunSpinner />
        </Show>
        <span class="factory-action-label">{t("factory.toolbarCleanup")}</span>
      </button>
      <div
        id={CLEANUP_MENU_ID}
        class="factory-create-menu factory-cleanup-menu"
        popover="auto"
        role="menu"
        aria-label={t("factory.cleanup")}
        ref={[
          factoryPopoverRef("end"),
          (element) => {
            panel = element;
          },
        ]}
        onClick={closeFactoryPopoverOnAction}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            closeMenu();
            trigger?.focus();
          }
        }}
      >
        <button type="button" role="menuitem" class="btn" autofocus onClick={openConfirmation}>
          {icons.trash}
          <span>{t("factory.deleteCompleted")}</span>
        </button>
        <button type="button" role="menuitem" class="btn" onClick={openSessionsCleanup}>
          {icons.hourglass}
          <span>{t("factory.cleanupSessions")}</span>
        </button>
      </div>
      <Show when={confirming()}>
        <Dialog
          {...{
            label: t("factory.deleteCompleted"),
            description: t("factory.deleteCompletedHelp"),
            style:
              "--openclaw-modal-width: 440px; --openclaw-modal-backdrop-filter: none; --openclaw-modal-backdrop-color: rgba(0, 0, 0, 0.24);",
            onCancel: () => {
              if (cleanupBusy()) return false;
              cancel();
              return true;
            },
          }}
        >
          <section class="factory-cleanup-confirm">
            <h2>{t("factory.deleteCompleted")}</h2>
            {/* The scope and the count are the point of the confirmation. */}
            <p>{t("factory.deleteCompletedScope", { scope: scopeText() })}</p>
            <p class="factory-cleanup-confirm__count">
              {targets().length
                ? t("factory.deleteCompletedCount", { count: String(targets().length) })
                : t("factory.deleteCompletedNone")}
            </p>
            {/* Off by default: a closed child of an open epic stays with its
                epic, so the record and its dependency edges stay intact. */}
            <label class="factory-cleanup-confirm__option factory-cleanup-confirm__option--open-epic">
              <input
                type="checkbox"
                checked={includeOpenEpicChildren()}
                disabled={cleanupBusy() || openEpicChildCount() === 0}
                onChange={(event) => {
                  const includeOpen = event.currentTarget.checked;
                  setIncludeOpenEpicChildren(includeOpen);
                  const next = plan(includeOpen);
                  setTargets(next.targets);
                  setSkippedOpenAncestor(next.skippedOpenAncestor);
                  control.linkToken += 1;
                  setDeleteSessions(false);
                  void scanLinkedSessions(next.targets);
                }}
              />
              <span>
                {t("factory.deleteCompletedOpenEpicChildren", {
                  count: String(openEpicChildCount()),
                })}
              </span>
            </label>
            <p class="factory-cleanup-confirm__hint">
              {t("factory.deleteCompletedOpenEpicChildrenHelp")}
            </p>
            <Show when={skippedOpenAncestor().length > 0}>
              <p class="factory-cleanup-confirm__hint">
                {t("factory.deleteCompletedOpenEpicSkipped", {
                  count: String(skippedOpenAncestor().length),
                })}
              </p>
              <details class="factory-cleanup-confirm__details">
                <summary>
                  {t("factory.deleteCompletedOpenEpicSkippedDetails", {
                    count: String(skippedOpenAncestor().length),
                  })}
                </summary>
                <ul class="factory-cleanup-confirm__rows">
                  <For each={skippedOpenAncestor()}>
                    {(skip) => (
                      <li>
                        <code>{skip.id}</code> — epic <code>{skip.ancestorId}</code> is{" "}
                        {skip.ancestorStatus ?? t("factory.sessionsCleanupReasonTicketUnknown")}
                      </li>
                    )}
                  </For>
                </ul>
              </details>
            </Show>
            {/* Unchecked by default: the ticket deletion stays what it was
                unless the reader opts into the session cascade (ob-3i5.97). */}
            <label class="factory-cleanup-confirm__option factory-cleanup-confirm__option--sessions">
              <input
                type="checkbox"
                checked={deleteSessions()}
                disabled={cleanupBusy() || !sessionOptionEnabled()}
                onChange={(event) =>
                  setDeleteSessions(event.currentTarget.checked)
                }
              />
              <span>{t("factory.deleteCompletedSessions")}</span>
            </label>
            <p class="factory-cleanup-confirm__hint">{sessionOptionHelp()}</p>
            <openclaw-modal-actions class="factory-cleanup-confirm__actions">
              <button
                class="btn"
                type="button"
                autofocus
                disabled={cleanupBusy()}
                onClick={cancel}
              >
                {t("common.cancel")}
              </button>
              <button
                class="btn danger"
                type="button"
                aria-busy={cleanupBusy() ? "true" : undefined}
                disabled={cleanupBusy() || targets().length === 0}
                onClick={() => void confirm()}
              >
                <Show
                  when={cleanupBusy()}
                  fallback={t("factory.deleteCompleted")}
                >
                  <SessionRunSpinner />
                  <span role="status">{t("factory.deleteCompletedRunning")}</span>
                </Show>
              </button>
            </openclaw-modal-actions>
          </section>
        </Dialog>
      </Show>
      <Show when={outcome()}>
        {(result) => (
          <Dialog
            {...{
              label: t("factory.deleteCompletedOutcome"),
              description: t("factory.deleteCompletedOutcomeHelp"),
              style:
                "--openclaw-modal-width: 520px; --openclaw-modal-backdrop-filter: none; --openclaw-modal-backdrop-color: rgba(0, 0, 0, 0.24);",
              onCancel: () => {
                closeReport();
                return true;
              },
            }}
          >
            <section class="factory-cleanup-confirm factory-cleanup-outcome">
              <h2>{t("factory.deleteCompletedOutcome")}</h2>
              {/* Tickets first, then their sessions: one outcome surface. */}
              <p class="factory-cleanup-confirm__count">
                {t("factory.deleteCompletedOutcomeTickets", {
                  deleted: String(result().deleted),
                  failed: String(result().failed.length),
                })}
              </p>
              <Show when={result().halted}>
                <p class="factory-cleanup-confirm__error">
                  {cleanupStoppedText(result())}
                </p>
              </Show>
              <Show when={skippedOpenAncestor().length > 0}>
                <p class="factory-cleanup-confirm__count">
                  {t("factory.deleteCompletedOpenEpicSkippedOutcome", {
                    count: String(skippedOpenAncestor().length),
                  })}
                </p>
              </Show>
              <Show when={danglingEdges().length > 0}>
                <p class="factory-cleanup-confirm__error">
                  {t("factory.deleteCompletedDanglingEdges", {
                    count: String(danglingEdges().length),
                  })}
                </p>
                <ul class="factory-cleanup-confirm__rows">
                  <For each={danglingEdges()}>
                    {(edge) => (
                      <li>
                        <code>{edge.issueId}</code> → <code>{edge.dependsOnId}</code>
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
              <Show when={result().failed.length > 0}>
                <ul class="factory-cleanup-confirm__rows">
                  <For each={result().failed}>
                    {(failure) => (
                      <li>
                        <code>{failure.id}</code> —{" "}
                        {formatUiExternalText(failure.reason, "delete failed")}
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
              {/* Session detail belongs to the cascade; ticket detail always shows. */}
              <Show when={sessionReport()}>
                {(sessions) => (
                  <>
              <p class="factory-cleanup-confirm__count">
                {t("factory.deleteCompletedSessionsOutcome", {
                  deleted: String(sessions().sessions.deleted.length),
                  skipped: String(sessions().sessions.skipped.length),
                  failed: String(sessions().sessions.failed.length),
                })}
              </p>
              <Show when={sessions().sessions.failed.length > 0}>
                <p class="factory-cleanup-confirm__error">
                  {t("factory.deleteCompletedSessionsFailed", {
                    count: String(sessions().sessions.failed.length),
                  })}
                </p>
                <ul class="factory-cleanup-confirm__rows">
                  <For each={sessions().sessions.failed}>
                    {(failure) => (
                      <li>
                        <code>{failure.ticketId}</code> <span>{failure.key}</span> —{" "}
                        {formatUiExternalText(failure.reason, "delete failed")}
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
              <Show when={sessions().sessions.skipped.length > 0}>
                <details class="factory-cleanup-confirm__details">
                  <summary>
                    {t("factory.deleteCompletedSessionsSkipped", {
                      count: String(sessions().sessions.skipped.length),
                    })}
                  </summary>
                  <ul class="factory-cleanup-confirm__rows">
                    <For each={sessions().sessions.skipped}>
                      {(skip) => (
                        <li>
                          <code>{skip.ticketId}</code> <span>{skip.key}</span> —{" "}
                          {sessionSkipKey(skip.reason)}
                        </li>
                      )}
                    </For>
                  </ul>
                </details>
              </Show>
              <Show when={sessions().sessions.deleted.length > 0}>
                <details class="factory-cleanup-confirm__details">
                  <summary>
                    {t("factory.deleteCompletedSessionsDeleted", {
                      count: String(sessions().sessions.deleted.length),
                    })}
                  </summary>
                  <ul class="factory-cleanup-confirm__rows">
                    <For each={sessions().sessions.deleted}>
                      {(deleted) => (
                        <li>
                          <code>{deleted.ticketId}</code> <span>{deleted.key}</span>
                        </li>
                      )}
                    </For>
                  </ul>
                </details>
              </Show>
              <Show when={sessions().sessions.unknownRows.length > 0}>
                <p>
                  {t("factory.sessionsCleanupUnknown", {
                    count: String(sessions().sessions.unknownRows.length),
                  })}
                </p>
                <ul class="factory-cleanup-confirm__rows">
                  <For each={sessions().sessions.unknownRows}>
                    {(row: UnknownSessionRow) => (
                      <li>
                        {row.key ? <span>{row.key}</span> : null} —{" "}
                        {unknownRowReason(row.reason)}
                      </li>
                    )}
                  </For>
                </ul>
              </Show>

                  </>
                )}
              </Show>
              <openclaw-modal-actions class="factory-cleanup-confirm__actions">
                <button class="btn" type="button" autofocus onClick={closeReport}>
                  {t("common.close")}
                </button>
              </openclaw-modal-actions>
            </section>
          </Dialog>
        )}
      </Show>
      <Show when={sessionsPhase() !== "closed"}>
        <Dialog
          {...{
            label: t("factory.cleanupSessions"),
            description: t("factory.sessionsCleanupHelp"),
            style:
              "--openclaw-modal-width: 520px; --openclaw-modal-backdrop-filter: none; --openclaw-modal-backdrop-color: rgba(0, 0, 0, 0.24);",
            onCancel: () => {
              if (sessionsPhase() === "running") return false;
              closeSessions();
              return true;
            },
          }}
        >
          <section class="factory-cleanup-confirm factory-sessions-cleanup">
            <h2>{t("factory.cleanupSessions")}</h2>
            <Show when={sessionsPhase() === "scanning"}>
              <p role="status">{t("factory.sessionsCleanupScanning")}</p>
            </Show>
            <Show when={sessionsPhase() === "error"}>
              <p class="factory-cleanup-confirm__error" role="alert">
                {sessionsError()}
              </p>
              <openclaw-modal-actions class="factory-cleanup-confirm__actions">
                <button class="btn" type="button" autofocus onClick={closeSessions}>
                  {t("common.close")}
                </button>
              </openclaw-modal-actions>
            </Show>
            <Show when={sessionsPhase() === "confirm" && sessionsPlan()}>
              {(plan) => (
                <>
                  <p>
                    {t("factory.sessionsCleanupScope", {
                      workspace: plan().workspaceId,
                    })}
                  </p>
                  <p class="factory-cleanup-confirm__count">
                    {t("factory.sessionsCleanupCounts", {
                      delete: String(plan().counts.delete),
                      archive: String(plan().counts.archive),
                      skip: String(plan().counts.skip),
                    })}
                  </p>
                  {/* Rules 2 and 3 collapse: every existing ticket archives. */}
                  <p>{t("factory.sessionsCleanupRules")}</p>
                  <Show when={plan().unknownRows.length > 0}>
                    <p>
                      {t("factory.sessionsCleanupUnknown", {
                        count: String(plan().unknownRows.length),
                      })}
                    </p>
                  </Show>
                  <Show when={capabilityBlock()}>
                    {(blocked) => (
                      <p class="factory-cleanup-confirm__error" role="alert">
                        {blocked() === "delete"
                          ? t("factory.sessionsCleanupNeedsAdmin")
                          : t("factory.sessionsCleanupNeedsWrite")}
                      </p>
                    )}
                  </Show>
                  <Show when={sessionsError()}>
                    <p class="factory-cleanup-confirm__error" role="alert">
                      {sessionsError()}
                    </p>
                  </Show>
                  <openclaw-modal-actions class="factory-cleanup-confirm__actions">
                    <button class="btn" type="button" autofocus onClick={closeSessions}>
                      {t("common.cancel")}
                    </button>
                    <button
                      class="btn"
                      type="button"
                      disabled={
                        plan().counts.delete + plan().counts.archive === 0 ||
                        capabilityBlock() !== null
                      }
                      onClick={() => void runSessions()}
                    >
                      {t("factory.sessionsCleanupRun")}
                    </button>
                  </openclaw-modal-actions>
                </>
              )}
            </Show>
            <Show when={sessionsPhase() === "running"}>
              <p role="status">{t("factory.sessionsCleanupRunning")}</p>
            </Show>
            <Show when={sessionsPhase() === "outcome" && sessionsOutcome()}>
              {(result) => (
                <>
                  <p class="factory-cleanup-confirm__count">
                    {t("factory.sessionsCleanupOutcome", {
                      deleted: String(result().deleted),
                      archived: String(result().archived),
                      skipped: String(result().skipped),
                    })}
                  </p>
                  <Show when={result().failed.length > 0}>
                    <p class="factory-cleanup-confirm__error">
                      {t("factory.sessionsCleanupFailed", {
                        count: String(result().failed.length),
                      })}
                    </p>
                    <ul class="factory-cleanup-confirm__rows">
                      <For each={result().failed}>
                        {(failure) => (
                          <li>
                            <code>{failure.ticketId}</code>{" "}
                            <span>{failure.key}</span> —{" "}
                            {formatUiExternalText(failure.reason, "cleanup failed")}
                          </li>
                        )}
                      </For>
                    </ul>
                  </Show>
                  <Show when={result().unknownRows.length > 0}>
                    <p>
                      {t("factory.sessionsCleanupUnknown", {
                        count: String(result().unknownRows.length),
                      })}
                    </p>
                    <ul class="factory-cleanup-confirm__rows">
                      <For each={result().unknownRows}>
                        {(row: UnknownSessionRow) => (
                          <li>
                            {row.key ? <span>{row.key}</span> : null} —{" "}
                            {unknownRowReason(row.reason)}
                          </li>
                        )}
                      </For>
                    </ul>
                  </Show>
                  <Show when={skippedItems().length > 0}>
                    <details class="factory-cleanup-confirm__details">
                      <summary>
                        {t("factory.sessionsCleanupSkipped", {
                          count: String(skippedItems().length),
                        })}
                      </summary>
                      <ul class="factory-cleanup-confirm__rows">
                        <For each={skippedItems()}>
                          {(item) => (
                            <li>
                              <code>{item.ticketId}</code> <span>{item.key}</span> —{" "}
                              {sessionReasonKey(item.reason)}
                            </li>
                          )}
                        </For>
                      </ul>
                    </details>
                  </Show>
                  <openclaw-modal-actions class="factory-cleanup-confirm__actions">
                    <button class="btn" type="button" autofocus onClick={closeSessions}>
                      {t("common.close")}
                    </button>
                  </openclaw-modal-actions>
                </>
              )}
            </Show>
          </section>
        </Dialog>
      </Show>
      <Show when={outcome()}>
        {(result) => (
          <p class="sr-only" aria-live="polite">
            {result().halted
              ? cleanupStoppedText(result())
              : result().failed.length
                ? t("factory.cleanupPartial", {
                    deleted: String(result().deleted),
                    failed: String(result().failed.length),
                  })
                : t("factory.cleanupDone", { deleted: String(result().deleted) })}
          </p>
        )}
      </Show>
    </>
  );
}
