/** @jsxImportSource @solidjs/web */
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { TicketDescription } from "../../../components/ticket-description.tsx";
import { icons } from "../../../components/icons.tsx";
import { t } from "../../../i18n/index.ts";
import {
  toChildView,
  type TicketChildView,
} from "../../../lib/factory/adapter.ts";
import type { TicketBody, TicketChildren } from "../../../lib/factory/body.ts";
import { resolveRelationStatuses } from "../../../lib/factory/relation-status.ts";
import { getFactoryState } from "../../../lib/workboard/runtime.ts";
import type { FactoryCard, FactoryStatus } from "../../../lib/workboard/types.ts";
import { formatStatusLabel, type FactoryProps } from "../view-helpers.tsx";
import { InlineText, type FactoryInlineText } from "../view-inline-properties.tsx";
import { factoryPopoverRef } from "../view-popover.ts";

/**
 * The decoded relation kind, described from the open ticket's perspective: the
 * target is its parent, or it blocks this ticket. A missing or unfamiliar kind is
 * reported as unknown, so it never reuses a specific icon by accident.
 */
function relationKindPresentation(type: string | undefined) {
  switch (type) {
    case "parent-child":
      return {
        label: t("factory.relationParent"),
        icon: icons.relationParent,
        kind: type,
      };
    case "blocks":
      return {
        label: t("factory.relationBlocks"),
        icon: icons.relationBlocks,
        kind: type,
      };
    case "conditional-blocks":
      return {
        label: t("factory.relationConditionalBlocks"),
        icon: icons.relationBlocks,
        kind: type,
      };
    case "related":
      return {
        label: t("factory.relationRelated"),
        icon: icons.relationUnknown,
        kind: type,
      };
    case "relates-to":
      return {
        label: t("factory.relationRelatesTo"),
        icon: icons.relationUnknown,
        kind: type,
      };
    default:
      return {
        label: t("factory.relationUnknown", {
          type: type ?? t("factory.relationUnknownKind"),
        }),
        icon: icons.relationUnknown,
        kind: "unknown",
      };
  }
}

function relationKindLabel(type: string | undefined): string {
  return relationKindPresentation(type).label;
}

/**
 * Kind indicator on a Relations row. The icon is decorative; the wording lives
 * in the row's accessible name and in the icon tooltip (ob-3i5.76).
 */
function TicketRelationKind(props: { type?: string }) {
  const presentation = () => relationKindPresentation(props.type);
  let indicator!: HTMLSpanElement;
  return (
    <span
      ref={(element) => {
        indicator = element;
      }}
      class={`factory-detail__child-relation factory-detail__child-relation--${presentation().kind}`}
      title={presentation().label}
    >
      <span class="factory-detail__child-relation-icon" aria-hidden="true">
        {presentation().icon}
      </span>
      <span
        ref={factoryPopoverRef("start", true, () => indicator.closest("button") ?? indicator, {
          collisionBoundary: () =>
            indicator.closest<HTMLElement>(".factory-detail__body") ?? undefined,
          hoverDelayMs: 0,
        })}
        class="factory-detail__child-relation-tooltip"
        popover="manual"
        role="tooltip"
      >
        {presentation().label}
      </span>
    </span>
  );
}

/**
 * One ticket the drawer links to (ob-3i5.42). A child of an epic and a relation are
 * the same thing to a reader, so they share the row: kind, status pill, title,
 * id. The pill is absent while the status is unknown, never invented.
 */
function TicketReferenceRow(props: {
  id: string;
  title: string;
  status?: string;
  /**
   * Present on Relations rows. The object exists even when the kind is unknown;
   * only the value is optional, so a relation row always keeps its indicator.
   */
  relation?: { readonly type?: string };
  onOpen: () => void;
}) {
  const status = () => props.status;
  const baseLabel = () =>
    status()
      ? `${props.title} — ${formatStatusLabel(status() as FactoryStatus)}`
      : t("factory.openTicketNamed", { id: props.id, title: props.title });
  const label = () =>
    props.relation
      ? t("factory.relationRowLabel", {
          relation: relationKindLabel(props.relation.type),
          label: baseLabel(),
        })
      : baseLabel();
  return (
    <button type="button" class="factory-detail__child" aria-label={label()} onClick={() => props.onOpen()}>
      <Show when={props.relation}>
        <TicketRelationKind type={props.relation!.type} />
      </Show>
      <Show when={status()}>
        {(value) => (
          <span class={`factory-detail__child-status factory-detail__child-status--${value()}`}>
            {formatStatusLabel(value() as FactoryStatus)}
          </span>
        )}
      </Show>
      <span class="factory-detail__child-title">{props.title}</span>
      <span class="factory-detail__child-id">{props.id}</span>
    </button>
  );
}

