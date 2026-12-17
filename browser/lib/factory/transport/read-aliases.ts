import { WritesNotEnabledError, toListResult } from "../adapter.ts";
import { ALL_STORES_WORKSPACE_ID, isAllStoresWorkspace, qualifyStoreId } from "../../store-identity.ts";

import { READ_ALIASES, sourceOverrideOf, deliverySourceCandidates } from "./helpers.ts";
import type { TransportContext } from "./snapshot-coordinator.ts";

export function createReadAliases(context: TransportContext) {
  const {
    call,
    resolveWorkspace,
    capabilitiesOf,
    snapshot,
    forgetSnapshot,
    deliveryRead,
    issueTarget,
    qualifyIssuePayload,
    requireId,
  } = context;
  return async (method: string, params?: unknown): Promise<unknown> => {
    switch (method) {
      case READ_ALIASES.list: {
        const input = (params ?? {}) as {
          refresh?: unknown;
          sinceRevision?: unknown;
        };
        if (input.refresh === true) {
          // Manual refresh is the person asking the store, not the poll cache.
          // Re-read bd first so the list below cannot hand back a snapshot
          // captured before an assignment made outside this board (ob-3i5.66).
          const workspaceId = await resolveWorkspace();
          if (isAllStoresWorkspace(workspaceId)) {
            await snapshot(true);
          } else {
            await call("factory.viewer.snapshot.refresh", { workspaceId });
          }
          forgetSnapshot();
        }
        // A canonical revision guard means a caller already holds this board
        // and observed a change boundary. Bypass the client TTL so a pushed
        // store update cannot be hidden for up to 15 seconds.
        const current = await snapshot(Boolean(input.sinceRevision));
        const result = toListResult(current);
        const hide = (await capabilitiesOf()).columns?.hidePinnedAndHookedWhenEmpty !== false;
        if (!hide) return result;
        // Pinned and Hooked are real statuses but usually empty; the gateway
        // decides whether they earn a column, and columns and tabs both read
        // this list.
        const occupied = new Set(
          current.boards.flatMap((board) => board.columns.map((column) => column.status)),
        );
        const statuses = result.statuses.filter(
          (status) =>
            (status !== "pinned" && status !== "hooked") || occupied.has(status),
        );
        return { ...result, statuses };
      }
      case READ_ALIASES.get: {
        // One ticket, straight from the read surface; never a list scan.
        const issueId = (params as { issueId?: unknown } | undefined)?.issueId;
        if (typeof issueId !== "string" || !issueId) {
          throw Object.assign(new Error("issueId is required"), { code: "INVALID_REQUEST" });
        }
        const target = await issueTarget(issueId);
        return qualifyIssuePayload(
          await call("factory.viewer.issues.read", target),
          target.workspaceId,
        );
      }
      case READ_ALIASES.comments: {
        const issueId = (params as { issueId?: unknown } | undefined)?.issueId;
        if (typeof issueId !== "string" || !issueId) {
          throw Object.assign(new Error("issueId is required"), { code: "INVALID_REQUEST" });
        }
        const target = await issueTarget(issueId);
        return call("factory.viewer.issues.comments", target);
      }
      case READ_ALIASES.children: {
        const issueId = (params as { issueId?: unknown } | undefined)?.issueId;
        if (typeof issueId !== "string" || !issueId) {
          throw Object.assign(new Error("issueId is required"), { code: "INVALID_REQUEST" });
        }
        const target = await issueTarget(issueId);
        const payload = await call("factory.viewer.issues.children", target);
        if (!isAllStoresWorkspace(context.workspace) || typeof payload !== "object" || payload === null) {
          return payload;
        }
        const record = payload as { children?: readonly Record<string, unknown>[] };
        return {
          ...record,
          workspaceId: ALL_STORES_WORKSPACE_ID,
          children: record.children?.map((child) => ({
            ...child,
            ...(typeof child.id === "string"
              ? { id: qualifyStoreId(target.workspaceId, child.id) }
              : {}),
          })) ?? [],
        };
      }
      case READ_ALIASES.assignCascadePlan: {
        // The confirmation an epic assignment shows before it writes; this
        // call never changes the store.
        const input = (params ?? {}) as {
          id?: unknown;
          agentId?: unknown;
          reassignExisting?: unknown;
        };
        const issueId = requireId(input.id);
        if (typeof input.agentId !== "string" || !input.agentId) {
          throw Object.assign(new Error("agentId is required"), { code: "INVALID_REQUEST" });
        }
        const target = await issueTarget(issueId);
        return call("factory.viewer.issues.assignCascadePlan", {
          workspaceId: target.workspaceId,
          issueId: target.issueId,
          assignee: input.agentId,
          ...(input.reassignExisting === true ? { reassignExisting: true } : {}),
        });
      }
      case READ_ALIASES.defaultBoard: {
        const current = await snapshot();
        return { id: current.boards[0]?.key ?? "unfiled" };
      }
      case READ_ALIASES.refreshDiagnostics: {
        // Diagnostics come with the snapshot; the extra round trip is a no-op.
        const current = await snapshot(true);
        return { generation: current.generation };
      }
      case READ_ALIASES.integrationPreview: {
        const viewIssueId = requireId((params as { id?: unknown } | undefined)?.id);
        const target = await issueTarget(viewIssueId);
        const sourceOverride = sourceOverrideOf(params);
        // An operator-selected source is a distinct read: never answer it from
        // the cached primary-session result, which may be DELIVERY_BLOCKED.
        if (sourceOverride) {
          return call("factory.viewer.delivery.integration.preview", { ...target, sourceOverride });
        }
        const key = `${target.workspaceId}\u0000${target.issueId}\u0000preview`;
        return deliveryRead(key, () => call("factory.viewer.delivery.integration.preview", target));
      }
      case READ_ALIASES.deliveryStatus: {
        const viewIssueId = requireId((params as { id?: unknown } | undefined)?.id);
        const target = await issueTarget(viewIssueId);
        const sourceOverride = sourceOverrideOf(params);
        if (sourceOverride) {
          return call("factory.viewer.delivery.status", { ...target, sourceOverride });
        }
        const key = `${target.workspaceId}\u0000${target.issueId}\u0000status`;
        return deliveryRead(key, () => call("factory.viewer.delivery.status", target));
      }
      case READ_ALIASES.deliveryRequirements: {
        const viewIssueId = requireId((params as { id?: unknown } | undefined)?.id);
        const target = await issueTarget(viewIssueId);
        // Overrides and board defaults can change without this tab noticing a
        // ticket write (a board default lives on the epic), so this read is
        // never served from the delivery cache.
        return call("factory.viewer.delivery.requirements", target);
      }
      case READ_ALIASES.deliveryRequirementsBulk: {
        const input = (params ?? {}) as { ids?: unknown };
        if (!Array.isArray(input.ids)) {
          throw Object.assign(new Error("ids must be an array"), { code: "INVALID_REQUEST" });
        }
        // One bulk read per store: an aggregate board names tickets from
        // several stores, and each store answers from its own snapshot.
        const selectedWorkspace = await resolveWorkspace();
        const groups = new Map<string, { issueId: string; viewId: string }[]>();
        for (const candidate of input.ids) {
          if (typeof candidate !== "string") continue;
          const target = await issueTarget(candidate);
          const group = groups.get(target.workspaceId) ?? [];
          group.push({ issueId: target.issueId, viewId: candidate });
          groups.set(target.workspaceId, group);
        }
        const byIssueId: Record<string, unknown> = {};
        const missing: string[] = [];
        for (const [workspaceId, group] of groups) {
          const payload = (await call("factory.viewer.delivery.requirements.bulk", {
            workspaceId,
            issueIds: group.map((entry) => entry.issueId),
          })) as { byIssueId?: Record<string, unknown> } | undefined;
          const entries = payload?.byIssueId ?? {};
          for (const entry of group) {
            const value = entries[entry.issueId];
            if (value === undefined) {
              missing.push(entry.viewId);
              continue;
            }
            // The board looks requirements up by the id it rendered.
            byIssueId[entry.viewId] = {
              ...(value as Record<string, unknown>),
              issueId: entry.viewId,
            };
          }
        }
        return {
          schemaVersion: 1,
          workspaceId: selectedWorkspace,
          byIssueId,
          ...(missing.length > 0 ? { missing: missing.sort() } : {}),
        };
      }
      case READ_ALIASES.sourceCandidates: {
        const viewIssueId = requireId((params as { id?: unknown } | undefined)?.id);
        const target = await issueTarget(viewIssueId);
        // Never cached: a recovery candidate set is a live claim about which
        // checkouts exist, and the operator acts on exactly what is shown.
        const raw = await call("factory.viewer.delivery.sourceCandidates", target);
        return deliverySourceCandidates(raw);
      }
      default: throw new WritesNotEnabledError(method);
    }
  };
}
