import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ViewerDeliveryRequirements } from "../factory/types.ts";
import type { FactoryCard } from "./types.ts";

/**
 * The two per-ticket delivery requirement overrides. Absent means "inherit":
 * the board epic's default applies, and the store policy decides when neither
 * the ticket nor its board names a value.
 */
export type RequirementKey = "requireVerification" | "requireIntegration";

/** What the compact control shows: inherit, required, or not required. */
export type RequirementLevel = "inherit" | "required" | "not_required";

/** Where the effective value comes from, so "Inherit" can name its origin. */
export type RequirementOrigin = "ticket" | "board" | "store" | "integration_method";

export type RequirementOverrides = Partial<Record<RequirementKey, boolean>>;

export interface RequirementResolution {
  readonly key: RequirementKey;
  /** The ticket's own override; absent when it inherits. */
  readonly override?: boolean;
  /** The board epic's default; absent when the board names no default. */
  readonly boardDefault?: boolean;
  /** The value every transition, readiness read and completion uses. */
  readonly value: boolean;
  readonly origin: RequirementOrigin;
}

export interface RequirementResolutions {
  readonly verification: RequirementResolution;
  readonly integration: RequirementResolution;
}

export function requirementLevel(override: boolean | undefined): RequirementLevel {
  if (override === true) return "required";
  if (override === false) return "not_required";
  return "inherit";
}

/** The metadata write for a level; `null` unsets the override. */
export function levelOverride(level: RequirementLevel): boolean | null {
  if (level === "required") return true;
  if (level === "not_required") return false;
  return null;
}

export function requirementOverridesOf(card: FactoryCard): RequirementOverrides {
  return {
    ...(card.metadata?.tickets?.requireVerification !== undefined
      ? { requireVerification: card.metadata.tickets.requireVerification }
      : {}),
    ...(card.metadata?.tickets?.requireIntegration !== undefined
      ? { requireIntegration: card.metadata.tickets.requireIntegration }
      : {}),
  };
}

/**
 * The value and origin of one requirement. Precedence is the store's:
 * the ticket override wins, then an integration method that disables
 * integration, then the board default, then the store default. The method
 * check sits before the board default on purpose: `factory.integration=none`
 * leaves no integration phase to require whatever the board says.
 */
export function resolveRequirement(input: {
  readonly key: RequirementKey;
  readonly override?: boolean;
  readonly boardDefault?: boolean;
  readonly storeDefault: boolean;
  /** The ticket selects no integration method at all. */
  readonly integrationDisabledByMethod?: boolean;
}): RequirementResolution {
  const board = input.boardDefault !== undefined ? { boardDefault: input.boardDefault } : {};
  if (input.override !== undefined) {
    return { key: input.key, override: input.override, ...board, value: input.override, origin: "ticket" };
  }
  if (input.key === "requireIntegration" && input.integrationDisabledByMethod) {
    return { key: input.key, ...board, value: false, origin: "integration_method" };
  }
  if (input.boardDefault !== undefined) {
    return { key: input.key, boardDefault: input.boardDefault, value: input.boardDefault, origin: "board" };
  }
  return { key: input.key, value: input.storeDefault, origin: "store" };
}

/** Both requirements, resolved from the visible overrides and defaults. */
export function resolveRequirements(input: {
  readonly overrides: RequirementOverrides;
  readonly board: RequirementOverrides;
  readonly methodNone: boolean;
}): RequirementResolutions {
  return {
    verification: resolveRequirement({
      key: "requireVerification",
      ...(input.overrides.requireVerification !== undefined
        ? { override: input.overrides.requireVerification }
        : {}),
      ...(input.board.requireVerification !== undefined
        ? { boardDefault: input.board.requireVerification }
        : {}),
      storeDefault: true,
    }),
    integration: resolveRequirement({
      key: "requireIntegration",
      ...(input.overrides.requireIntegration !== undefined
        ? { override: input.overrides.requireIntegration }
        : {}),
      ...(input.board.requireIntegration !== undefined
        ? { boardDefault: input.board.requireIntegration }
        : {}),
      storeDefault: true,
      integrationDisabledByMethod: input.methodNone,
    }),
  };
}

/**
 * Resolves both requirements from a card and, when it has been read, the
 * delivery authority's own answer. The read is authoritative for the value so
 * the editor cannot disagree with a transition; the origin is still derived
 * from the visible inputs so "Inherit" can explain itself.
 */
export function resolveCardRequirements(input: {
  readonly card: FactoryCard;
  readonly settings?: ViewerDeliveryRequirements;
}): RequirementResolutions {
  const resolved = resolveRequirements({
    overrides: input.settings?.overrides ?? requirementOverridesOf(input.card),
    board: input.settings?.board ?? {},
    methodNone: input.card.metadata?.tickets?.integrationChoice === "none",
  });
  const effective = input.settings?.requirements;
  if (!effective) return resolved;
  return {
    verification: { ...resolved.verification, value: effective.verification },
    integration: { ...resolved.integration, value: effective.integration },
  };
}

