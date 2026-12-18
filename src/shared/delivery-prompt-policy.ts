/**
 * Server-owned delivery facts for generated prompts.
 *
 * Prompt templates remain operator-customizable, but must not re-evaluate the
 * delivery mode or invent policy-sensitive safety wording. All generated
 * recovery paths consume this composition so manual and scheduler prompts
 * describe the same effective requirements.
 */

export type GeneratedDeliveryMode = "direct_merge" | "pull_request" | "none" | "agent_assisted";

export interface GeneratedDeliveryPromptPolicy {
  readonly integrationMode: GeneratedDeliveryMode;
  readonly integrationRequired: boolean;
  readonly reviewRequired: boolean;
  readonly closureGuard: string;
  readonly reviewGuard: string;
  readonly completionRecord: string;
  readonly integrationObjective: string;
  readonly integrationVerificationSteps: readonly string[];
  readonly integrationConstraints: readonly string[];
}

export function generatedDeliveryPromptPolicy(input: {
  readonly integrationMode?: GeneratedDeliveryMode;
  readonly reviewRequired?: boolean;
  readonly sourceSha?: string;
  readonly targetBranch?: string;
}): GeneratedDeliveryPromptPolicy {
  // Missing legacy policy facts retain the safest established behaviour.
  const integrationMode = input.integrationMode ?? "direct_merge";
  const integrationRequired = integrationMode !== "none";
  const reviewRequired = input.reviewRequired === true;
  const sourceSha = input.sourceSha || "the current source SHA";
  const targetBranch = input.targetBranch?.trim() || "the configured target branch";
  const reviewGuard = reviewRequired
    ? "Review is required; do not skip the required review handoff or REVIEW evidence."
    : "Review is not required; do not create an in_review handoff for this delivery.";

  if (!integrationRequired) {
    return {
      integrationMode,
      integrationRequired,
      reviewRequired,
      closureGuard: "Do not close until live verification proves that no commits or dirty files would be lost and a no-integration rationale is recorded.",
      reviewGuard,
      completionRecord: "PROGRESS: DELIVERY: VERIFIED: result=no integration required; no commits or dirty files would be lost: limitations=<limitations or none>",
      integrationObjective: "complete the no-integration verification without claiming a merge or provider effect",
      integrationVerificationSteps: [
        "3. Reconcile any existing delivery evidence before continuing; create no merge or pull-request effect.",
        "4. Verify the retained checkout and repository state, prove that no commits or dirty files would be lost, and record the no-integration rationale.",
      ],
      integrationConstraints: [
        "- Never require or claim any repository or provider completion effect, or a resulting merge commit.",
        "- Never publish, update, edit, or merge a pull request and never create a replacement session or checkout.",
      ],
    };
  }

  if (integrationMode === "pull_request") {
    return {
      integrationMode,
      integrationRequired,
      reviewRequired,
      closureGuard: "Do not close without authoritative MERGED state and verified integration of the current SHA.",
      reviewGuard,
      completionRecord: `PROGRESS: DELIVERY: INTEGRATED: source=${sourceSha}: target=${targetBranch}@<merge-sha>: checks=<commands and outcomes>: limitations=<limitations or none>`,
      integrationObjective: "reconcile the bound pull-request state and close only after MERGED with an authoritative merge commit",
      integrationVerificationSteps: [
        "3. Reconcile uncertain existing effects before continuing.",
        "4. Inspect the bound pull request through the authorized broker and require MERGED before closing.",
      ],
      integrationConstraints: [
        "- Never publish, update, edit, or merge the pull request; the primary owns publication and the external landing workflow owns merge state.",
        "- Never shell out through gh, create another pull request, prompt, or replacement session.",
        "- Do not close without verified MERGED state and integration of the current SHA.",
      ],
    };
  }

  return {
    integrationMode,
    integrationRequired,
    reviewRequired,
    closureGuard: "Do not close without verified integration of the current SHA.",
    reviewGuard,
    completionRecord: `PROGRESS: DELIVERY: INTEGRATED: source=${sourceSha}: target=${targetBranch}@<result-sha>: checks=<commands and outcomes>: limitations=<limitations or none>`,
    integrationObjective: `reconcile the configured local integration of ${sourceSha} into ${targetBranch} without pushing`,
    integrationVerificationSteps: [
      "3. Inspect any existing attempt before repeating an effect; reconcile uncertainty first.",
      "4. Verify integration of the current SHA through Git ancestry.",
    ],
    integrationConstraints: [
      "- Never publish, update, edit, or merge a pull request; never create a duplicate merge or pull request, change requirements, or fabricate evidence.",
      "- If the live policy does not authorize this integration, stop and record the missing authorization as a blocker.",
    ],
  };
}

export function correctionHandoffInstructions(input: {
  readonly policy: GeneratedDeliveryPromptPolicy;
  readonly ticketId: string;
  readonly actor: string;
  readonly step: number;
}): string[] {
  if (!input.policy.reviewRequired) {
    return [
      `${input.step}. Keep the ticket in its live implementation state; review is not required, so do not transition it to \`in_review\`.`,
    ];
  }
  return [
    `${input.step}. Guard the observed live implementation state into \`in_review\`:`,
    "```sh",
    `bd --actor '${input.actor}' update ${input.ticketId} --if-assignee <observed-assignee> --if-status <observed-status> --status in_review --json`,
    "```",
  ];
}
