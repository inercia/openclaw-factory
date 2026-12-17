/** @jsxImportSource @solidjs/web */
import { createMemo } from "solid-js";
import { icons } from "../../components/icons.tsx";
import { t } from "../../i18n/index.ts";
import type { FactoryCard, FactoryLifecycle } from "../../lib/workboard/types.ts";
import { cardAgentLabel } from "./agent-filter.ts";
import {
  openTicketDiscussionSession,
  OpenSessionCardAction,
  StartExecutionButton,
  CardAction,
  type getCardActionState,
} from "./view-card-actions.tsx";
import { formatLifecycle, renderLifecycleIcon, type FactoryProps } from "./view-helpers.tsx";
import { getSessionStatus, SessionStatusBadge } from "./view-session-status.tsx";

const factoryCardDetailDescriptionId = "factory-card-detail-description";

export function CardSessionHeading(props: {
  factory: FactoryProps;
  card: FactoryCard;
  lifecycle: FactoryLifecycle;
  action: ReturnType<typeof getCardActionState>;
  tab: "overview" | "session";
}) {
  const formatted = createMemo(() => formatLifecycle(props.lifecycle));
  const sessionStatus = createMemo(() => getSessionStatus(props.card, props.lifecycle));
  const sessionStateLabel = () => formatted().label;
  const sessionEmpty = () => props.lifecycle.state === "unlinked" && !props.action.linkedSessionKey;
  return (
    <div class="factory-detail__execution-main">
      <div class="factory-detail__session-row" title={formatted().detail}>
        {sessionEmpty() || !sessionStatus().visible ? (
          <span
            class="factory-detail__session-state-icon"
            role="img"
            aria-label={sessionStateLabel()}
            title={sessionStateLabel()}
          >
            {sessionEmpty() ? icons.bot : renderLifecycleIcon(props.lifecycle)}
          </span>
        ) : undefined}
        <div class="factory-detail__session-copy">
          <span
            class="factory-detail__session-name"
            id={props.tab === "overview" ? factoryCardDetailDescriptionId : undefined}
          >
            {sessionEmpty()
              ? t("factory.detailNoSessionYet")
              : (props.lifecycle.session?.displayName ??
                props.lifecycle.session?.label ??
                (props.action.linkedSessionKey ? t("factory.fieldSession") : formatted().label))}
          </span>
          {!sessionEmpty() && sessionStatus().detail ? (
            <p class="factory-detail__session-description" textContent={sessionStatus().detail} />
          ) : undefined}
          {sessionEmpty() && props.action.showStartControls && !props.action.archived ? (
            <p class="factory-detail__session-help">
              {t("factory.detailStartSessionHelp", {
                agent: cardAgentLabel(props.card, props.factory.agentsList),
              })}
            </p>
          ) : undefined}
        </div>
        <SessionStatusBadge presentation={sessionStatus()} />
      </div>
      <div class="factory-detail__actions">
        {props.tab === "overview" && props.action.showStartControls ? (
          <StartExecutionButton
            factory={props.factory}
            card={props.card}
            engine={null}
            mode={"autonomous"}
          />
        ) : undefined}
        {props.tab === "overview" &&
        props.action.writable &&
        props.action.linkedSessionKey &&
        props.action.live ? (
          <CardAction
            kind="stop"
            factory={props.factory}
            card={props.card}
            busy={props.action.busy}
          />
        ) : undefined}
        <OpenSessionCardAction
          factory={props.factory}
          session={props.action.sessionTarget}
          onCreate={!props.action.sessionTarget && props.action.sessionCreatable
            ? () => openTicketDiscussionSession(props.factory, props.card)
            : undefined}
          options={{
            quiet: true,
            busy: props.action.sessionBusy,
            disabled: Boolean(props.action.sessionUnavailableReason),
            description: props.action.sessionUnavailableReason ?? undefined,
            title: props.action.sessionUnavailableReason ?? undefined,
          }}
        />
      </div>
    </div>
  );
}