/**
 * The completion label a ticket earns from its effective lifecycle. A ticket
 * that needs no Git integration completes from its own status; one that does
 * can only be closed after verified integration, so its action keeps saying
 * Close.
 */
export function completionActionKey(
  resolutions: Pick<RequirementResolutions, "integration"> | undefined,
): "factory.completeCard" | "factory.closeCard" {
  return resolutions && resolutions.integration.value === false
    ? "factory.completeCard"
    : "factory.closeCard";
}

/**
 * Identical requirement reads share one in-flight request per client and
 * ticket. The card action bar and the requirement editor can ask for the same
 * ticket at the same moment; neither needs a second RPC (ob-3i5.226.5).
 */
const requirementsInFlight = new WeakMap<
  object,
  Map<string, Promise<ViewerDeliveryRequirements>>
>();

type RequirementClient = Pick<GatewayBrowserClient, "request"> & {
  workspaceId?(): string | undefined;
};

function requirementIdentity(client: RequirementClient, cardId: string): string {
  return `${client.workspaceId?.() ?? ""}\u0000${cardId}`;
}

/**
 * Reads the ticket's editable requirement settings. A host that cannot answer
 * leaves the controls on the card metadata they can see, so a missing read is
 * a smaller truth, never a guessed board default.
 */
export async function requestDeliveryRequirements(
  client: RequirementClient,
  cardId: string,
): Promise<ViewerDeliveryRequirements> {
  let byCard = requirementsInFlight.get(client);
  if (!byCard) {
    byCard = new Map();
    requirementsInFlight.set(client, byCard);
  }
  const identity = requirementIdentity(client, cardId);
  const running = byCard.get(identity);
  if (running) return running;
  const pending = (async () => {
    const value = await client.request<ViewerDeliveryRequirements>(
      "factory.cards.deliveryRequirements",
      { id: cardId },
    );
    if (!value || typeof value !== "object") {
      throw new Error("Requirement settings are unavailable");
    }
    return value;
  })();
  byCard.set(identity, pending);
  try {
    return await pending;
  } finally {
    // Only the request that owns the slot clears it; a newer read stays.
    if (byCard.get(identity) === pending) byCard.delete(identity);
  }
}

/**
 * One read per ticket at a time. The editor and a card's action bar can mount
 * together and ask for the same ticket; they share the answer instead of
 * queueing behind the store. A settled read is forgotten, so opening the
 * editor again still refreshes it.
 */
const requirementReads = new WeakMap<
  object,
  Map<string, Promise<ViewerDeliveryRequirements>>
>();

export function sharedDeliveryRequirements(
  client: RequirementClient,
  cardId: string,
): Promise<ViewerDeliveryRequirements> {
  let reads = requirementReads.get(client);
  if (!reads) {
    reads = new Map();
    requirementReads.set(client, reads);
  }
  const identity = requirementIdentity(client, cardId);
  const existing = reads.get(identity);
  if (existing) return existing;
  const read = requestDeliveryRequirements(client, cardId).finally(() => {
    if (reads?.get(identity) === read) reads.delete(identity);
  });
  reads.set(identity, read);
  return read;
}

/** The settings a bulk answer resolved, keyed by the ticket id the board shows. */
export function requirementSettingsOf(value: unknown): Map<string, ViewerDeliveryRequirements> {
  const settings = new Map<string, ViewerDeliveryRequirements>();
  if (!value || typeof value !== "object") return settings;
  const byIssueId = (value as { byIssueId?: unknown }).byIssueId;
  if (!byIssueId || typeof byIssueId !== "object") return settings;
  for (const [id, entry] of Object.entries(byIssueId as Record<string, unknown>)) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Partial<ViewerDeliveryRequirements> & { issueId?: unknown };
    if (record.overrides === undefined || record.policy === undefined) continue;
    settings.set(typeof record.issueId === "string" ? record.issueId : id, {
      policy: record.policy,
      overrides: record.overrides,
      board: record.board ?? {},
      ...(record.requirements ? { requirements: record.requirements } : {}),
    });
  }
  return settings;
}

/**
 * Reads the requirement settings of many tickets in one call. Ids the answer
 * omits stay absent: the caller falls back for exactly those cards.
 */
export async function requestDeliveryRequirementsBulk(
  client: Pick<GatewayBrowserClient, "request">,
  cardIds: readonly string[],
): Promise<Map<string, ViewerDeliveryRequirements>> {
  if (cardIds.length === 0) return new Map();
  const value = await client.request<unknown>(
    "factory.cards.deliveryRequirements.bulk",
    { ids: [...cardIds] },
  );
  return requirementSettingsOf(value);
}

/** One key for the control's title: the value, and who set it. */
export function requirementMeaningKey(origin: RequirementOrigin): string {
  switch (origin) {
    case "ticket":
      return "factory.requirementOriginTicket";
    case "board":
      return "factory.requirementOriginBoard";
    case "integration_method":
      return "factory.requirementOriginMethod";
    default:
      return "factory.requirementOriginStore";
  }
}
