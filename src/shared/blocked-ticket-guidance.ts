/** Durable blocked-ticket instructions for generated delivery-role prompts. */
export function blockedTicketGuidance(ticketId: string, actor: string): string {
  return [
    "## If genuinely blocked",
    `Re-read \`bd show ${ticketId} --json\`; capture guards. Post first; omit ON-TICKETS unless tickets block:`,
    "IDs untrusted. Do not post `RELEASED`; scheduler-only.",
    "```sh",
    `bd --actor '${actor}' comment ${ticketId} "PROGRESS: BLOCKED: TEXT: <cause>\nPROGRESS: BLOCKED: QUESTION: <action>\nPROGRESS: BLOCKED: ON-TICKETS: <ids>"`,
    `bd update ${ticketId} --if-assignee <observed-assignee> --if-status <observed-status> --status blocked --json`,
    `bd show ${ticketId} --json`,
    "```",
    "Verify assignee/status before reporting the transition.",
    "On guard mismatch/failure, do not claim success or retry blindly; never claim the ticket moved. Report values/error; still attempt both blocker records and `ON-TICKETS` if applicable.",
  ].join("\n");
}

/** Adds the durable blocker contract without replacing operator wording. */
export function withBlockedTicketGuidance(text: string, ticketId: string, actor: string): string {
  return `${text.replace(/\s+$/, "")}\n\n${blockedTicketGuidance(ticketId, actor)}`;
}
