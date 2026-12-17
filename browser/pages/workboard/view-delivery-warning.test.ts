import "../../test/dom.setup.ts";
import { createComponent, render } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import { createFactoryCard, createFactoryTestClient } from "../../lib/workboard/test/index-helpers.ts";
import { getFactoryState } from "../../lib/workboard/runtime.ts";
import type { ViewerDeliveryStatus } from "../../lib/factory/types.ts";
import type { FactoryCard } from "../../lib/workboard/types.ts";
import { waitForFast } from "../../test/wait-for.ts";
import { createFactoryRenderProps } from "./view.test-support.ts";
import { DeliveryEvidencePanel } from "./view-delivery.tsx";

const policy = {
  status: "initialized" as const,
  policy: {
    integrationMode: "direct_merge" as const,
    targetBranch: "main",
    review: { required: true, reviewer: "human" as const, independent: false },
    cleanup: { afterIntegration: "manual" as const },
    integration: { execution: "manual" as const, trigger: "explicit" as const, handoff: "staged" as const },
  },
};

function mount(status: FactoryCard["status"], options: {
  delivery?: NonNullable<FactoryCard["metadata"]>["delivery"];
  blockers?: readonly string[];
  diagnostics?: readonly { code: string; message: string }[];
  capabilities?: { requestReview: boolean; reviewDecision: boolean; reviewAgent: boolean; integration: boolean; evidence: boolean };
  status?: Partial<ViewerDeliveryStatus>;
  sessionKey?: string;
  canWrite?: boolean;
}) {
  const host = {};
  const state = getFactoryState(host);
  state.deliveryPolicy = policy;
  state.mutationReadiness = "ready";
  const client = createFactoryTestClient((method) => {
    if (method === "factory.cards.deliveryStatus") {
      return {
        headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        ...(options.delivery?.status === "valid" ? {
          check: { sha: "a".repeat(40), result: "OK", text: "Passed", commentId: "check:1", createdAt: "2026-11-25" },
          review: { sha: "a".repeat(40), result: "OK", text: "Approved", commentId: "review:1", createdAt: "2026-11-25" },
        } : {}),
        blockers: options.blockers ?? [],
        diagnostics: options.diagnostics ?? [],
        legacy: false,
        ...structuredClone(options.status ?? {}),
      };
    }
    return {};
  });
  const [card, setCard] = createSignal(createFactoryCard({
    status,
    agentId: "programador",
    ...(options.sessionKey ? { sessionKey: options.sessionKey } : {}),
    metadata: options.delivery ? { delivery: options.delivery } : undefined,
  }));
  const container = document.createElement("div");
  document.body.append(container);
  const props = createFactoryRenderProps(host, {
    client,
    connected: true,
    canWrite: options.canWrite ?? true,
    deliveryCapabilities: options.capabilities ?? {
      requestReview: true,
      reviewDecision: true,
      reviewAgent: true,
      integration: true,
      evidence: true,
    },
  });
  const dispose = render(() => createComponent(DeliveryEvidencePanel, {
    factory: props,
    get card() { return card(); },
  }), container);
  return { container, dispose, setCard, client };
}

