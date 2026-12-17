import type { ViewerPullRequestObservationResult } from "../../shared/viewer-types.ts";
import type { PrObservationEntry } from "../scheduler/pr-observation-store.ts";

const TRUSTED_PROVIDER_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

function trustedProviderAuthor(
  author: string | null,
  association: string | null,
  botAllowlist: readonly string[],
): boolean {
  if (association && TRUSTED_PROVIDER_ASSOCIATIONS.has(association.toUpperCase())) return true;
  if (!author) return false;
  return botAllowlist.some((entry) => entry.toLowerCase() === author.toLowerCase());
}

export function pullRequestObservationView(
  entry: PrObservationEntry | undefined,
  botAllowlist: readonly string[],
): {
  readonly pullRequestObservation?: ViewerPullRequestObservationResult;
  readonly pullRequestFindings?: {
    readonly actionableUnhandledCount: number;
    readonly handledCount: number;
  };
} {
  if (!entry) return {};
  const pullRequestObservation = entry.lastFailureKind
    ? { ok: false as const, kind: entry.lastFailureKind }
    : entry.observation && entry.revision
      ? { ok: true as const, observation: entry.observation, revision: entry.revision }
      : undefined;
  const observation = entry.observation;
  if (!observation) return pullRequestObservation ? { pullRequestObservation } : {};
  const handledReviews = new Set(entry.handledReviewIds);
  const handledThreads = new Set(entry.handledThreadIds);
  const actionableReviews = observation.reviews.filter((review) =>
    review.state.toUpperCase() === "CHANGES_REQUESTED" &&
    review.commitId &&
    !handledReviews.has(review.id) &&
    trustedProviderAuthor(review.author, review.authorAssociation, botAllowlist),
  );
  const actionableThreads = observation.threads.filter((thread) =>
    !thread.isResolved && !thread.isOutdated && !handledThreads.has(thread.id) &&
    Boolean(thread.firstComment) &&
    trustedProviderAuthor(thread.firstComment!.author, thread.firstComment!.authorAssociation, botAllowlist),
  );
  return {
    ...(pullRequestObservation ? { pullRequestObservation } : {}),
    pullRequestFindings: {
      actionableUnhandledCount: actionableReviews.length + actionableThreads.length,
      handledCount: new Set([...entry.handledReviewIds, ...entry.handledThreadIds]).size,
    },
  };
}
