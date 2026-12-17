/** @jsxImportSource @solidjs/web */
import { createSignal, For, Show } from "solid-js";
import type { FactoryProps } from "./view-helpers.tsx";

export function StoreAdoptionPrompt(props: Pick<
  FactoryProps,
  "discoveryCandidates" | "requestGateway" | "canWrite" | "canGrant" | "onStoreAdoptionChanged"
>) {
  const [candidates, setCandidates] = createSignal(props.discoveryCandidates ?? []);
  const [saving, setSaving] = createSignal<string | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  const visible = () => candidates();
  const canDecide = () => props.canWrite === true || props.canGrant === true;

  const act = async (candidate: NonNullable<FactoryProps["discoveryCandidates"]>[number], action: "adopt" | "ignore" | "forget") => {
    if (!props.requestGateway) return;
    setSaving(`${candidate.workspaceId}:${action}`);
    setError(null);
    try {
      if (action === "adopt" && typeof window !== "undefined" && !window.confirm(
        `Adopt ${candidate.canonicalPath}? This lets Factory agents read and act on its tickets. It starts read-only; writes and scheduler access require separate configuration.`,
      )) return;
      await props.requestGateway(`factory.stores.${action}`, action === "forget"
        ? { workspaceId: candidate.workspaceId }
        : { workspaceId: candidate.workspaceId, fingerprint: candidate.fingerprint });
      const payload = await props.requestGateway("factory.stores.candidates.list", {}) as {
        candidates?: typeof candidates extends () => infer T ? T : never;
      };
      setCandidates(Array.isArray(payload.candidates) ? payload.candidates : []);
      await props.onStoreAdoptionChanged?.();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSaving(null);
    }
  };

  return (
    <Show when={visible().length > 0}>
      <section class="factory-store-adoption" aria-label="Discovered Factory stores">
        <strong>Discovered stores need operator approval</strong>
        <p>Adoption lets agents act on a store's tickets. New adoptions are read-only. Writes and scheduler participation remain separate explicit settings.</p>
        <Show when={error()}>{(message) => <p class="factory-store-adoption__error" role="alert">{message()}</p>}</Show>
        <For each={visible()}>{(candidate) => (
          <article class="factory-store-adoption__candidate">
            <div>
              <code>{candidate.canonicalPath}</code>
              <span>Project: {candidate.projectId}</span>
              <span>Creator/source: unknown</span>
              <span>Open tickets: {candidate.openTickets ?? "unknown"}</span>
              <span>Automatic delivery policy: {candidate.automaticDelivery ? "yes — remains paused until separately enabled" : "no"}</span>
              <span>Decision: {candidate.state}{candidate.previouslyAutoAdopted ? " (previously auto-adopted; confirmation required)" : ""}</span>
            </div>
            <div class="factory-store-adoption__actions">
              <Show when={candidate.state === "pending"}>
                <button class="btn btn--primary" type="button" disabled={!canDecide() || saving() !== null} onClick={() => void act(candidate, "adopt")}>Adopt read-only</button>
                <button class="btn" type="button" disabled={!canDecide() || saving() !== null} onClick={() => void act(candidate, "ignore")}>Ignore</button>
              </Show>
              <Show when={candidate.state !== "pending"}>
                <button class="btn" type="button" disabled={!canDecide() || saving() !== null} onClick={() => void act(candidate, "forget")}>Forget decision</button>
              </Show>
            </div>
          </article>
        )}</For>
      </section>
    </Show>
  );
}
