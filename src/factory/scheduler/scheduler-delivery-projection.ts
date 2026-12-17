import type { PassCard } from "../../shared/scheduler-pass.ts";
import { latestBlockedReport, pendingQuestions } from "../../shared/blocked-report.ts";
import type { FactoryRepository } from "../store/repository.ts";
import type { SchedulerHostCapabilities } from "./scheduler-host.ts";
import type { SchedulerDeliveryStatus } from "./scheduler-service-types.ts";
import { isRecord } from "./scheduler-service-support.ts";

type SchedulerDeliveryProjectionDeps = {
  readonly repository?: Partial<Pick<FactoryRepository, "comments">>;
  readonly readDeliveryStatus?: (
    workspaceId: string,
    ticketId: string,
  ) => Promise<SchedulerDeliveryStatus | undefined>;
  readonly runtime?: {
    readonly gateway?: {
      readonly request?: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
    };
  };
  readonly capabilities: () => SchedulerHostCapabilities | undefined;
  readonly log: (message: string) => void;
};

export function blockedRecoveryOf(raw: unknown): PassCard["blockedRecovery"] {
  if (!Array.isArray(raw)) return undefined;
  const comments = raw.flatMap((entry) => {
    if (!isRecord(entry) || typeof entry.id !== "string" || typeof entry.text !== "string") return [];
    const createdAt = typeof entry.created_at === "string" ? entry.created_at : "";
    return Number.isFinite(Date.parse(createdAt))
      ? [{ id: entry.id, text: entry.text, createdAt }]
      : [];
  }).toSorted((left, right) =>
    right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id),
  );
  const report = latestBlockedReport(comments);
  if (!report || report.questions.length === 0 || pendingQuestions(report).length > 0) return undefined;
  const answers = [...report.answers].toSorted((left, right) => left.number - right.number);
  return {
    episode: `blocked-answer@${report.commentId}:${answers
      .map((answer) => `q${answer.number}@${answer.commentId}`)
      .join(":")}`,
    actionableAt: answers.map((answer) => answer.createdAt).sort().at(-1) ?? report.createdAt,
  };
}

export function withDeliveryStatus(
  card: PassCard,
  status: SchedulerDeliveryStatus | undefined,
): PassCard {
  if (!status) return card;
  const requirements = status.requirements ? { requirements: status.requirements } : {};
  if (!status.headSha) return { ...card, ...requirements };
  return {
    ...card,
    ...requirements,
    delivery: {
      ...(card.delivery ?? { status: "valid" as const }),
      headSha: status.headSha,
      ...(status.targetSha ? { targetSha: status.targetSha } : {}),
      ...(status.check ? { check: status.check } : {}),
      ...(status.review ? { recordReview: status.review } : {}),
      ...(status.agentReview ? { agentReview: status.agentReview } : {}),
      ...(status.humanReview ? { humanReview: status.humanReview } : {}),
      ...(status.effectiveReview ? { effectiveReview: status.effectiveReview } : {}),
      ...(status.reviewRound !== undefined ? { reviewRound: status.reviewRound } : {}),
      ...(status.reviewMaxRounds !== undefined
        ? { reviewMaxRounds: status.reviewMaxRounds }
        : {}),
      ...(status.blockers ? { blockerCodes: status.blockers } : {}),
      ...(status.readinessRevision ? { readinessRevision: status.readinessRevision } : {}),
    },
  };
}

export function createSchedulerDeliveryProjection(input: SchedulerDeliveryProjectionDeps) {
  const readCardDeliveryStatus = async (
    workspaceId: string,
    ticketId: string,
  ): Promise<{ status?: SchedulerDeliveryStatus; error?: unknown }> => {
    let lastError: unknown;
    if (input.readDeliveryStatus) {
      try {
        const status = await input.readDeliveryStatus(workspaceId, ticketId);
        if (status) return { status };
        lastError = new Error("the delivery status could not be read");
      } catch (error) {
        lastError = error;
      }
    }
    const request = input.capabilities()?.gatewayRequest === "allowed"
      ? input.runtime?.gateway?.request
      : undefined;
    if (!request) return lastError === undefined ? {} : { error: lastError };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return {
          status: await request("factory.viewer.delivery.status", {
            workspaceId,
            issueId: ticketId,
          }) as SchedulerDeliveryStatus,
        };
      } catch (error) {
        lastError = error;
        const code = isRecord(error) && typeof error.code === "string" ? error.code : "";
        const message = error instanceof Error ? error.message : String(error);
        if (code !== "BUSY" && !/\bbusy\b/i.test(message)) break;
        if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
      }
    }
    return { error: lastError };
  };

  const cardsWithDeliveryRecords = async (
    workspaceId: string,
    inputCards: readonly PassCard[],
    statuses?: Map<string, SchedulerDeliveryStatus>,
  ): Promise<readonly PassCard[]> => {
    const cards: PassCard[] = [];
    for (const card of inputCards) {
      if (card.status === "blocked") {
        let blockedRecovery: PassCard["blockedRecovery"];
        if (input.repository?.comments) {
          try {
            const comments = await input.repository.comments(workspaceId, card.id);
            if (!comments.ok) throw new Error(comments.error.message);
            blockedRecovery = blockedRecoveryOf(comments.value);
          } catch (error) {
            input.log(`factory scheduler: ${card.id}: recovery comments failed: ${String(error)}`);
          }
        }
        const fresh = await readCardDeliveryStatus(workspaceId, card.id);
        if (fresh.status) statuses?.set(card.id, fresh.status);
        cards.push(withDeliveryStatus(
          blockedRecovery ? { ...card, blockedRecovery } : card,
          fresh.status,
        ));
        continue;
      }
      if (card.status !== "in_progress" && card.status !== "in_review" && card.status !== "ready_to_integrate") {
        cards.push(card);
        continue;
      }
      const fresh = await readCardDeliveryStatus(workspaceId, card.id);
      if (fresh.status) {
        statuses?.set(card.id, fresh.status);
        cards.push(withDeliveryStatus(card, fresh.status));
        continue;
      }
      const reason = fresh.error instanceof Error && fresh.error.message
        ? fresh.error.message
        : "the delivery status could not be read";
      cards.push({ ...card, deliveryReadError: reason });
    }
    return cards;
  };

  return { readCardDeliveryStatus, cardsWithDeliveryRecords };
}