/**
 * ticket: native notes close the Overview tab, after the description, children,
 * relations and dependencies. bd only appends notes, so the editor opens empty
 * and a save adds one note; the stored text is shown first and is never
 * resubmitted as if it were new.
 */
export function TicketNotesSection(props: {
  factory: FactoryProps;
  card: FactoryCard;
  notes: string | undefined;
  ready: boolean;
  reload: () => void;
  register: (editor: FactoryInlineText) => () => void;
  disabled: boolean;
  writable: boolean;
  archived: boolean;
}) {
  return (
    <section class="factory-detail__section factory-detail__notes">
      <h3>{t("factory.fieldNotes")}</h3>
      <Show when={props.ready}>
        <InlineText
          owner={props.factory}
          card={props.card}
          field={"notes"}
          notes={props.notes ?? ""}
          onNotesSaved={props.reload}
          register={props.register}
          disabled={props.disabled}
          readOnly={!props.writable || props.archived}
        />
      </Show>
    </section>
  );
}

/**
 * factory: the parent is a ticket like any other: it opens instead of naming a
 * reference nobody can follow (ob-3i5.40). One read at a time, so a second
 * click cannot race the first.
 */
export function TicketParentLink(props: { id: string; onOpen: () => boolean | Promise<boolean> }) {
  const [opening, setOpening] = createSignal(false);
  const open = () => {
    if (opening()) return;
    setOpening(true);
    void Promise.resolve(props.onOpen())
      .catch(() => undefined)
      .finally(() => setOpening(false));
  };
  return (
    <button
      type="button"
      class="factory-detail__ticket-link factory-detail__ticket-link--inline"
      aria-label={t("factory.openTicket", { id: props.id })}
      aria-busy={opening() ? "true" : undefined}
      onClick={open}
    >
      <span class="factory-detail__ticket-link-id">{props.id}</span>
    </button>
  );
}

/** One compact line for the relation counts in the properties panel. */
export function relationsSummary(card: FactoryCard): string {
  const native = card.metadata?.tickets;
  return [
    t("factory.badgeDependencies", { count: String(native?.dependencyCount ?? 0) }),
    t("factory.badgeDependents", { count: String(native?.dependentCount ?? 0) }),
    t("factory.badgeComments", { count: String(native?.commentCount ?? 0) }),
  ].join(" · ");
}

