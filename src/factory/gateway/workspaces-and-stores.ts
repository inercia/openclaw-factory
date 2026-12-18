import { basename } from "node:path";
import { PROMPT_TEMPLATE_KEYS, type PromptTemplateKey } from "../../shared/dashboard-prompt-keys.ts";
import type { StoreMetadataPatch } from "../store/store-metadata.ts";
import { WorkspaceError, type WorkspaceDisplay } from "../store/workspaces.ts";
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
  readWorkspaceId,
  isRecord,
  mapWriteFailure,
} from "./rpc.ts";
import type { ReadContext, WriteContext } from "./context.ts";
import type { DeliveryState } from "./delivery-state.ts";

function publicStoreVerificationError(code: string): string {
  const messages: Readonly<Record<string, string>> = {
    invalid_store_payload: "The configured store could not be verified; repair it, then refresh.",
    missing_executable: "The configured bd executable is unavailable.",
    not_a_directory: "The configured store root is not a directory.",
    store_locked: "The configured store is busy; retry after the active operation finishes.",
    store_not_embedded: "The configured store is not in supported server mode.",
    store_redirected: "The configured store is redirected and cannot be used safely.",
    store_worktree: "The configured store is a worktree and cannot be used by Factory.",
    timeout: "The configured store did not answer in time; repair it or retry.",
    version_mismatch: "The configured store is using an unsupported bd version.",
  };
  return messages[code] ?? "The configured store is unavailable; repair it, then refresh.";
}

