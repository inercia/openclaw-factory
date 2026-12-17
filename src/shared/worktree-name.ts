/**
 * Managed worktree names derived from a ticket id.
 *
 * Pure and free of Node imports: the Gateway advertises the policy and the
 * Control UI computes the same name, so both sides share one implementation.
 * The Gateway constraint is `^[a-z0-9][a-z0-9-]{0,63}$`; the suffix is the ticket
 * id with every non-alphanumeric run turned into a single dash.
 */
export function managedWorktreeName(ticketId: string, prefix?: string): string {
  const slug = ticketId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const base = prefix?.trim().replace(/[^a-z0-9-]/g, "-").replace(/^-+|-+$/g, "");
  const joined = [base, slug].filter(Boolean).join("-").replace(/^-+|-+$/g, "");
  const safe = /^[a-z0-9]/.test(joined) ? joined : `ticket-${joined || "work"}`;
  return safe.slice(0, 64).replace(/-+$/g, "");
}