export function TicketDetailSection(props: {
  factory: FactoryProps;
  card: FactoryCard;
  body: TicketBody | undefined;
  status: "idle" | "loading" | "ready" | "error" | "not_found";
  reload: () => void;
  children: TicketChildren | undefined;
  childrenStatus: "idle" | "loading" | "ready" | "error";
  reloadChildren: () => void;
  onOpenTicket: (child: TicketChildView) => void;
  /** Resolves a bare reference (a relation) to its own ticket. */
  onOpenReference: (issueId: string) => boolean | Promise<boolean>;
}) {
  const openReference = (issueId: string) => {
    void Promise.resolve(props.onOpenReference(issueId)).catch(() => undefined);
  };
  // Rows the presentation cannot name are dropped rather than guessed.
  const children = createMemo(
    () =>
      (props.children?.children ?? [])
        .map((child) => toChildView(child))
        .filter((child): child is TicketChildView => child !== null),
  );
  const epic = () => props.card.metadata?.tickets?.type === "epic";
  // A relation row shows the same status pill a child shows, and `bd show` does
  // not carry it: the answer comes from the board or from one read of the ticket
  // (ob-3i5.42). `null` means the read failed, and that row simply has no pill.
  const [relationStatuses, setRelationStatuses] = createSignal<Record<string, string | null>>({});
  const relationStatus = (id: string) => relationStatuses()[id];
  const relationStatusKnown = (id: string) => id in relationStatuses();
  const cardId = createMemo(() => props.card.id);
  createEffect(
    () => `${cardId()}:${(props.body?.related ?? []).map((entry) => entry.id).join(",")}`,
    () => {
      const related = props.body?.related ?? [];
      if (!related.length) return;
      const state = getFactoryState(props.factory.host);
      const known = new Map<string, string>();
      for (const entry of related) {
        const card = state.cards.find((candidate) => candidate.id === entry.id);
        const status = card?.metadata?.tickets?.status ?? card?.status;
        if (status) known.set(entry.id, status);
      }
      const target = cardId();
      let cancelled = false;
      onCleanup(() => {
        cancelled = true;
      });
      setRelationStatuses((current) => {
        const next: Record<string, string | null> = {};
        for (const entry of related) if (entry.id in current) next[entry.id] = current[entry.id]!;
        return next;
      });
      void resolveRelationStatuses(
        props.factory.client,
        related.map((entry) => entry.id),
        known,
        (id, status) => {
          if (cancelled || cardId() !== target) return;
          setRelationStatuses((current) => ({ ...current, [id]: status }));
        },
        { isCancelled: () => cancelled },
      );
    },
  );
  return (
    <>
      {/* The placeholder belongs to the first read of this ticket. A background
          refresh keeps what is on screen instead of replacing it with a
          "loading" line that moves the reader (ob-3i5.32). */}
      <Show when={props.status === "loading" && !props.body}>
        <p class="factory-detail__empty">{t("factory.bodyLoading")}</p>
      </Show>
      <Show when={props.status === "error"}>
        <p class="factory-detail__empty" role="status">
          {t("factory.bodyFailed")}{" "}
          <button type="button" class="btn" onClick={() => props.reload()}>
            {t("common.retry")}
          </button>
        </p>
      </Show>
      <Show when={props.status === "not_found"}>
        <p class="factory-detail__empty" role="status">
          {t("factory.bodyGone")}
        </p>
      </Show>
      <Show when={props.body?.description}>
        <section class="factory-detail__section">
          <h3>{t("factory.fieldDescription")}</h3>
          <TicketDescription source={props.body!.description ?? ""} />
        </section>
      </Show>
      <Show when={props.body?.acceptanceCriteria}>
        <section class="factory-detail__section">
          <h3>{t("factory.fieldAcceptance")}</h3>
          <p class="factory-detail__text">{props.body!.acceptanceCriteria}</p>
        </section>
      </Show>
      {/* The section exists when there are rows to show or when the breakdown
          could not be read: hiding it for the second case would present a failed
          read as a leaf ticket (ob-3i5.41). */}
      <Show
        when={
          epic() ||
          children().length > 0 ||
          props.children?.childrenError ||
          props.childrenStatus === "error"
        }
      >
        <section class="factory-detail__section factory-detail__children">
          <h3>{t("factory.fieldChildren")}</h3>
          <Show when={props.childrenStatus === "loading" && !props.children}>
            <p class="factory-detail__empty">{t("factory.bodyLoading")}</p>
          </Show>
          <Show when={props.childrenStatus === "error" || props.children?.childrenError}>
            <p class="factory-detail__empty" role="status">
              {t("factory.childrenFailed")}{" "}
              <button type="button" class="btn" onClick={() => props.reloadChildren()}>
                {t("common.retry")}
              </button>
            </p>
          </Show>
          <Show when={children().length}>
            <ul class="factory-detail__list">
              <For each={children()}>
                {(child) => (
                  <li>
                    <TicketReferenceRow
                      id={child.id}
                      title={child.title}
                      status={child.status}
                      onOpen={() => props.onOpenTicket(child)}
                    />
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </section>
      </Show>
      <Show when={props.body?.related.length}>
        <section class="factory-detail__section factory-detail__relations">
          <h3>{t("factory.fieldRelations")}</h3>
          {/* The parent-child row stays here, visibly marked as the parent: the
              Ticket section's Parent row is a field shortcut for the same link,
              not a replacement, and silently dropping the relation row would
              hide the kind from the list (ob-3i5.76). */}
          <ul class="factory-detail__list">
            <For each={props.body!.related}>
              {(entry) => (
                <li>
                  <TicketReferenceRow
                    id={entry.id}
                    title={entry.title}
                    status={relationStatusKnown(entry.id) ? (relationStatus(entry.id) ?? undefined) : undefined}
                    relation={{ type: entry.dependencyType }}
                    onOpen={() => openReference(entry.id)}
                  />
                </li>
              )}
            </For>
          </ul>
        </section>
      </Show>
    </>
  );
}
