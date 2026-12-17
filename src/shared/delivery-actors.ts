export type DeliveryAgentRole = "primary" | "reviewer" | "integrator";

export const FACTORY_PLUGIN_ACTOR = "openclaw-factory-plugin";

/** Stable attribution for a delivery role in one concrete agent session. */
export function deliveryActor(
  role: DeliveryAgentRole,
  agentId: string,
  sessionKey: string,
): string {
  return `openclaw-${role}:${agentId}:${sessionKey}`;
}

/** Stable attribution for an operator profile. */
export function operatorActor(profileId: string): string {
  return `openclaw-operator:${profileId}`;
}

export type ParsedDeliveryActor =
  | {
      readonly kind: "agent";
      readonly role: DeliveryAgentRole;
      readonly agentId: string;
      readonly sessionKey: string;
    }
  | { readonly kind: "operator"; readonly profileId: string };

/** Parse only the exact attribution formats emitted above. */
export function parseDeliveryActor(author: string): ParsedDeliveryActor | undefined {
  const agent = /^openclaw-(primary|reviewer|integrator):([^:\s]+):(\S+)$/.exec(author);
  if (agent?.[1] && agent[2] && agent[3]) {
    return {
      kind: "agent",
      role: agent[1] as DeliveryAgentRole,
      agentId: agent[2],
      sessionKey: agent[3],
    };
  }
  const operator = /^openclaw-operator:([^:\s]+)$/.exec(author);
  return operator?.[1]
    ? { kind: "operator", profileId: operator[1] }
    : undefined;
}

export interface FactoryPromptIdentity {
  readonly actor: string;
  readonly assignee: string;
  readonly agentId?: string;
  readonly role?: DeliveryAgentRole;
}

const FACTORY_IDENTITY_HEADING = "# Factory identity contract";

function identityContract(input: Required<Pick<FactoryPromptIdentity, "actor" | "assignee">> & {
  readonly agentId: string;
  readonly role: DeliveryAgentRole;
}): string {
  return [
    FACTORY_IDENTITY_HEADING,
    `Gateway agent: \`${input.agentId}\`. Session role: \`${input.role}\`. Ticket assignee: \`${input.assignee}\`. Beads actor: \`${input.actor}\` (use only this actor for writes).`,
    "A shared Gateway agent does not grant another role's permissions.",
  ].join("\n\n");
}

function sectionEnd(prompt: string, heading: "Objective" | "Context"): number | undefined {
  const marker = new RegExp(`^## ${heading}\\s*$`, "m");
  const match = marker.exec(prompt);
  if (!match) return undefined;
  const next = /^#{1,2}\s+/gm;
  next.lastIndex = match.index + match[0].length;
  return next.exec(prompt)?.index ?? prompt.length;
}

function identityInsertionPoint(prompt: string): number {
  const objective = sectionEnd(prompt, "Objective");
  if (objective !== undefined) return objective;
  const context = sectionEnd(prompt, "Context");
  if (context !== undefined) return context;
  const firstLineEnd = prompt.indexOf("\n");
  return firstLineEnd >= 0 ? firstLineEnd : prompt.length;
}

/**
 * Add the independent identity facts after the prompt's meaningful ticket
 * framing. The Gateway agent is execution identity, the role is a permission
 * boundary, and the ticket assignee is ownership truth. Keeping the contract
 * below the title/context/objective makes collapsed prompt previews distinct.
 */
export function withFactoryPromptIdentity(
  prompt: string,
  input: FactoryPromptIdentity,
): string {
  const parsed = parseDeliveryActor(input.actor);
  const agentId = input.agentId?.trim() || (parsed?.kind === "agent" ? parsed.agentId : "");
  const role = input.role ?? (parsed?.kind === "agent" ? parsed.role : undefined);
  const assignee = input.assignee?.trim() ?? "";
  if (!agentId || !role || !assignee || !parsed || parsed.kind !== "agent") {
    throw new TypeError("Factory prompts require an exact role actor, Gateway agent and ticket assignee");
  }
  if (parsed.agentId !== agentId || parsed.role !== role) {
    throw new TypeError("Factory prompt actor identity does not match its role and Gateway agent");
  }
  // Recomposition is allowed and idempotent, but an editable framing block can
  // never pre-claim a different actor. Strip every prior identity envelope and
  // insert the exact server-derived contract at the canonical location.
  let withoutIdentity = prompt;
  while (withoutIdentity.includes(FACTORY_IDENTITY_HEADING)) {
    withoutIdentity = withoutFactoryPromptIdentity(withoutIdentity);
  }
  const body = withoutIdentity.replace(/^\s+/, "").replace(/\s+$/, "");
  const insertion = identityInsertionPoint(body);
  const before = body.slice(0, insertion).replace(/\s+$/, "");
  const after = body.slice(insertion).replace(/^\s+/, "");
  const contract = identityContract({ actor: input.actor, assignee, agentId, role });
  return [before, contract, after].filter(Boolean).join("\n\n");
}

/** Removes a builder-owned identity block before embedding in a larger role prompt. */
export function withoutFactoryPromptIdentity(prompt: string): string {
  const contractStart = prompt.indexOf(FACTORY_IDENTITY_HEADING);
  if (contractStart < 0) return prompt;
  const nextHeading = /^#{1,6}\s+/gm;
  nextHeading.lastIndex = contractStart + FACTORY_IDENTITY_HEADING.length;
  const end = nextHeading.exec(prompt)?.index ?? prompt.length;
  const before = prompt.slice(0, contractStart).replace(/\s+$/, "");
  const after = prompt.slice(end).replace(/^\s+/, "");
  return [before, after].filter(Boolean).join("\n\n");
}
