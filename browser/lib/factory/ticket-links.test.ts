import { describe, expect, it, vi } from "vitest";
import { createFactoryMarkdownLinkProvider, factoryTicketCandidates } from "./ticket-links.ts";

describe("Factory Markdown ticket candidates", () => {
  it("detects bounded dotted and hyphenated IDs while respecting boundaries", () => {
    expect(factoryTicketCandidates(
      "Try ob-3i5.261.2 and ob-abc_def-2; not xob-3i5.1 or path/ob-3i5.1.",
      ["ob"],
    )).toEqual(["ob-3i5.261.2", "ob-abc_def-2"]);
  });

  it("excludes URL and path spans and deduplicates candidates", () => {
    expect(factoryTicketCandidates(
      "https://example.test/ob-3i5.1 ./ob-3i5.2 /ob-3i5.3 ob-3i5.4 ob-3i5.4",
      ["ob"],
    )).toEqual(["ob-3i5.4"]);
  });

  it("bounds render work and ignores unverified prefixes", () => {
    const text = Array.from({ length: 40 }, (_, index) => `ob-${index}.1`).join(" ");
    expect(factoryTicketCandidates(text, ["ob"])).toHaveLength(32);
    expect(factoryTicketCandidates("evil-1.1", ["../evil"])).toEqual([]);
  });
});

describe("Factory Markdown ticket resolver", () => {
  it("returns canonical direct and choice links and leaves missing candidates inert", async () => {
    const request = vi.fn(async (_method: string, params: unknown) => {
      const candidate = (params as { candidates: string[] }).candidates[0];
      return {
        results: candidate === "ob-missing"
          ? [{ candidate, status: "not_found" }]
          : candidate === "ob-ambiguous"
            ? [{ candidate, status: "ambiguous", matches: [
                { workspaceId: "alpha", title: "Alpha ticket" },
                { workspaceId: "beta", title: "Beta ticket" },
              ] }]
            : [{ candidate, status: "unique", matches: [
                { workspaceId: "alpha", title: "Example ticket" },
              ] }],
      };
    });
    const provider = createFactoryMarkdownLinkProvider({
      workspaces: async () => [{ id: "alpha", linkPrefix: "ob" }],
      request,
      preferredWorkspace: () => "beta",
      pageTarget: (deepLink) => ({ id: "factory", path: [], params: deepLink }),
      pageHref: (target) => JSON.stringify(target),
      refresh: vi.fn(),
    });
    provider.start();
    await Promise.resolve();
    const controller = new AbortController();
    await expect(provider.resolve("ob-1.1", { signal: controller.signal })).resolves.toMatchObject({
      label: "ob-1.1",
      href: expect.stringContaining('"workspaceId":"alpha"'),
    });
    await expect(provider.resolve("ob-ambiguous", { signal: controller.signal })).resolves.toMatchObject({
      label: "ob-ambiguous",
      href: expect.not.stringContaining('"workspaceId"'),
    });
    await expect(provider.resolve("ob-missing", { signal: controller.signal })).resolves.toBeUndefined();
    expect(request).toHaveBeenCalledTimes(3);
    provider.dispose();
  });

  it("ignores an answer after the resolver lifetime ends", async () => {
    let finish!: (value: unknown) => void;
    const provider = createFactoryMarkdownLinkProvider({
      workspaces: async () => [{ id: "alpha", linkPrefix: "ob" }],
      request: () => new Promise((resolve) => { finish = resolve; }),
      preferredWorkspace: () => undefined,
      pageTarget: (deepLink) => ({ id: "factory", path: [], params: deepLink }),
      pageHref: (target) => JSON.stringify(target),
      refresh: vi.fn(),
    });
    const controller = new AbortController();
    const pending = provider.resolve("ob-1.1", { signal: controller.signal });
    provider.dispose();
    finish({ results: [{ candidate: "ob-1.1", status: "unique", matches: [{ workspaceId: "alpha" }] }] });
    await expect(pending).resolves.toBeUndefined();
  });
});
