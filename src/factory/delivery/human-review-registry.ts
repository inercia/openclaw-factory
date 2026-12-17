import { createHash } from "node:crypto";
import type { RegisteredHumanReview } from "../../shared/delivery-records.ts";

export type HumanReviewDecisionResult = "OK" | "FAILED";
export type HumanReviewNotificationState = "pending" | "sent" | "failed";

export interface HumanReviewRegistration extends RegisteredHumanReview {
  readonly schemaVersion: 1;
  readonly workspaceId: string;
  readonly issueId: string;
  readonly decisionId: string;
  readonly attemptId: string;
  readonly sha: string;
  readonly result: HumanReviewDecisionResult;
  readonly profileId: string;
  readonly source: "operator";
  readonly text: string;
  readonly createdAt: string;
  readonly readinessRevision: string;
  readonly notification: {
    readonly idempotencyKey: string;
    readonly message: string;
    readonly state: HumanReviewNotificationState;
    readonly sessionKey?: string;
    readonly runId?: string;
    readonly error?: string;
  };
}

export interface HumanReviewRegistry {
  readonly list: (
    workspaceId: string,
    issueId: string,
  ) => Promise<readonly HumanReviewRegistration[]>;
  readonly lookup: (decisionId: string) => Promise<HumanReviewRegistration | undefined>;
  readonly save: (registration: HumanReviewRegistration) => Promise<void>;
}

export interface HumanReviewKeyedStore {
  lookup(key: string): Promise<unknown>;
  register(key: string, value: unknown): Promise<void>;
  entries(): Promise<readonly { readonly key: string; readonly value: unknown }[]>;
}

const PREFIX = "factory-human-review:v1:";

function isRegistration(value: unknown): value is HumanReviewRegistration {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  const notification = record.notification;
  return record.schemaVersion === 1 &&
    typeof record.workspaceId === "string" && record.workspaceId !== "" &&
    typeof record.issueId === "string" && record.issueId !== "" &&
    typeof record.decisionId === "string" && record.decisionId !== "" &&
    typeof record.attemptId === "string" && record.attemptId !== "" &&
    typeof record.commentId === "string" && record.commentId !== "" &&
    typeof record.operatorActor === "string" && record.operatorActor !== "" &&
    typeof record.sha === "string" && /^[0-9a-f]{40}$/i.test(record.sha) &&
    (record.result === "OK" || record.result === "FAILED") &&
    typeof record.profileId === "string" && record.profileId !== "" &&
    record.source === "operator" && typeof record.text === "string" &&
    typeof record.createdAt === "string" && typeof record.readinessRevision === "string" &&
    Boolean(notification && typeof notification === "object") &&
    typeof (notification as Record<string, unknown>).idempotencyKey === "string" &&
    typeof (notification as Record<string, unknown>).message === "string" &&
    ["pending", "sent", "failed"].includes(String((notification as Record<string, unknown>).state));
}

export class KeyedHumanReviewRegistry implements HumanReviewRegistry {
  constructor(private readonly store: HumanReviewKeyedStore) {}

  async lookup(decisionId: string): Promise<HumanReviewRegistration | undefined> {
    const value = await this.store.lookup(`${PREFIX}${decisionId}`);
    return isRegistration(value) && value.decisionId === decisionId ? value : undefined;
  }

  async save(registration: HumanReviewRegistration): Promise<void> {
    await this.store.register(`${PREFIX}${registration.decisionId}`, registration);
  }

  async list(workspaceId: string, issueId: string): Promise<readonly HumanReviewRegistration[]> {
    const entries = await this.store.entries();
    const values = entries.flatMap((entry) => {
      if (!entry.key.startsWith(PREFIX) || !isRegistration(entry.value)) return [];
      if (`${PREFIX}${entry.value.decisionId}` !== entry.key) return [];
      return entry.value.workspaceId === workspaceId && entry.value.issueId === issueId
        ? [entry.value]
        : [];
    });
    return values.toSorted((left, right) =>
      left.createdAt.localeCompare(right.createdAt) || left.decisionId.localeCompare(right.decisionId),
    );
  }
}

export function humanReviewAttemptId(input: {
  readonly workspaceId: string;
  readonly issueId: string;
  readonly readinessRevision: string;
  readonly sha: string;
  readonly profileId: string;
  readonly result: HumanReviewDecisionResult;
  readonly text: string;
}): string {
  return createHash("sha256").update(JSON.stringify([
    input.workspaceId,
    input.issueId,
    input.readinessRevision,
    input.sha.toLowerCase(),
    input.profileId,
    input.result,
    input.text.trim(),
  ])).digest("hex");
}

export function humanReviewDecisionId(attemptId: string): string {
  return `review-${attemptId}`;
}
