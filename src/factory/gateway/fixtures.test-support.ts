import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach } from "vitest";
import {
  registerFactoryViewerGateway,
  type FactoryViewerAuthorizer,
  type FactoryViewerGatewayHost,
  type FactoryViewerRequest,
} from "./register.ts";
import { FactoryReadError, type FactoryReadRequest, type FactoryReadResult } from "../store/runner.ts";
import { FactorySnapshotService } from "../store/snapshots.ts";
import { repositoryFor } from "../test-support/repository.ts";
import { WorkspaceRegistry, type FactoryStoreReader } from "../store/workspaces.ts";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "bd-1.3.4");
export const LIST = JSON.parse(readFileSync(join(FIXTURES, "list.json"), "utf8")) as unknown;
export const DETAIL = JSON.parse(readFileSync(join(FIXTURES, "show-child.json"), "utf8")) as unknown;

export let scratch: string;

export function makeRoot(name: string): { root: string; ticketsDir: string } {
  const root = join(scratch, name);
  const ticketsDir = join(root, ".beads");
  mkdirSync(ticketsDir, { recursive: true });
  return { root, ticketsDir };
}

class StubReader implements FactoryStoreReader {
  readonly listCalls: string[] = [];
  readonly ticketsDirs = new Map<string, string>();
  readonly projectIds = new Map<string, string>();
  listImpl: (workspaceId: string) => unknown = () => LIST;
  readyImpl: (workspaceId: string) => unknown = () => LIST;
  /** Show payload returned for the issues.read detail read. */
  showImpl: () => unknown = () => DETAIL;
  /** Per-id show payload, when a test needs the ancestry walk to see a store. */
  showFor?: (id: string) => unknown;
  /** Epic breakdown returned for the issues.read children read. */
  childrenImpl: (workspaceId: string, issueId: string) => unknown = () => [];
  commentsImpl: () => unknown = () => [];
  nextCommentsError: string | undefined;
  /** Fail the children read instead of answering, to observe the error path. */
  childrenError: string | null = null;
  /** Flat `bd config list` map returned for the delivery policy read. */
  configImpl: () => Record<string, string> | Promise<Record<string, string>> = () => ({});
  configCalls = 0;
  /** `bd show` reads; the bulk requirement read must not issue one per card. */
  showCalls = 0;
  configError: { code: string; message: string } | undefined;

  async read<T>(workspaceId: string, request: FactoryReadRequest): Promise<FactoryReadResult<T>> {
    const ok = (value: unknown): FactoryReadResult<T> => ({ ok: true, value: value as T, durationMs: 1 });
    const fail = (code: string, message: string): FactoryReadResult<T> => ({
      ok: false,
      error: new FactoryReadError(code as never, message),
      durationMs: 1,
    });
    const ticketsDir = this.ticketsDirs.get(workspaceId);
    if (!ticketsDir) return fail("unknown_workspace", "stub");
    const projectId = this.projectIds.get(workspaceId) ?? "abcdef01-1111-4111-8111-111111111111";

    if (request.command === "where") {
      return ok({
        path: ticketsDir,
        prefix: "fx",
        schema_version: 1,
      });
    }
    if (request.command === "context") {
      return ok({
        bd_version: "1.3.4",
        beads_dir: ticketsDir,
        dolt_mode: "server",
        is_redirected: false,
        is_worktree: false,
        project_id: projectId,
        schema_version: 1,
      });
    }
    if (request.command === "show") {
      this.showCalls += 1;
      return ok(this.showFor ? this.showFor(request.id) : this.showImpl());
    }
    if (request.command === "config") {
      this.configCalls += 1;
      return this.configError
        ? fail(this.configError.code, this.configError.message)
        : ok(await this.configImpl());
    }
    if (request.command === "comments") {
      const error = this.nextCommentsError;
      this.nextCommentsError = undefined;
      return error ? fail(error, "comments read refused") : ok(this.commentsImpl());
    }
    if (request.command === "children") {
      if (this.childrenError) return fail(this.childrenError, "children read refused");
      return ok(this.childrenImpl(workspaceId, request.id));
    }
    if (request.command === "ready") {
      try {
        return ok(await this.readyImpl(workspaceId));
      } catch (error) {
        return fail(error instanceof FactoryReadError ? error.code : "command_failed", String(error));
      }
    }
    this.listCalls.push(workspaceId);
    try {
      return ok(await this.listImpl(workspaceId));
    } catch (error) {
      return fail(error instanceof FactoryReadError ? error.code : "command_failed", String(error));
    }
  }
}

interface Registered {
  method: string;
  scope?: string;
  handler: (request: FactoryViewerRequest) => Promise<void> | void;
}

export function hostFor(): { host: FactoryViewerGatewayHost; registered: Registered[] } {
  const registered: Registered[] = [];
  return {
    registered,
    host: {
      registerGatewayMethod(method, handler, options) {
        registered.push({ method, scope: options?.scope, handler });
      },
    },
  };
}

export function call(
  registered: Registered[],
  method: string,
  params: unknown,
  scopes: string[] = ["operator.read"],
): Promise<{ ok: boolean; payload?: unknown; error?: { code: string; message: string } }> {
  const entry = registered.find((item) => item.method === method);
  if (!entry) throw new Error(`missing method ${method}`);
  return new Promise((resolve) => {
    const request: FactoryViewerRequest = {
      params,
      client: { connect: { scopes } },
      respond: (ok, payload, error) => resolve({ ok, payload, error }),
    };
    void entry.handler(request);
  });
}

export const scopeAuthorizer: FactoryViewerAuthorizer = {
  allowedWorkspaces: (caller) =>
    caller.scopes.filter((scope) => scope.startsWith("ws:")).map((scope) => scope.slice(3)),
};

export let dependencies: { reader: StubReader; registry: WorkspaceRegistry; snapshots: FactorySnapshotService };

export function resolution(
  sources: Record<string, string>,
  extra: Record<string, unknown> = {},
): never {
  return { ...extra, sources, diagnostics: [] } as never;
}

export function setup(
  overrides: Partial<Parameters<typeof registerFactoryViewerGateway>[0]> = {},
): { host: FactoryViewerGatewayHost; registered: Registered[] } {
  const { host, registered } = hostFor();
  registerFactoryViewerGateway({
    api: host,
    registry: dependencies.registry,
    snapshots: dependencies.snapshots,
    repository: repositoryFor(dependencies.reader),
    authorizer: scopeAuthorizer,
    ...overrides,
  });
  return { host, registered };
}

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "factory-gateway-"));
  const alpha = makeRoot("alpha");
  const beta = makeRoot("beta");
  const reader = new StubReader();
  reader.ticketsDirs.set("alpha", alpha.ticketsDir);
  reader.ticketsDirs.set("beta", beta.ticketsDir);
  reader.projectIds.set("alpha", "aaaaaaaa-1111-4111-8111-111111111111");
  reader.projectIds.set("beta", "bbbbbbbb-1111-4111-8111-111111111111");
  reader.listImpl = (workspaceId) => (workspaceId === "beta" ? [] : LIST);
  const registry = WorkspaceRegistry.create({
    executable: "bd",
    workspaces: { alpha: alpha.root, beta: beta.root },
  });
  dependencies = { reader, registry, snapshots: new FactorySnapshotService({ registry, reader }) };
});

afterEach(async () => {
  await dependencies.snapshots.stop();
});
