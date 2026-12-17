export type WorktreeIntent = "managed" | "none";
export type WorktreePolicyMode = "off" | "auto" | "required";

/** The shared decision for whether a launch requests an isolated checkout. */
export function requestsManagedWorktree(
  intent: WorktreeIntent | undefined,
  policy: WorktreePolicyMode | undefined,
): boolean {
  return intent === "managed" || (
    intent !== "none" && (policy === "auto" || policy === "required")
  );
}
