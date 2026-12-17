/** @jsxImportSource @solidjs/web */
import { createMemo, createSignal, Show } from "solid-js";
import { classifyAssignee } from "../../../src/shared/assignees.ts";
import type { RepairResult } from "../../../src/shared/assignee-repair.ts";
import type { FactoryCard } from "../../lib/workboard/types.ts";
import { factoryViewState, type FactoryProps } from "./view-helpers.tsx";
import {
  bulkStoreBoundaryError,
  localStoreId,
  workspaceForId,
} from "../../lib/store-identity.ts";

/** One confirmation and a bounded sequence of independent guarded repairs. */
export function AssigneeRepair(props: { factory: FactoryProps; cards: readonly FactoryCard[]; bulk?: boolean }) {
  const state = factoryViewState(() => props.factory);
  const [busy, setBusy] = createSignal(false);
  const [report, setReport] = createSignal("");
  const candidates = createMemo(() => {
    const ids = props.factory.agentsList?.agents.map((agent) => agent.id) ?? null;
    return props.cards.map((card) => ({ card, finding: classifyAssignee(card.agentId, ids) }))
      .filter(({ finding }) => finding.kind === "run-actor").slice(0, 100);
  });
  const run = async () => {
    if (busy() || !props.factory.canWrite || !props.factory.canRepairAssignees || !props.factory.requestGateway) return;
    const workspaceId = state().workspaceId;
    if (!workspaceId) { setReport("Repair unavailable: no workspace"); return; }
    const boundaryError = bulkStoreBoundaryError(
      candidates().map(({ card }) => card.id),
      workspaceId,
      state().stores,
    );
    if (boundaryError) {
      setReport(boundaryError);
      return;
    }
    // Capture exactly what confirmation displayed; a refresh cannot change a
    // pending operation's expected assignee or silently add a new bulk target.
    const observed = candidates().map(({ card, finding }) => ({
      displayId: card.id,
      issueId: localStoreId(card.id, workspaceId, state().stores),
      workspaceId: workspaceForId(card.id, workspaceId, state().stores),
      expectedAssignee: finding.raw,
      target: finding.matches.length === 1 ? finding.matches[0]! : "ambiguous (will not repair)",
    }));
    if (!observed.length || !window.confirm(
      "Repair detected assignees? Only idle, unclaimed factory can change.\n" +
      observed.map((entry) => entry.displayId + ": " + entry.expectedAssignee + " → " + entry.target).join("\n"),
    )) return;
    setBusy(true);
    const results: string[] = [];
    try {
      for (const entry of observed) {
        try {
          if (!entry.workspaceId) throw new Error("workspace unavailable");
          const payload = await props.factory.requestGateway("factory.write.issue.repairAssignee", {
            workspaceId: entry.workspaceId, issueId: entry.issueId, expectedAssignee: entry.expectedAssignee,
            confirmation: entry.issueId,
          }) as { result: RepairResult };
          results.push(entry.displayId + ": " + payload.result.status +
            (payload.result.message ? " — " + payload.result.message : ""));
        } catch {
          results.push(entry.displayId + ": unavailable (outcome unverified; not retried)");
        }
      }
      setReport(results.join("; "));
      props.factory.onRefresh?.();
    } finally {
      setBusy(false);
    }
  };
  return (
    <Show when={props.factory.canWrite && props.factory.canRepairAssignees}>
      <span class="factory-assignee-repair">
        <Show when={candidates().length}>
          <button type="button" class="btn" disabled={busy() || !props.factory.connected} onClick={() => void run()}>
            {busy() ? "Repairing assignees…" : props.bulk ? "Repair detected assignees" : "Repair assignee"}
          </button>
        </Show>
        <Show when={report()}><span role="status">{report()}</span></Show>
      </span>
    </Show>
  );
}
