import { parseWorktreeBaseRef, parseWorktreeBranch, parseWorktreePath } from "../store/decode.ts";
import type { ManagedWorktreePreflight } from "../scheduler/worktree.ts";
import {
  WRITE_SCOPE,
  METHODS,
  hasWriteScope,
  ViewerFailure,
  publicFailure,
  fail,
  assertAllowed,
  readParams,
  assertKeys,
} from "./rpc.ts";
import type { ReadContext } from "./context.ts";

export function registerWorktreeRead(context: ReadContext): void {
  const { options, register, schemaVersion, authorizer, requireWorkspace } = context;
  const { registry, repository } = options;

  register(METHODS.worktrees, async (params, caller) => {
    // Never accept a generic `path`: that key is reserved for store control.
    assertKeys(params, ["workspaceId", "worktree", "branch", "baseRef", "repository"]);
    const workspaceId = await requireWorkspace(params, caller);
    const rawPath = params.worktree;
    if (typeof rawPath !== "string" || !rawPath) {
      throw new ViewerFailure("INVALID_REQUEST", "worktree is required");
    }
    const path = parseWorktreePath(rawPath);
    if (path.problem || !path.path) {
      throw new ViewerFailure("INVALID_REQUEST", path.problem ?? "worktree is required");
    }
    const branch = parseWorktreeBranch(params.branch);
    if (branch.problem) {
      throw new ViewerFailure("INVALID_REQUEST", branch.problem);
    }
    const baseRef = parseWorktreeBaseRef(params.baseRef);
    if (baseRef.problem) {
      throw new ViewerFailure("INVALID_REQUEST", baseRef.problem);
    }
    const descriptor = registry.resolve(workspaceId);
    let root = descriptor.root;
    if (typeof params.repository === "string" && params.repository) {
      try {
        root = await (
          options.validateRepositoryPath ?? ((path) => repository.validateRepositoryPath(path))
        )(params.repository);
      } catch (error) {
        throw new ViewerFailure("INVALID_REPOSITORY", error instanceof Error ? error.message : "Invalid repository");
      }
    }
    const inspect = options.inspectWorktree ?? ((input) => repository.inspectWorktree(input));
    const result = await inspect({
      root,
      path: path.path,
      ...(branch.branch ? { branch: branch.branch } : {}),
      ...(baseRef.baseRef ? { baseRef: baseRef.baseRef } : {}),
    });
    await assertAllowed(authorizer, caller, workspaceId);
    return {
      schemaVersion,
      workspaceId,
      path: path.path,
      ok: result.ok,
      ...(result.reason ? { reason: result.reason } : {}),
      ...(result.detail ? { detail: result.detail } : {}),
      ...(result.branch ? { branch: result.branch } : {}),
      ...(result.currentBranch ? { currentBranch: result.currentBranch } : {}),
      ...(typeof result.dirty === "boolean" ? { dirty: result.dirty } : {}),
      ...(typeof result.ahead === "number" ? { ahead: result.ahead } : {}),
    };
  });
}

export function registerWorktreeWrites(context: ReadContext, registered: string[], writable: (workspaceId: string) => boolean): void {
  const { options, schemaVersion, authorizer, requestCaller, requireWorkspace } = context;
  const { api, registry, repository } = options;

  api.registerGatewayMethod(
    METHODS.worktreeSource,
    async (request) => {
      try {
        const caller = requestCaller(request);
        if (!hasWriteScope(caller)) {
          fail(request, "FORBIDDEN", "operator.write is required");
          return;
        }
        const params = readParams(request.params);
        assertKeys(params, ["workspaceId", "repository"]);
        const workspaceId = await requireWorkspace(params, caller);
        if (!writable(workspaceId)) {
          throw new ViewerFailure("FORBIDDEN", "Writes are not enabled for this workspace");
        }
        let root: string;
        try {
          if (typeof params.repository === "string" && params.repository) {
            root = await (
              options.validateRepositoryPath ?? ((path) => repository.validateRepositoryPath(path))
            )(params.repository);
          } else {
            const resolver = options.resolveWorktreeSourceRoot ?? ((root) => repository.resolveWorktreeSourceRoot(root));
            root = await resolver(registry.resolve(workspaceId).root);
          }
        } catch {
          throw new ViewerFailure(
            "WORKSPACE_NOT_GIT",
            `Workspace "${workspaceId}" is not inside a Git repository, so a managed worktree cannot be started.`,
          );
        }
        await assertAllowed(authorizer, caller, workspaceId);
        request.respond(true, { schemaVersion, workspaceId, cwd: root });
      } catch (error) {
        const failure = publicFailure(error);
        fail(request, failure.code, failure.message);
      }
    },
    { scope: WRITE_SCOPE },
  );
  registered.push(METHODS.worktreeSource);

  api.registerGatewayMethod(
    METHODS.worktreePreflight,
    async (request) => {
      try {
        const caller = requestCaller(request);
        if (!hasWriteScope(caller)) {
          fail(request, "FORBIDDEN", "operator.write is required");
          return;
        }
        const params = readParams(request.params);
        assertKeys(params, ["workspaceId", "name", "baseRef", "repository"]);
        const workspaceId = await requireWorkspace(params, caller);
        if (!writable(workspaceId)) {
          throw new ViewerFailure("FORBIDDEN", "Writes are not enabled for this workspace");
        }
        if (typeof params.name !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(params.name)) {
          throw new ViewerFailure("INVALID_REQUEST", "name must be a managed worktree name");
        }
        if (
          params.baseRef !== undefined &&
          (typeof params.baseRef !== "string" || !params.baseRef || params.baseRef.startsWith("-"))
        ) {
          throw new ViewerFailure("INVALID_REQUEST", "baseRef must be a ref name");
        }
        await assertAllowed(authorizer, caller, workspaceId);
        let result: ManagedWorktreePreflight;
        try {
          const root =
            typeof params.repository === "string" && params.repository
              ? await (
                  options.validateRepositoryPath ?? ((path) => repository.validateRepositoryPath(path))
                )(params.repository)
              : await (
                  options.resolveWorktreeSourceRoot ??
                    ((root) => repository.resolveWorktreeSourceRoot(root))
                )(
                  registry.resolve(workspaceId).root,
                );
          result = await (options.preflightManagedWorktree ?? ((input) => repository.preflightManagedWorktree(input)))({
            root,
            name: params.name,
            ...(typeof params.baseRef === "string" ? { baseRef: params.baseRef } : {}),
          });
        } catch {
          throw new ViewerFailure(
            "WORKSPACE_NOT_GIT",
            `Workspace "${workspaceId}" is not inside a usable Git repository, so a managed worktree cannot be checked.`,
          );
        }
        request.respond(true, { schemaVersion, workspaceId, ...result });
      } catch (error) {
        const failure = publicFailure(error);
        fail(request, failure.code, failure.message);
      }
    },
    { scope: WRITE_SCOPE },
  );
  registered.push(METHODS.worktreePreflight);
}
