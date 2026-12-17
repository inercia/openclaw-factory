import { captureScope, decide } from "../../shared/scheduler.ts";
import { parseScanReport } from "../scheduler/scheduler-last-scan.ts";
import type { FactoryViewerCaller } from "./contracts.ts";
import {
  WRITE_SCOPE,
  METHODS,
  hasWriteScope,
  ViewerFailure,
  publicFailure,
  fail,
  assertAllowed,
  subscriberOf,
  readParams,
  assertKeys,
  readIssueId,
  mapWriteFailure,
} from "./rpc.ts";
import type { ReadContext, WriteContext } from "./context.ts";

function publicSchedulerLifecycleError(error: unknown): unknown {
  if (error instanceof Error &&
      /the factory scheduler service (?:is (?:still starting|not started)|did not start within)/i.test(error.message)) {
    return new ViewerFailure("UNAVAILABLE", error.message);
  }
  return error;
}

export function registerSchedulerOrders(context: ReadContext): void {
  const { options, register, schemaVersion, authorizer, requireWorkspace } = context;
  const { snapshots } = options;

  register(METHODS.schedulerOrders, async (params, caller) => {
    assertKeys(params, ["workspaceId", "capacity", "boardFilter"]);
    const workspaceId = await requireWorkspace(params, caller);
    const capacity = Number(params.capacity);
    if (!Number.isFinite(capacity) || capacity < 0 || capacity > 32) {
      throw new ViewerFailure("INVALID_REQUEST", "capacity must be 0..32");
    }
    if (typeof params.boardFilter !== "string") {
      throw new ViewerFailure("INVALID_REQUEST", "boardFilter must be a string");
    }
    const view = await snapshots.read(workspaceId, subscriberOf(caller));
    await assertAllowed(authorizer, caller, workspaceId);
    // The coordinator decides; this read only reports what it would launch now.
    const rows = [
      ...view.unfiled.map((row) => ({ row, boardId: undefined as string | undefined })),
      ...view.boards.flatMap((board) =>
        board.columns.flatMap((column) =>
          column.issues.map((row) => ({ row, boardId: board.key })),
        ),
      ),
    ];
    const cards = rows.map(({ row, boardId }) => ({
      id: row.id,
      status: row.status,
      priority: row.priority,
      createdAt: Date.parse(row.createdAt) || 0,
      ...(row.closedAt ? { closedAt: Date.parse(row.closedAt) || 0 } : {}),
      ...(row.dependencies?.length ? { dependencies: row.dependencies } : {}),
      ...(row.issueType ? { type: row.issueType } : {}),
      ...(boardId ? { boardId } : {}),
      ...(row.parentId ? { parentId: row.parentId } : {}),
      ...(row.sessionKey ? { managedSessionKey: row.sessionKey } : {}),
      ...(row.assignee ? { assignee: row.assignee } : {}),
      ...(row.manualOnly === true ? { manualOnly: true } : {}),
      ...(row.repository ? { repository: row.repository } : {}),
      ...(row.worktreeMode ? { worktreeMode: row.worktreeMode } : {}),
    }));
    const managed = cards.filter((card) => card.managedSessionKey).map((card) => card.id);
    // A stale or failed snapshot has no trustworthy ready set: pass it as
    // unreadable so `decide` reports the problem instead of widening the gate.
    const readyIds = view.health === "ok" && view.source === "live" ? view.readyIds : undefined;
    return {
      schemaVersion,
      workspaceId,
      ...decide({
        state: "playing",
        scope: captureScope(params.boardFilter),
        config: { capacity },
        cards,
        running: managed,
        worktreePolicy: options.sessions?.worktree ?? "off",
        now: Date.now(),
        ...(readyIds ? { readyIds } : {}),
        ...(view.health !== "ok"
          ? { readyError: "the board snapshot is not fresh" }
          : view.readyError
            ? { readyError: view.readyError.message }
            : {}),
      }),
    };
  });
}

