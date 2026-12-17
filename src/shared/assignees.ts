/** Read-only assignee classification. Free-form values are never rewritten. */
export function classifyAssignee(raw: string | undefined, knownAgentIds: readonly string[] | null) {
  if (!raw?.trim()) return { kind: "unassigned" as const, raw: raw ?? "", matches: [] as string[] };
  if (knownAgentIds === null) return { kind: "unknown" as const, raw, matches: [] as string[] };
  if (knownAgentIds.includes(raw)) return { kind: "agent" as const, raw, matches: [] as string[] };
  const matches = [...new Set(knownAgentIds)].filter((id) => {
    if (!raw.startsWith(id + "-")) return false;
    const suffix = raw.slice(id.length + 1);
    return /^[a-z0-9]+(?:-[a-z0-9]+)*-\d{8}$/.test(suffix);
  });
  return { kind: matches.length ? "run-actor" as const : "non-agent" as const, raw, matches };
}
