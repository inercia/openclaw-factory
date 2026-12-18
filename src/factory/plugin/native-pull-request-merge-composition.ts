import { readDeliveryEvidenceMetadata } from "../delivery/delivery-evidence.ts";
import {
  registerFactoryNativePullRequestMergeGuard,
  type FactoryMergeFacts,
} from "../delivery/native-pull-request-merge-guard.ts";
import type { GatewayDeliveryState } from "../gateway/contracts.ts";
import type { FactorySnapshotService } from "../store/snapshots.ts";
import type { WorkspaceRegistry } from "../store/workspaces.ts";
import type { FactoryPluginHost } from "./host.ts";
import type { FactoryIssueDto } from "../../shared/contracts.ts";
import { recordNativePrAutomationBlockReason } from "../delivery/native-pr-automation-status.ts";

function cardsOf(view: Awaited<ReturnType<FactorySnapshotService["refresh"]>>): readonly FactoryIssueDto[] {
  return [
    ...view.unfiled,
    ...view.boards.flatMap((board) => board.columns.flatMap((column) => column.issues)),
  ];
}

/** Compose the merge gate from live snapshots and the one fresh delivery authority. */
export function composeFactoryNativePullRequestMergeGuard(input: {
  readonly api: FactoryPluginHost;
  readonly registry: WorkspaceRegistry;
  readonly snapshots: FactorySnapshotService;
  readonly deliveryState: () => GatewayDeliveryState | undefined;
  readonly isCurrent: () => boolean;
}): void {
  registerFactoryNativePullRequestMergeGuard({
    api: input.api,
    isCurrent: input.isCurrent,
    dependencies: {
      readBindings: async () => {
        const workspaceIds = input.registry.ids();
        const views = await Promise.all(workspaceIds.map(async (workspaceId) => ({
          workspaceId,
          view: await input.snapshots.refresh(workspaceId),
        })));
        return views.flatMap(({ workspaceId, view }) => {
          if (view.health !== "ok" || view.source !== "live") {
            throw new Error("A configured Factory workspace could not be freshly inventoried");
          }
          return cardsOf(view).flatMap((card) => {
            const publication = card.delivery?.publication;
            return publication?.pullRequestUrl
              ? [{ workspaceId, ticketId: card.id, pullRequestUrl: publication.pullRequestUrl }]
              : [];
          });
        });
      },
      readFacts: async (workspaceId, ticketId): Promise<FactoryMergeFacts | undefined> => {
        const delivery = input.deliveryState();
        if (!delivery) throw new Error("Factory delivery state is unavailable");
        const fresh = await delivery.readCachedDelivery(workspaceId, ticketId, undefined, {
          refresh: true,
        });
        const rowStatus = fresh.row.status;
        if (typeof rowStatus !== "string" || !rowStatus) {
          throw new Error("The fresh ticket status is unavailable");
        }
        const evidence = readDeliveryEvidenceMetadata(fresh.row.metadata);
        if (evidence.status !== "valid" || !evidence.evidence.publication) return undefined;
        if (fresh.policy.status !== "initialized" && fresh.policy.status !== "uninitialized" &&
            fresh.policy.status !== "invalid" && fresh.policy.status !== "unsupported_version") {
          throw new Error("The fresh delivery policy state is malformed");
        }
        const integrationMode = fresh.readiness.requirements?.mode ?? evidence.evidence.integrationMode ??
          (fresh.policy.status === "initialized" ? fresh.policy.policy.integrationMode : undefined);
        if (!integrationMode) {
          throw new Error("The effective ticket integration mode is unavailable");
        }
        return {
          workspaceId,
          ticketId,
          ticketStatus: rowStatus,
          policy: fresh.policy,
          integrationMode,
          publication: {
            pullRequestUrl: evidence.evidence.publication.pullRequestUrl,
            sourceSha: evidence.evidence.publication.sourceSha,
          },
          readiness: fresh.readiness,
        };
      },
      recordBlockReason: recordNativePrAutomationBlockReason,
    },
  });
}
