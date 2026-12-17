import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import { describe, expect, it, vi } from "vitest";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ViewerDeliveryRequirements } from "../factory/types.ts";
import {
  completionActionKey,
  levelOverride,
  requestDeliveryRequirementsBulk,
  requirementLevel,
  requirementSettingsOf,
  resolveCardRequirements,
  resolveRequirement,
  requestDeliveryRequirements,
  resolveRequirements,
  sharedDeliveryRequirements,
} from "./delivery-requirements.ts";
import type { FactoryCard } from "./types.ts";

function card(overrides: Partial<FactoryCard["metadata"]> = {}, status: FactoryCard["status"] = "open"): FactoryCard {
  return {
    id: "ob-1",
    title: "Ticket",
    status,
    priority: "normal",
    labels: [],
    position: 0,
    createdAt: 1,
    updatedAt: 1,
    metadata: {
      tickets: {
        status,
        type: "task",
        dependencyCount: 0,
        dependentCount: 0,
        commentCount: 0,
      },
      ...overrides,
    },
  };
}

function settings(overrides: Partial<ViewerDeliveryRequirements> = {}): ViewerDeliveryRequirements {
  return {
    policy: "initialized",
    overrides: {},
    board: {},
    ...overrides,
  };
}

describe("requirement levels", () => {
  it("round-trips the three levels and their metadata writes", () => {
    expect(requirementLevel(undefined)).toBe("inherit");
    expect(requirementLevel(true)).toBe("required");
    expect(requirementLevel(false)).toBe("not_required");
    expect(levelOverride("inherit")).toBeNull();
    expect(levelOverride("required")).toBe(true);
    expect(levelOverride("not_required")).toBe(false);
  });
});

describe("requirement precedence", () => {
  it("reports the ticket override before the board and store defaults", () => {
    expect(resolveRequirement({
      key: "requireIntegration",
      override: false,
      boardDefault: true,
      storeDefault: true,
    })).toMatchObject({ value: false, origin: "ticket", override: false });
  });

  it("inherits the board default when the ticket names no override", () => {
    expect(resolveRequirement({
      key: "requireVerification",
      boardDefault: false,
      storeDefault: true,
    })).toMatchObject({ value: false, origin: "board" });
  });

  it("falls back to the store default when neither the ticket nor the board decides", () => {
    expect(resolveRequirement({ key: "requireVerification", storeDefault: true }))
      .toMatchObject({ value: true, origin: "store" });
  });

  it("disables integration when the method leaves no integration phase", () => {
    expect(resolveRequirement({
      key: "requireIntegration",
      boardDefault: true,
      storeDefault: true,
      integrationDisabledByMethod: true,
    })).toMatchObject({ value: false, origin: "integration_method" });
  });

  it("keeps an explicit integration requirement even when the method is none", () => {
    // The store diagnoses this combination instead of silently choosing; the
    // editor must show the value the ticket asked for.
    expect(resolveRequirement({
      key: "requireIntegration",
      override: true,
      storeDefault: true,
      integrationDisabledByMethod: true,
    })).toMatchObject({ value: true, origin: "ticket" });
  });

  it("resolves all four combinations of the two flags", () => {
    const both = resolveRequirements({
      overrides: { requireVerification: true, requireIntegration: true },
      board: {},
      methodNone: false,
    });
    expect([both.verification.value, both.integration.value]).toEqual([true, true]);
    const neither = resolveRequirements({
      overrides: { requireVerification: false, requireIntegration: false },
      board: { requireVerification: true, requireIntegration: true },
      methodNone: false,
    });
    expect([neither.verification.value, neither.integration.value]).toEqual([false, false]);
    const verificationOnly = resolveRequirements({
      overrides: { requireVerification: true, requireIntegration: false },
      board: {},
      methodNone: false,
    });
    expect([verificationOnly.verification.value, verificationOnly.integration.value])
      .toEqual([true, false]);
    const integrationOnly = resolveRequirements({
      overrides: { requireVerification: false, requireIntegration: true },
      board: {},
      methodNone: false,
    });
    expect([integrationOnly.verification.value, integrationOnly.integration.value])
      .toEqual([false, true]);
  });
});

describe("card requirement resolution", () => {
  it("reads the ticket override from the card when the host cannot answer", () => {
    const resolved = resolveCardRequirements({
      card: card({
        tickets: {
          status: "open",
          type: "task",
          requireIntegration: false,
          dependencyCount: 0,
          dependentCount: 0,
          commentCount: 0,
        },
      }),
    });
    expect(resolved.integration).toMatchObject({ value: false, origin: "ticket" });
  });

  it("prefers the effective value the delivery authority resolved", () => {
    const resolved = resolveCardRequirements({
      card: card(),
      settings: settings({
        board: { requireIntegration: true },
        requirements: { verification: true, integration: false, review: false, mode: "none" },
      }),
    });
    expect(resolved.integration).toMatchObject({ value: false, origin: "board" });
  });

  it("treats a board default of not required as inherited", () => {
    const resolved = resolveCardRequirements({
      card: card(),
      settings: settings({ board: { requireVerification: false, requireIntegration: false } }),
    });
    expect(resolved.verification).toMatchObject({ value: false, origin: "board" });
    expect(resolved.integration).toMatchObject({ value: false, origin: "board" });
  });
});

