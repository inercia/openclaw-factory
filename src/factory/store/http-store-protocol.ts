/** Pure HTTP wire-contract helpers for the bd serve adapter. */
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import {
  WriteCommandError,
  type FactoryFieldPatch,
  type FactoryWriteRequest,
} from "./write-commands.ts";
import {
  FactoryReadError,
  type FactoryReadRequest,
} from "./store-client.ts";

export const CAPABILITY = {
  context: "issues.list",
  list: "issues.list",
  ready: "ready.list",
  get: "issues.get",
  update: "issues.update",
  create: "issues.create",
  addComment: "issues.addComment",
  listConfig: "config.list",
} as const;

const ISSUE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

interface ProblemBody {
  readonly status?: number;
  readonly code?: string;
  readonly detail?: string;
  readonly param?: string;
  readonly reason?: string;
}

/**
 * v0 omits the CLI's cwd/redirect/worktree proof. Never infer it from a
 * successful HTTP response: bind the reported endpoint to the in-root CLI
 * context before letting the registry validate that local proof.
 */
export function confirmContextIdentity(remote: unknown, local: Record<string, unknown>): void {
  if (!remote || typeof remote !== "object" || Array.isArray(remote) ||
      !local || typeof local !== "object" || Array.isArray(local)) {
    throw new FactoryReadError("invalid_output", "Workspace context is not an object");
  }
  const context = remote as Record<string, unknown>;
  const mismatch = (field: string) => {
    throw new FactoryReadError("invalid_output", `HTTP and local workspace context disagree on ${field}`);
  };
  for (const field of ["bd_version", "project_id", "schema_version", "dolt_mode", "database"]) {
    if (context[field] !== local[field] || context[field] === undefined) mismatch(field);
  }
  for (const field of ["beads_dir", "repo_root", "cwd_repo_root"]) {
    if (field === "cwd_repo_root" && context[field] === undefined) continue;
    if (field === "repo_root" && !context[field] && !local[field]) continue;
    const canonical = (value: unknown) =>
      typeof value === "string" && isAbsolute(value) ? realpathSync(value) : undefined;
    const actual = canonical(context[field]);
    if (!actual || actual !== canonical(local[field])) mismatch(field);
  }
  for (const field of ["is_redirected", "is_worktree"]) {
    if (context[field] !== undefined && context[field] !== local[field]) mismatch(field);
  }
}

export function capabilityForRead(request: FactoryReadRequest): string {
  switch (request.command) {
    case "list":
      return CAPABILITY.list;
    case "ready":
      return CAPABILITY.ready;
    case "show":
    case "comments":
    case "children":
      return CAPABILITY.get;
    case "config":
      return CAPABILITY.listConfig;
    case "context":
      return CAPABILITY.context;
    case "version":
    case "where":
    case "statuses":
    case "blocked":
      return "unsupported";
  }
}

export function capabilityForWrite(request: FactoryWriteRequest): string | undefined {
  switch (request.kind) {
    case "status":
      // The v0 update endpoint has the same generic-update close refusal as
      // `bd update --status closed`. Route closure to the CLI fallback so it
      // uses the dedicated, guarded `bd close` path.
      return request.status === "closed" ? undefined : CAPABILITY.update;
    case "assign":
    case "update":
      return CAPABILITY.update;
    case "create":
      return CAPABILITY.create;
    case "comment":
      return CAPABILITY.addComment;
    default:
      return undefined;
  }
}

/** Maps the plugin's field patch onto `IssuePatchBody`. */
export function httpPatch(patch: FactoryFieldPatch): Record<string, unknown> | undefined {
  const body: Record<string, unknown> = {};
  if (patch.title !== undefined) body.title = patch.title;
  if (patch.description !== undefined) body.description = patch.description;
  if (patch.acceptance !== undefined) body.acceptance_criteria = patch.acceptance;
  if (patch.design !== undefined) body.design = patch.design;
  if (patch.notes !== undefined) body.notes = patch.notes;
  if (patch.priority !== undefined) body.priority = patch.priority;
  if (patch.type !== undefined) body.issue_type = patch.type;
  if (patch.addLabels !== undefined) body.add_labels = [...patch.addLabels];
  if (patch.removeLabels !== undefined) body.remove_labels = [...patch.removeLabels];
  // Metadata-shaped keys are not implemented over HTTP; the caller falls back
  // rather than silently dropping a checkout intent.
  const metadataKeys = [
    patch.worktree,
    patch.worktreeBranch,
    patch.repository,
    patch.worktreeMode,
    patch.integrationChoice,
    patch.workdir,
    patch.worktreeBaseRef,
    patch.worktreeName,
    patch.manualOnly,
    patch.deliveryOrder,
    patch.parent,
  ];
  if (metadataKeys.some((value) => value !== undefined)) return undefined;
  return Object.keys(body).length > 0 ? body : undefined;
}

