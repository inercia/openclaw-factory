/** Durable blocked-ticket instructions for generated delivery-role prompts. */
export function blockedTicketGuidance(ticketId: string, actor: string): string {
  return [
    "## If genuinely blocked",
    `Re-read \`bd show ${ticketId} --json\`; capture assignee/status, then guard the move:`,
    "```sh",
    `bd update ${ticketId} --if-assignee <observed-assignee> --if-status <observed-status> --status blocked --json`,
    `bd show ${ticketId} --json`,
    "```",
    "Verify assignee/status before reporting the transition.",
    "```sh",
    `bd --actor '${actor}' comment ${ticketId} "PROGRESS: BLOCKED: TEXT: <cause and evidence>"`,
    `bd --actor '${actor}' comment ${ticketId} "PROGRESS: BLOCKED: QUESTION: <needed action>"`,
    "```",
    "On a guard mismatch/failure, do not claim success or retry blindly; never claim the ticket moved. Report values/error and still attempt both blocker records.",
  ].join("\n");
}

/** Adds the durable blocker contract without replacing operator wording. */
export function withBlockedTicketGuidance(text: string, ticketId: string, actor: string): string {
  return `${text.replace(/\s+$/, "")}\n\n${blockedTicketGuidance(ticketId, actor)}`;
}
