import "../../test/host.setup.ts";
import { render } from "@solidjs/web";
import { createComponent, flush } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";

import { StoreAdoptionPrompt } from "./view-store-adoption.tsx";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

it("shows the canonical candidate and adopts only its fingerprint as read-only", async () => {
  const requestGateway = vi.fn(async (method: string) => method.endsWith("candidates.list")
    ? { candidates: [] }
    : { schemaVersion: 1 });
  const onStoreAdoptionChanged = vi.fn();
  vi.spyOn(window, "confirm").mockReturnValue(true);
  const container = document.body.appendChild(document.createElement("div"));
  dispose = render(() => createComponent(StoreAdoptionPrompt, {
    discoveryCandidates: [{
      workspaceId: "fixture",
      canonicalPath: "/tmp/fixture",
      projectId: "aaaaaaaa-1111-4111-8111-111111111111",
      fingerprint: "a".repeat(64),
      openTickets: 3,
      automaticDelivery: true,
      firstSeen: "2026-11-25T20:00:00Z",
      lastSeen: "2026-11-25T20:00:01Z",
      state: "pending",
      previouslyAutoAdopted: false,
      warning: "Adopt carefully.",
    }],
    requestGateway,
    canWrite: false,
    canGrant: true,
    onStoreAdoptionChanged,
  }), container);
  flush();

  expect(container.textContent).toContain("/tmp/fixture");
  expect(container.textContent).toContain("Automatic delivery policy: yes");
  expect(container.textContent).toContain("are read-only");
  container.querySelector<HTMLButtonElement>(".btn--primary")!.click();
  await Promise.resolve();
  await Promise.resolve();
  flush();

  expect(requestGateway).toHaveBeenCalledWith("factory.stores.adopt", {
    workspaceId: "fixture",
    fingerprint: "a".repeat(64),
  });
  expect(onStoreAdoptionChanged).toHaveBeenCalledTimes(1);
});