/** Maps a plain create; checkout intent still needs the CLI adapter. */
export function createBody(
  request: Extract<FactoryWriteRequest, { kind: "create" }>,
  actor: string,
): Record<string, unknown> | undefined {
  if (request.repository !== undefined || request.worktreeMode !== undefined) return undefined;
  if (
    request.integrationChoice !== undefined ||
    request.externalRef !== undefined ||
    request.parentId !== undefined
  ) return undefined;
  const body: Record<string, unknown> = { actor, title: request.title, status: request.status };
  if (request.priority !== undefined) body.priority = request.priority;
  if (request.type !== undefined) body.issue_type = request.type;
  if (request.labels !== undefined) body.labels = [...request.labels];
  if (request.assignee !== undefined) body.assignee = request.assignee;
  if (request.description !== undefined) body.description = request.description;
  return body;
}

export function configMap(body: unknown): Record<string, string> {
  const map: Record<string, string> = {};
  // bd serve wraps list responses as {"items": [...]}; accept both the
  // unwrapped array used by older servers and that paged envelope.
  const entries = Array.isArray(body)
    ? body
    : isRecord(body) && Array.isArray(body.items)
      ? body.items
      : undefined;
  if (entries) {
    for (const entry of entries) {
      if (!isRecord(entry)) continue;
      const key = typeof entry.key === "string" ? entry.key : undefined;
      const value = entry.value;
      if (key && (typeof value === "string" || typeof value === "number" || typeof value === "boolean")) {
        map[key] = String(value);
      }
    }
    return map;
  }
  if (isRecord(body)) {
    for (const [key, value] of Object.entries(body)) {
      if (typeof value === "string") map[key] = value;
    }
  }
  return map;
}

/** Reads a response body, aborting past the byte budget. */
export async function readCapped(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new FactoryReadError("output_too_large", `Response exceeds ${maxBytes} bytes`);
  }
  const body = response.body;
  if (!body) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new FactoryReadError("output_too_large", `Response exceeds ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(concat(chunks, total));
}

export function concat(chunks: Uint8Array[], total: number): Uint8Array {
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

export function errorFromResponse(status: number, text: string, path: string): FactoryReadError {
  const problem = parseProblem(text);
  const code = problem?.code ?? "";
  const detail = problem?.detail ? `${code}: ${problem.detail}` : code || text.slice(0, 200);
  if (code === "not_found" || status === 404) {
    return new FactoryReadError("not_found", detail || `${path} was not found`, { exitCode: status });
  }
  if (code === "invalid_argument" || code === "invalid_cursor" || status === 400) {
    return new FactoryReadError("invalid_request", detail || "Invalid request", { exitCode: status });
  }
  if (
    status === 409 ||
    code === "precondition_failed" ||
    code === "already_claimed" ||
    code === "not_closable" ||
    code === "dependency_cycle" ||
    code === "dependency_exists" ||
    code === "already_exists"
  ) {
    return new FactoryReadError("conflict", detail || "The store refused the write", {
      exitCode: status,
    });
  }
  if (status === 401 || status === 403) {
    return new FactoryReadError("command_failed", detail || "Unauthenticated", { exitCode: status });
  }
  if (status === 503 && code === "busy") {
    return new FactoryReadError("store_locked", detail || "The store is busy", { exitCode: status });
  }
  if (status === 429) {
    return new FactoryReadError("command_failed", `rate limited: ${detail}`, { exitCode: status });
  }
  return new FactoryReadError("command_failed", detail || `HTTP ${status}`, { exitCode: status });
}

export function parseProblem(text: string): ProblemBody | undefined {
  if (!text) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? (parsed as ProblemBody) : undefined;
  } catch {
    return undefined;
  }
}

export function asReadError(error: unknown): FactoryReadError {
  if (error instanceof FactoryReadError) return error;
  if (error instanceof WriteCommandError && error.code === "INVALID_REQUEST") {
    return new FactoryReadError("invalid_request", error.message);
  }
  if (isAbortError(error)) {
    return new FactoryReadError("timeout", "The HTTP request exceeded its time budget");
  }
  const message = error instanceof Error ? error.message : String(error);
  return new FactoryReadError("command_failed", message);
}

export function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === "AbortError"
  );
}

export function requireIssueId(id: string): string {
  if (!ISSUE_ID_PATTERN.test(id)) {
    throw new FactoryReadError("invalid_request", `Invalid issue ID: ${id}`);
  }
  return id;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
