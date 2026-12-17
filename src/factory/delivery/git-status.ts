/** Factory-managed runtime paths that are not source changes. */
export const TRANSIENT_RUNTIME_PATHS = [".openclaw/tmp/"] as const;

function untrackedPath(line: string): string | undefined {
  if (!line.startsWith("?? ")) return undefined;
  return line.slice(3).replace(/^"|"$/g, "");
}

function isTransientRuntimePath(path: string): boolean {
  const normalized = path.replaceAll("\\\\", "/");
  return TRANSIENT_RUNTIME_PATHS.some((prefix) =>
    normalized === prefix.slice(0, -1) || normalized.startsWith(prefix)
  );
}

/**
 * Git porcelain lines that still represent source dirtiness. Only untracked
 * files below Factory's generated runtime area are ignored: tracked changes,
 * deletions and renames are always genuine and remain blockers.
 */
export function sourceDirtyStatusLines(status: string): string[] {
  return status.split("\n").filter((line) => {
    if (!line) return false;
    const path = untrackedPath(line);
    return path === undefined || !isTransientRuntimePath(path);
  });
}

export function hasSourceDirtyStatus(status: string): boolean {
  return sourceDirtyStatusLines(status).length > 0;
}