describe("requirement read coalescing", () => {
  it("shares one in-flight read per ticket", async () => {
    const deferred = createDeferred<ViewerDeliveryRequirements>();
    const request = vi.fn(() => deferred.promise);
    const client = { request } as unknown as Pick<GatewayBrowserClient, "request">;

    const first = requestDeliveryRequirements(client, "ob-1");
    const second = requestDeliveryRequirements(client, "ob-1");
    deferred.resolve(settings());

    await expect(first).resolves.toEqual(settings());
    await expect(second).resolves.toEqual(settings());
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("keeps different tickets independent", async () => {
    const request = vi.fn(async (_method: string, params: { id: string }) =>
      settings({ overrides: { requireIntegration: params.id === "ob-1" } })
    );
    const client = { request } as unknown as Pick<GatewayBrowserClient, "request">;

    await Promise.all([
      requestDeliveryRequirements(client, "ob-1"),
      requestDeliveryRequirements(client, "ob-2"),
    ]);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("keeps colliding in-flight tickets isolated by active store", async () => {
    let workspaceId = "alpha";
    const releases = new Map<string, (value: ViewerDeliveryRequirements) => void>();
    const request = vi.fn(async (_method: string) =>
      new Promise<ViewerDeliveryRequirements>((resolve) => releases.set(workspaceId, resolve)),
    );
    const client = {
      request,
      workspaceId: () => workspaceId,
    } as unknown as Parameters<typeof sharedDeliveryRequirements>[0];

    const alpha = sharedDeliveryRequirements(client, "shared-1");
    workspaceId = "beta";
    const beta = sharedDeliveryRequirements(client, "shared-1");

    expect(beta).not.toBe(alpha);
    expect(request).toHaveBeenCalledTimes(2);
    releases.get("alpha")?.(settings({ overrides: { requireIntegration: false } }));
    releases.get("beta")?.(settings({ overrides: { requireIntegration: true } }));
    await expect(alpha).resolves.toMatchObject({ overrides: { requireIntegration: false } });
    await expect(beta).resolves.toMatchObject({ overrides: { requireIntegration: true } });
  });

  it("lets a failed read be retried", async () => {
    const request = vi
      .fn()
      .mockRejectedValueOnce(new Error("Requirement settings are unavailable"))
      .mockResolvedValueOnce(settings());
    const client = { request } as unknown as Pick<GatewayBrowserClient, "request">;

    await expect(requestDeliveryRequirements(client, "ob-1")).rejects.toThrow("unavailable");
    await expect(requestDeliveryRequirements(client, "ob-1")).resolves.toEqual(settings());
    expect(request).toHaveBeenCalledTimes(2);
  });
});

describe("completion action", () => {
  it("offers Complete when the effective lifecycle needs no integration", () => {
    expect(completionActionKey({
      integration: { key: "requireIntegration", value: false, origin: "ticket" },
    })).toBe("factory.completeCard");
  });

  it("keeps Close while integration is required or unknown", () => {
    expect(completionActionKey({
      integration: { key: "requireIntegration", value: true, origin: "store" },
    })).toBe("factory.closeCard");
    expect(completionActionKey(undefined)).toBe("factory.closeCard");
  });
});

describe("bulk requirement reads", () => {
  const clientOf = (request: (method: string, params: unknown) => unknown) =>
    ({ request }) as unknown as Parameters<typeof requestDeliveryRequirementsBulk>[0];

  it("asks for every ticket in one call and keys the answer by ticket", async () => {
    const calls: { method: string; params: unknown }[] = [];
    const client = clientOf(async (method, params) => {
      calls.push({ method, params });
      return {
        byIssueId: {
          "ob-1": {
            issueId: "ob-1",
            policy: "initialized",
            overrides: { requireIntegration: false },
            board: { id: "ob-0" },
            requirements: { verification: true, integration: false, review: false, mode: "direct_merge" },
          },
        },
      };
    });
    const settings = await requestDeliveryRequirementsBulk(client, ["ob-1", "ob-2"]);
    expect(calls).toEqual([
      { method: "factory.cards.deliveryRequirements.bulk", params: { ids: ["ob-1", "ob-2"] } },
    ]);
    expect([...settings.keys()]).toEqual(["ob-1"]);
    expect(settings.get("ob-1")).toMatchObject({
      policy: "initialized",
      overrides: { requireIntegration: false },
      board: { id: "ob-0" },
      requirements: { integration: false },
    });
  });

  it("reads nothing when the board asks for no tickets", async () => {
    const request = vi.fn();
    await expect(requestDeliveryRequirementsBulk(clientOf(request), [])).resolves.toEqual(new Map());
    expect(request).not.toHaveBeenCalled();
  });

  it("ignores entries that are not requirement settings", () => {
    const settings = requirementSettingsOf({
      byIssueId: {
        "ob-1": { policy: "initialized", overrides: {}, board: {} },
        "ob-2": "not an entry",
        "ob-3": { overrides: {} },
      },
    });
    expect([...settings.keys()]).toEqual(["ob-1"]);
  });

  it("shares one in-flight single-ticket read and forgets it once settled", async () => {
    let resolve: ((value: ViewerDeliveryRequirements) => void) | undefined;
    const request = vi.fn(
      (_method: string, _params: unknown) =>
        new Promise<ViewerDeliveryRequirements>((settle) => {
          resolve = settle;
        }),
    );
    const client = clientOf(request);
    const first = sharedDeliveryRequirements(client, "ob-1");
    const second = sharedDeliveryRequirements(client, "ob-1");
    expect(second).toBe(first);
    expect(request).toHaveBeenCalledTimes(1);
    resolve?.(settings());
    await expect(first).resolves.toMatchObject({ policy: "initialized" });
    const third = sharedDeliveryRequirements(client, "ob-1");
    expect(third).not.toBe(first);
    expect(request).toHaveBeenCalledTimes(2);
  });
});

