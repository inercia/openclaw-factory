import { KeyedHumanReviewRegistry } from "../delivery/human-review-registry.ts";
import type { FactoryViewerGatewayOptions } from "../gateway/contracts.ts";
import type { FactoryPluginHost } from "./host.ts";

type HumanReviewHost = Pick<
  FactoryViewerGatewayOptions,
  "humanReviewRegistry" | "notifyHumanReview"
>;

export function humanReviewPrimaryRunState(input: {
  readonly hasActiveRun?: boolean;
  readonly status?: string;
  readonly runStateError?: string;
  readonly ambiguous?: boolean;
}) {
  return {
    ...(input.hasActiveRun !== undefined ? { hasActiveRun: input.hasActiveRun } : {}),
    ...(input.status ? { status: input.status } : {}),
    ...(input.runStateError ? { runStateError: input.runStateError } : {}),
    ...(input.ambiguous ? { ambiguous: true } : {}),
  };
}

/** Keeps runtime persistence and session delivery outside the composition root. */
export function composeHumanReviewHost(
  api: FactoryPluginHost,
  writesEnabled: boolean,
): HumanReviewHost {
  if (!writesEnabled) return {};
  let humanReviewRegistry: KeyedHumanReviewRegistry | undefined;
  try {
    const store = api.runtime?.state?.openKeyedStoreV2?.({
      namespace: "factory-human-reviews",
      retention: "retained",
    });
    if (store?.entries) {
      humanReviewRegistry = new KeyedHumanReviewRegistry({
        lookup: store.lookup.bind(store),
        register: store.register.bind(store),
        entries: store.entries.bind(store),
      });
    }
  } catch {
    api.logger.warn("factory: human review registry could not be opened");
  }

  const run = api.runtime?.subagent?.run as ((input: {
    sessionKey: string;
    message: string;
    deliver: boolean;
    idempotencyKey: string;
  }) => Promise<{ runId?: string }>) | undefined;
  return {
    ...(humanReviewRegistry ? { humanReviewRegistry } : {}),
    ...(run
      ? {
          notifyHumanReview: async (input: {
            readonly sessionKey: string;
            readonly message: string;
            readonly idempotencyKey: string;
          }) => run.call(api.runtime!.subagent!, {
            sessionKey: input.sessionKey,
            message: input.message,
            deliver: false,
            idempotencyKey: input.idempotencyKey,
          }),
        }
      : {}),
  };
}