export function registerSchedulerControl(context: ReadContext, registered: string[]): void {
  const { options, register, schemaVersion, authorizer, requestCaller, requireWorkspace } = context;
  const { api } = options;

  // Authoritative scheduler state is shared by every client: a tab navigates,
  // reloads or closes, the service keeps the intent and the captured scope.
  if (options.scheduler?.enabled === true && options.schedulerControl) {
    const control = options.schedulerControl;

    register(METHODS.schedulerStatus, async (params, caller) => {
      assertKeys(params, ["workspaceId"]);
      const workspaceId = await requireWorkspace(params, caller);
      await assertAllowed(authorizer, caller, workspaceId);
      return { schemaVersion, workspaceId, scheduler: control.status() };
    });

    const registerControl = (
      method: string,
      handler: (params: Record<string, unknown>, caller: FactoryViewerCaller) => Promise<unknown>,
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
            const payload = await handler(params, caller);
            request.respond(true, payload);
          } catch (error) {
            const failure = publicFailure(publicSchedulerLifecycleError(error));
            fail(request, failure.code, failure.message);
          }
        },
        { scope: WRITE_SCOPE },
      );
      registered.push(method);
    };

    registerControl(METHODS.schedulerStart, async (params, caller) => {
      assertKeys(params, ["workspaceId", "boardFilter"]);
      const workspaceId = await requireWorkspace(params, caller);
      await assertAllowed(authorizer, caller, workspaceId);
      if (typeof params.boardFilter !== "string") {
        throw new ViewerFailure("INVALID_REQUEST", "boardFilter must be a string");
      }
      const scheduler = await control.start({ workspaceId, boardFilter: params.boardFilter });
      return { schemaVersion, workspaceId, scheduler };
    });

    registerControl(METHODS.schedulerPause, async (params, caller) => {
      assertKeys(params, ["workspaceId"]);
      const workspaceId = await requireWorkspace(params, caller);
      await assertAllowed(authorizer, caller, workspaceId);
      const scheduler = await control.pause();
      return { schemaVersion, workspaceId, scheduler };
    });

    // Strictly read-only: the focus refresh reads current health without
    // declaring, repairing or re-enabling the job.
    if (control.checkAutomation) {
      register(METHODS.schedulerAutomationCheck, async (params, caller) => {
        assertKeys(params, ["workspaceId"]);
        const workspaceId = await requireWorkspace(params, caller);
        await assertAllowed(authorizer, caller, workspaceId);
        let automation;
        try {
          automation = await control.checkAutomation!();
        } catch (error) {
          throw publicSchedulerLifecycleError(error);
        }
        return { schemaVersion, workspaceId, automation };
      });
      registered.push(METHODS.schedulerAutomationCheck);
    }

    registerControl(METHODS.schedulerScanReport, async (params, caller) => {
      assertKeys(params, [
        "workspaceId",
        "launched",
        "failed",
        "skipped",
        "pending",
        "availableSlots",
        "tracked",
        "snapshot",
      ]);
      const workspaceId = await requireWorkspace(params, caller);
      await assertAllowed(authorizer, caller, workspaceId);
      let report;
      try {
        report = parseScanReport(params);
      } catch (error) {
        throw new ViewerFailure("INVALID_REQUEST", error instanceof Error ? error.message : "invalid scan report");
      }
      const scheduler = await control.reportScan(report);
      return { schemaVersion, workspaceId, scheduler };
    });

    registerControl(METHODS.schedulerLaunchConfirm, async (params, caller) => {
      assertKeys(params, ["id", "workspaceId", "ticketId", "title", "reason", "sessionKey", "schedulerToken"]);
      const workspaceId = await requireWorkspace(params, caller);
      await assertAllowed(authorizer, caller, workspaceId);
      const stringValue = (key: string): string => {
        const value = params[key];
        if (typeof value !== "string") throw new ViewerFailure("INVALID_REQUEST", `${key} must be a string`);
        return value;
      };
      const scheduler = await control.confirmLaunch({
        id: stringValue("id"),
        workspaceId,
        ticketId: stringValue("ticketId"),
        title: stringValue("title"),
        ...(typeof params.reason === "string" && params.reason ? { reason: params.reason } : {}),
        sessionKey: stringValue("sessionKey"),
        schedulerToken: stringValue("schedulerToken"),
      });
      return { schemaVersion, workspaceId, scheduler };
    });
  }
}

export function registerSchedulerWrite(context: WriteContext): void {
  const { registerWrite, schemaVersion, authorizer, requireWritableWorkspace, writer } = context;

  registerWrite(METHODS.writeScheduler, async (params, caller) => {
    assertKeys(params, ["workspaceId", "issueId", "token"]);
    const workspaceId = await requireWritableWorkspace(params, caller);
    if (typeof params.token !== "string") {
      throw new ViewerFailure("INVALID_REQUEST", "token must be a string");
    }
    const result = await writer.write(workspaceId, {
      kind: "scheduler",
      id: readIssueId(params, "issueId"),
      token: params.token,
    });
    await assertAllowed(authorizer, caller, workspaceId);
    if (!result.ok) mapWriteFailure(result.error);
    return { schemaVersion, workspaceId, owned: params.token !== "" };
  });
}