export function registerWorkspaceList(context: ReadContext, delivery: DeliveryState): void {
  const { options, register, authorizer, schemaVersion, writableWorkspace } = context;
  const { registry, snapshots } = options;
  const { readReviewAgentCapability } = delivery;

  register(METHODS.workspaces, async (params, caller) => {
    assertKeys(params, []);
    await options.refreshDiscovery?.();
    const discovery = options.discovery?.();
    const allowed = new Set(await authorizer.allowedWorkspaces(caller));
    // A store names itself; until the store's metadata is read (ob-gqo.1), the
    // directory name is the honest fallback. Only the basename travels: the
    // host path stays server-side.
    const workspaces = await Promise.all(
      registry
        .ids()
        .filter((workspaceId) => allowed.has(workspaceId))
        .map(async (workspaceId) => {
          const descriptor = registry.resolve(workspaceId);
          let display: Partial<WorkspaceDisplay> = descriptor.display ?? {};
          if (options.stores) {
            try {
              display = (await options.stores.display(workspaceId)) ?? display;
            } catch {
              // A metadata read that fails must not hide the store itself.
            }
          }
          let linkPrefix: string | undefined;
          let availabilityError:
            | { readonly code: string; readonly message: string }
            | undefined;
          try {
            const verified = await registry.verify(workspaceId, options.repository);
            const candidate = verified.identity.databaseName?.trim();
            if (candidate && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(candidate)) {
              linkPrefix = candidate;
            }
          } catch (error) {
            // Prefix detection is only a prefilter. An unverified prefix must not leak.
            const code = error instanceof WorkspaceError ? error.code : "invalid_store_payload";
            availabilityError = {
              code,
              message: publicStoreVerificationError(code),
            };
          }
          const name = display.name?.trim() || basename(descriptor.root);
          const columns = {
            hideEmpty:
              display.columns?.hideEmpty ??
              options.columns?.hidePinnedAndHookedWhenEmpty !== false,
            autoCollapseEmpty:
              display.columns?.autoCollapseEmpty ??
              options.columns?.autoCollapseEmpty === true,
          };
          let dashboard: Record<string, unknown> | undefined;
          if (options.dashboard) {
            try {
              const resolved = await options.dashboard.read(workspaceId);
              // Only a store override changes the payload; without one the
              // message stays exactly as it was before this feature.
              if (Object.values(resolved.sources).includes("store")) {
                dashboard = {
                  ...(resolved.prompts ? { prompts: resolved.prompts } : {}),
                  ...(resolved.sessions ? { sessions: resolved.sessions } : {}),
                  ...(resolved.schedulerCapacity !== undefined
                    ? { schedulerCapacity: resolved.schedulerCapacity }
                    : {}),
                  sources: resolved.sources,
                  ...(resolved.diagnostics.length ? { diagnostics: resolved.diagnostics } : {}),
                };
              }
            } catch {
              // A failing settings read must not hide the store itself.
            }
          }
          return {
            id: workspaceId,
            name,
            availability: availabilityError ? "unavailable" : "available",
            ...(availabilityError ? { availabilityError } : {}),
            ...(linkPrefix ? { linkPrefix } : {}),
            ...(descriptor.shape ? { shape: descriptor.shape } : {}),
            icon: display.icon?.trim() || "layers",
            ...(display.description?.trim() ? { description: display.description.trim() } : {}),
            columns,
            ...(display.overrides ? { overrides: display.overrides } : {}),
            ...(display.diagnostics?.length ? { diagnostics: display.diagnostics } : {}),
            ...(dashboard ? { dashboard } : {}),
          };
        }),
    );
    // "Enabled" must mean "some workspace in this payload can actually be
    // written": enabled with an empty workspace list registers the methods but
    // refuses every call, which would render controls that cannot work.
    const anyWritable = workspaces.some((entry) => writableWorkspace(entry.id));
    const reviewAgent = await readReviewAgentCapability();

    return {
      schemaVersion,
      workspaces,
      writes: {
        enabled: anyWritable,
        allowDelete: anyWritable && Boolean(options.writes?.allowDelete),
        // Creation ships with the write surface itself (ob-tj6.11).
        create: anyWritable,
        repairAssignees: anyWritable && options.writes?.repairAssignees === true && Boolean(options.repair),
      },
      prompts: {
        // Effective text: the operator's override, or nothing so the UI keeps its default.
        ...Object.fromEntries(
          PROMPT_TEMPLATE_KEYS.flatMap((key) =>
            options.prompts?.[key] ? [[key, options.prompts[key]]] : [],
          ),
        ) as Partial<Record<PromptTemplateKey, string>>,
        ...(options.prompts?.actions ? { actions: options.prompts.actions } : {}),
      },
      sessions: {
        // Absent when ungrouped: the client must not have to guess a default.
        ...(options.sessions?.group ? { group: options.sessions.group } : {}),
        // On by default: a manual Start shows the work it started. The page
        // falls back to a confirmation when the host cannot open sessions.
        openAfterStart: options.sessions?.openAfterStart !== false,
        // Off by default: a managed checkout is opt-in, and a ticket that names
        // its own worktree is honoured regardless of this policy.
        worktree: {
          mode: options.sessions?.worktree ?? "off",
          ...(options.sessions?.worktreeBaseRef
            ? { baseRef: options.sessions.worktreeBaseRef }
            : {}),
          ...(options.sessions?.worktreeName
            ? { name: options.sessions.worktreeName }
            : {}),
        },
      },
      // Off unless configured: the scheduler launches sessions by itself.
      scheduler: {
        enabled: options.scheduler?.enabled === true,
        capacity: options.scheduler?.capacity ?? 2,
        pollIntervalMs: options.scheduler?.pollIntervalMs ?? 30_000,
      },
      ...(options.storeBootstrap ? { bootstrap: { available: true } } : {}),
      snapshot: {
        pollIntervalMs: snapshots.pollIntervalMs ?? 30_000,
      },
      columns: {
        // Default on: two empty statuses cost horizontal space for nothing.
        hidePinnedAndHookedWhenEmpty:
          options.columns?.hidePinnedAndHookedWhenEmpty !== false,
        // Default off: folding columns changes the board's shape.
        autoCollapseEmpty: options.columns?.autoCollapseEmpty === true,
      },
      delivery: {
        requestReview: false,
        reviewDecision: false,
        reviewAgent,
        integration: anyWritable && Boolean(options.integrationCoordinator),
        evidence: false,
      },
      ...(discovery?.enabled ? { discovery } : {}),
    };
  });
}