describe("delivery action warning", () => {
  it("keeps unavailable Integrate focused without a standalone warning control", async () => {
    const { container, dispose } = mount("ready_to_integrate", {
      delivery: {
        status: "invalid",
        diagnostics: ["Valid delivery evidence is required", "Repair the evidence"],
      },
      blockers: ["valid_delivery_evidence_is_required"],
      diagnostics: [{ code: "invalid", message: "Valid delivery evidence is required" }],
    });
    try {
      const integrate = await waitForFast(() => {
        const button = container.querySelector<HTMLButtonElement>(".factory-delivery-evidence__action > button");
        expect(button).not.toBeNull();
        expect(button!.getAttribute("aria-description")).toContain("Valid delivery evidence is required");
        return button!;
      });
      expect(container.querySelector(".factory-delivery-evidence__action .factory-delivery-warning__trigger")).toBeNull();
      integrate.focus();
      expect(document.activeElement).toBe(integrate);
      expect(container.querySelector(".factory-delivery-evidence__hint")).toBeNull();
      expect(container.querySelector(".factory-delivery-card__diagnostics")).toBeNull();
      const description = integrate.getAttribute("aria-description")!;
      expect(description).toContain("Repair the evidence");
      expect(description.match(/Valid delivery evidence is required/g)).toHaveLength(1);
    } finally {
      dispose();
    }
  });

  it("keeps absent evidence neutral and exposes its reason on Integrate", async () => {
    const { container, dispose } = mount("ready_to_integrate", {
      delivery: { status: "absent" },
      blockers: ["An OK CHECK record is required"],
    });
    try {
      await waitForFast(() => expect(container.textContent).toContain("Missing"));
      expect(container.textContent).toContain("Missing");
      expect(container.querySelector<HTMLButtonElement>(".factory-delivery-evidence__action > button")
        ?.getAttribute("aria-description")).toContain("An OK CHECK record is required");
      expect(container.querySelector(".factory-delivery-card__records .is-error")).toBeNull();
    } finally {
      dispose();
    }
  });

  it("renders no warning for valid ready-to-integrate evidence", async () => {
    const { container, dispose } = mount("ready_to_integrate", {
      delivery: { status: "valid", checks: [{ name: "test", status: "passed" }] },
    });
    try {
      await waitForFast(() => expect(container.querySelector(".factory-delivery-warning")).toBeNull());
      expect(container.querySelector(".factory-delivery-warning")).toBeNull();
      expect(container.querySelector<HTMLButtonElement>(".factory-delivery-evidence__action > button")?.disabled).toBe(false);
    } finally {
      dispose();
    }
  });

  it("updates the review action warning and cleans up an obsolete action tooltip", async () => {
    const { container, dispose, setCard } = mount("ready_to_integrate", {
      delivery: { status: "invalid", diagnostics: ["Broken evidence"] },
      blockers: ["Valid delivery evidence is required"],
    });
    try {
      await waitForFast(() => expect(container.querySelector<HTMLButtonElement>(
        ".factory-delivery-evidence__action > button",
      )?.getAttribute("aria-description")).toContain("Broken evidence"));
      expect(container.querySelector("#card-1-integration-delivery-warning")).toBeNull();
      setCard((current) => ({ ...current, status: "in_review", updatedAt: current.updatedAt + 1 }));
      flush();
      await waitForFast(() => expect(container.querySelector("#card-1-review-delivery-warning")).not.toBeNull());
      flush();
      expect(container.querySelector(".factory-delivery-evidence__action .factory-delivery-warning__trigger")?.getAttribute("aria-label"))
        .toBe("Authenticated review decision warning");
      expect(container.querySelector<HTMLButtonElement>(".factory-delivery-evidence__action > button")?.disabled).toBe(true);
    } finally {
      dispose();
    }
  });

  it("supports focus, hover, Escape, outside and blur dismissal with cleanup", async () => {
    vi.useFakeTimers();
    const { container, dispose } = mount("in_review", {
      delivery: { status: "invalid", diagnostics: ["Broken evidence"] },
      blockers: ["Valid delivery evidence is required"],
    });
    const addListener = vi.spyOn(document, "addEventListener");
    const removeListener = vi.spyOn(document, "removeEventListener");
    try {
      await Promise.resolve();
      await Promise.resolve();
      flush();
      const trigger = container.querySelector<HTMLButtonElement>(".factory-delivery-evidence__action .factory-delivery-warning__trigger")!;
      const panel = container.querySelector<HTMLElement>("#card-1-review-delivery-warning")!;
      const hide = vi.spyOn(panel, "hidePopover").mockImplementation(() => {});
      const show = vi.spyOn(panel, "showPopover").mockImplementation(() => {});

      trigger.dispatchEvent(new PointerEvent("pointerenter", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(250);
      expect(show).toHaveBeenCalledTimes(1);
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(hide).toHaveBeenCalledTimes(1);
      expect(trigger.getAttribute("aria-expanded")).toBe("false");

      trigger.focus();
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
      container.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, composed: true }));
      expect(trigger.getAttribute("aria-expanded")).toBe("false");

      trigger.click();
      trigger.blur();
      await vi.advanceTimersByTimeAsync(150);
      expect(trigger.getAttribute("aria-expanded")).toBe("false");

      trigger.click();
      const removalsBeforeDispose = removeListener.mock.calls.filter(([type]) => type === "pointerdown").length;
      dispose();
      expect(removeListener.mock.calls.filter(([type]) => type === "pointerdown")).toHaveLength(removalsBeforeDispose + 1);
    } finally {
      dispose();
      addListener.mockRestore();
      removeListener.mockRestore();
      vi.useRealTimers();
    }
  });

  it("shows a stale CHECK with both SHAs on the focusable Integrate control", async () => {
    const { container, dispose } = mount("ready_to_integrate", {
      delivery: { status: "absent" },
      blockers: ["The source commit does not have a fresh CHECK record"],
      status: {
        headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        staleCheck: { sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", result: "OK", text: "Passed", commentId: "check:1", createdAt: "2026-11-25" },
      },
    });
    try {
      const integrate = await waitForFast(() => {
        const button = container.querySelector<HTMLButtonElement>(".factory-delivery-evidence__action > button");
        expect(button?.getAttribute("aria-description")).toContain(
          "CHECK bbbbbbb does not match source aaaaaaa (stale)",
        );
        return button!;
      });
      expect(container.querySelector("#card-1-integration-delivery-warning")).toBeNull();
      integrate.focus();
      expect(document.activeElement).toBe(integrate);
      expect(container.querySelector(".factory-delivery-evidence__hint")).toBeNull();
    } finally {
      dispose();
    }
  });

  it("distinguishes a missing CHECK from a stale one", async () => {
    const { container, dispose } = mount("ready_to_integrate", {
      delivery: { status: "absent" },
      blockers: ["The source commit does not have a fresh CHECK record"],
      status: { headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
    });
    try {
      const integrate = await waitForFast(() => {
        const button = container.querySelector<HTMLButtonElement>(".factory-delivery-evidence__action > button")!;
        expect(button.getAttribute("aria-description")).toContain("No CHECK record for source aaaaaaa");
        return button;
      });
      expect(integrate.getAttribute("aria-description")).not.toContain("(stale)");
      expect(container.querySelector(".factory-delivery-record__result--stale")).toBeNull();
    } finally {
      dispose();
    }
  });

  it("disables Integrate when writes are unavailable", async () => {
    const { container, dispose } = mount("ready_to_integrate", {
      delivery: { status: "absent" },
      blockers: ["The source commit does not have a fresh CHECK record"],
      status: { headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
      canWrite: false,
    });
    try {
      const integrate = container.querySelector<HTMLButtonElement>(".factory-delivery-evidence__action > button")!;
      expect(integrate.getAttribute("aria-disabled")).toBe("true");
      integrate.click();
      expect(container.querySelector("[role='status']")?.textContent ?? "").not.toContain("sent");
    } finally {
      dispose();
    }
  });
});

describe("integration conflict recovery", () => {
  const integration = {
    mode: "direct_merge" as const, state: "failed" as const, sourceSha: "a".repeat(40),
    targetBranch: "main", failure: "Merge could not be completed", failureCode: "conflict",
    conflictPaths: ["src/example.ts"],
  };
  it("shows conflict details without a second recovery action", async () => {
    const { container, dispose } = mount("ready_to_integrate", { status: { integration } });
    try {
      await waitForFast(() => expect(container.textContent).toContain("src/example.ts"));
      expect(container.textContent).toContain("Merge conflict");
      expect(container.textContent).not.toContain("Resolve with agent");
    } finally { dispose(); }
  });
  it("shows dirty-target details without a second recovery action", async () => {
    const { container, dispose } = mount("ready_to_integrate", { status: { integration: { ...integration, failureCode: "dirty_target" } } });
    try {
      await waitForFast(() => expect(container.textContent).toContain("Target has local changes"));
      expect(container.textContent).not.toContain("Resolve with agent");
    } finally { dispose(); }
  });
  it("re-enables integration after a resolved status refresh", async () => {
    const recovery = { state: "running" as "running" | "resolved", attemptId: "attempt-1", requestedAt: "2026-11-27", sourceSha: "a".repeat(40), targetSha: "b".repeat(40), targetBranch: "main", conflictPaths: [], integrationBranch: "recovery" };
    const options = { delivery: { status: "valid" as const, checks: [{ status: "passed" as const }] } as NonNullable<FactoryCard["metadata"]>["delivery"], status: { integration: { ...integration, recovery } } };
    const { container, dispose, setCard } = mount("ready_to_integrate", options);
    try {
      await waitForFast(() => expect(container.textContent).toContain("Recovery in progress"));
      recovery.state = "resolved";
      setCard(createFactoryCard({ status: "ready_to_integrate", agentId: "programador", updatedAt: "2026-11-28", metadata: { delivery: options.delivery } }));
      await waitForFast(() => expect(container.textContent).toContain("Recovery resolved"));
      expect(container.querySelector<HTMLButtonElement>(".factory-delivery-evidence__action > button")?.disabled).toBe(false);
    } finally { dispose(); }
  });
  it("shows pending recovery without a terminal failure or attempt ID", async () => {
    const recovery = { state: "running" as const, attemptId: "attempt-1", requestedAt: "2026-11-27", sourceSha: "a".repeat(40), targetSha: "b".repeat(40), targetBranch: "main", conflictPaths: [], integrationBranch: "recovery" };
    const { container, dispose } = mount("ready_to_integrate", { status: { integration: { ...integration, recovery } } });
    try {
      await waitForFast(() => expect(container.textContent).toContain("Recovery in progress"));
      expect(container.textContent).not.toContain("Resolve with agent");
      expect(container.textContent).not.toContain("attempt-1");
      expect(container.querySelector("#card-1-integration-failure")).toBeNull();
    } finally { dispose(); }
  });
});
