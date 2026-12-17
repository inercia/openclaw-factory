import type { DashboardSettingsPatch } from "../store/dashboard-settings.ts";
import { METHODS, ViewerFailure, assertAllowed, assertKeys, isRecord, mapWriteFailure } from "./rpc.ts";
import type { WriteContext } from "./context.ts";

export function registerDashboardSettings(context: WriteContext, registered: string[]): void {
  const {
    options,
    registerWrite,
    schemaVersion,
    authorizer,
    requireWritableWorkspace,
    register,
    requireWorkspace,
  } = context;

  if (options.dashboard) {
    register(METHODS.dashboardSettings, async (params, caller) => {
      assertKeys(params, ["workspaceId"]);
      const workspaceId = await requireWorkspace(params, caller);
      await assertAllowed(authorizer, caller, workspaceId);
      const resolved = await options.dashboard!.read(workspaceId);
      await assertAllowed(authorizer, caller, workspaceId);
      return { schemaVersion, workspaceId, ...resolved };
    });
    registered.push(METHODS.dashboardSettings);
  }

  if (options.dashboard?.update) {
    registerWrite(METHODS.writeDashboardSettings, async (params, caller) => {
      assertKeys(params, ["workspaceId", "patch"]);
      const workspaceId = await requireWritableWorkspace(params, caller);
      if (!isRecord(params.patch)) {
        throw new ViewerFailure("INVALID_REQUEST", "patch must be an object");
      }
      const allowed = new Set(["prompts", "sessions", "scheduler"]);
      for (const key of Object.keys(params.patch)) {
        if (!allowed.has(key)) {
          throw new ViewerFailure("INVALID_REQUEST", `patch.${key} is not editable`);
        }
      }
      await assertAllowed(authorizer, caller, workspaceId);
      try {
        const resolved = await options.dashboard!.update!(
          workspaceId,
          params.patch as DashboardSettingsPatch,
        );
        await assertAllowed(authorizer, caller, workspaceId);
        return { schemaVersion, workspaceId, ...resolved };
      } catch (error) {
        if (error && typeof error === "object" && "code" in error) {
          mapWriteFailure(error as { code: string; message: string });
        }
        throw error;
      }
    });
  }
}