export function registerStoreReadsAndAdoption(context: ReadContext): void {
  const { options, register, schemaVersion, authorizer, requestCaller, requireWorkspace } = context;
  const { api } = options;

  if (options.storeAdoption) {
    register(METHODS.storeCandidates, async (params) => {
      assertKeys(params, []);
      await options.refreshDiscovery?.();
      return { schemaVersion, candidates: options.storeAdoption!.list() };
    });

    const registerStoreDecision = (
      method: string,
      action: "adopt" | "ignore" | "forget",
    ): void => {
      api.registerGatewayMethod(
        method,
        async (request) => {
          try {
            const caller = requestCaller(request);
            if (!hasWriteScope(caller)) {
              fail(request, "FORBIDDEN", "operator.write is required");
              return;
            }
            const params = readParams(request.params);
            assertKeys(params, action === "forget"
              ? ["workspaceId"]
              : ["workspaceId", "fingerprint"]);
            const workspaceId = readWorkspaceId(params, "workspaceId");
            if (action === "forget") {
              await options.storeAdoption!.forget({ workspaceId });
              request.respond(true, { schemaVersion, workspaceId });
              return;
            }
            if (typeof params.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(params.fingerprint)) {
              throw new ViewerFailure("INVALID_REQUEST", "fingerprint must be a SHA-256 value");
            }
            const candidate = action === "adopt"
              ? await options.storeAdoption!.adopt({ workspaceId, fingerprint: params.fingerprint })
              : await options.storeAdoption!.ignore({ workspaceId, fingerprint: params.fingerprint });
            request.respond(true, { schemaVersion, candidate });
          } catch (error) {
            const failure = publicFailure(error);
            fail(request, failure.code, failure.message);
          }
        },
        { scope: WRITE_SCOPE },
      );
    };
    registerStoreDecision(METHODS.storeAdopt, "adopt");
    registerStoreDecision(METHODS.storeIgnore, "ignore");
    registerStoreDecision(METHODS.storeForget, "forget");
  }

  register(METHODS.repositories, async (params, caller) => {
    assertKeys(params, ["workspaceId", "refresh"]);
    const workspaceId = await requireWorkspace(params, caller);
    if (params.refresh !== undefined && typeof params.refresh !== "boolean") {
      throw new ViewerFailure("INVALID_REQUEST", "refresh must be a boolean");
    }
    if (!options.listRepositories) {
      throw new ViewerFailure("UNAVAILABLE", "Repository discovery is unavailable on this host");
    }
    const result = await options.listRepositories({
      workspaceId,
      refresh: params.refresh === true,
    });
    await assertAllowed(authorizer, caller, workspaceId);
    return { schemaVersion, workspaceId, ...result };
  });
}

export function registerStoreWrites(context: WriteContext): void {
  const { options, registerWrite, schemaVersion, authorizer, requireWritableWorkspace } = context;

  registerWrite(METHODS.writeStore, async (params, caller) => {
    assertKeys(params, ["workspaceId", "patch"]);
    const workspaceId = await requireWritableWorkspace(params, caller);
    if (!isRecord(params.patch)) {
      throw new ViewerFailure("INVALID_REQUEST", "patch must be an object");
    }
    const patch = params.patch;
    const allowed = new Set(["name", "icon", "description", "columns"]);
    for (const key of Object.keys(patch)) {
      if (!allowed.has(key)) {
        throw new ViewerFailure("INVALID_REQUEST", `patch.${key} is not editable`);
      }
    }
    if (!options.stores?.update) {
      throw new ViewerFailure("UNAVAILABLE", "Store metadata is unavailable");
    }
    await assertAllowed(authorizer, caller, workspaceId);
    try {
      const display = await options.stores.update(workspaceId, patch as StoreMetadataPatch);
      await assertAllowed(authorizer, caller, workspaceId);
      return { schemaVersion, workspaceId, display };
    } catch (error) {
      if (error && typeof error === "object" && "code" in error) {
        mapWriteFailure(error as { code: string; message: string });
      }
      throw error;
    }
  });
}
