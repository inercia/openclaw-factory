import "../../test/dom.setup.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { afterFactoryUpdate } from "../../test/settle.ts";
import { mountPage } from "./workboard-page.test-support.ts";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("honors an explicit workspace and opens the exact ticket deep link", async () => {
  const select = vi.fn();
  const page = mountPage({
    connected: true,
    props: { workspaceId: "beta", ticketId: "fx-b1.1" },
    options: { stores: { list: async () => [{ id: "alpha" }, { id: "beta" }], select } },
  });
  const original = page.request.getMockImplementation()!;
  page.request.mockImplementation((method, params) =>
    method === "factory.cards.get"
      ? Promise.resolve({ issue: {
          id: "fx-b1.1", title: "Deep linked ticket", issueType: "task",
          status: "open", priority: 1, labels: [],
        } })
      : original(method, params),
  );
  await afterFactoryUpdate(() => {
    expect(page.factory.state.workspaceId).toBe("beta");
    expect(page.factory.state.detailCardId).toBe("fx-b1.1");
  });
  expect(select).toHaveBeenCalledWith("beta");
  expect(page.request).toHaveBeenCalledWith("factory.cards.get", { issueId: "fx-b1.1" });
  expect(page.container.querySelector('[aria-label="Copy ticket id fx-b1.1"]')).not.toBeNull();
  expect(page.container.querySelector(".factory-detail__ticket-link")).toBeNull();
  page.container.querySelector<HTMLButtonElement>(".factory-detail__close")!.click();
  await afterFactoryUpdate(() => {
    expect(page.factory.state.detailCardId).toBeNull();
    expect(page.container.querySelector(".factory-detail")).toBeNull();
  });
  expect(page.fixture.host.navigation.openPage).toHaveBeenLastCalledWith(
    expect.objectContaining({ params: { workspaceId: "beta" } }),
  );
});

it("renders an explicit choice for an ambiguous ticket-only deep link", async () => {
  const page = mountPage({
    connected: true,
    props: { ticketId: "fx-shared.1" },
    options: {
      stores: {
        list: async () => [{ id: "alpha", name: "Alpha" }, { id: "beta", name: "Beta" }],
        select: vi.fn(),
      },
    },
  });
  const original = page.request.getMockImplementation()!;
  page.request.mockImplementation((method, params) =>
    method === "factory.viewer.issues.resolveLinks"
      ? Promise.resolve({ results: [{
          candidate: "fx-shared.1",
          status: "ambiguous",
          matches: [
            { workspaceId: "alpha", title: "Alpha copy" },
            { workspaceId: "beta", title: "Beta copy" },
          ],
        }] })
      : original(method, params),
  );
  await afterFactoryUpdate(() =>
    expect(page.container.querySelector(".factory-route-choice")?.textContent).toContain("Beta copy"),
  );
  const beta = [...page.container.querySelectorAll<HTMLButtonElement>(".factory-route-choice button")]
    .find((button) => button.textContent?.includes("Beta copy"));
  beta?.click();
  expect(page.fixture.host.navigation.openPage).toHaveBeenCalledWith(
    expect.objectContaining({
      params: { workspaceId: "beta", ticketId: "fx-shared.1" },
    }),
    expect.objectContaining({ preserveSearch: true }),
  );
});

it("never falls through from an unauthorized explicit workspace", async () => {
  const select = vi.fn();
  const page = mountPage({
    connected: true,
    props: { workspaceId: "beta", ticketId: "fx-b1.1" },
    options: { stores: { list: async () => [{ id: "alpha" }], select } },
  });
  await afterFactoryUpdate(() =>
    expect(page.container.textContent).toContain("The workspace in this Factory link is not authorized"),
  );
  expect(select).not.toHaveBeenCalled();
  expect(page.request).not.toHaveBeenCalledWith("factory.cards.get", expect.anything());
});

it("writes a card open transition back to the canonical route", async () => {
  const page = mountPage({
    connected: true,
    options: {
      stores: {
        list: async () => [{ id: "alpha" }],
        select: vi.fn(),
      },
    },
  });
  await afterFactoryUpdate(() => expect(page.container.querySelector(".factory-card")).not.toBeNull());
  page.factory.state.detailCardId = "card-1";
  page.factory.notify();
  await Promise.resolve();
  expect(page.fixture.host.navigation.openPage).toHaveBeenLastCalledWith(
    expect.objectContaining({ params: { workspaceId: "alpha", ticketId: "card-1" } }),
  );
});

it("restores the routed store and ticket across history and a new mount", async () => {
  let activeWorkspace = "alpha";
  const reads: string[] = [];
  const options = {
    stores: {
      list: async () => [{ id: "alpha" }, { id: "beta" }],
      select: (workspaceId: string) => { activeWorkspace = workspaceId; },
    },
  };
  const requestFor = (method: string, params?: unknown) => {
    if (method === "factory.cards.get") {
      const issueId = (params as { issueId: string }).issueId;
      reads.push(`${activeWorkspace}:${issueId}`);
      return Promise.resolve({ issue: {
        id: issueId, title: `${activeWorkspace} ${issueId}`, issueType: "task",
        status: "open", priority: 1, labels: [],
      } });
    }
    return Promise.resolve({});
  };
  const page = mountPage({
    connected: true,
    props: { workspaceId: "beta", ticketId: "fx-b1.1" },
    options: { ...options, requestTransport: { request: requestFor } },
  });
  await afterFactoryUpdate(() => expect(page.factory.state.detailCardId).toBe("fx-b1.1"));
  expect(reads).toContain("beta:fx-b1.1");

  page.navigate("__all__", { workspaceId: "alpha", ticketId: "fx-a1.1" });
  await afterFactoryUpdate(() => expect(page.factory.state.detailCardId).toBe("fx-a1.1"));
  expect(page.factory.state.workspaceId).toBe("alpha");
  expect(reads).toContain("alpha:fx-a1.1");

  page.navigate("__all__", { workspaceId: "beta", ticketId: "fx-b1.1" });
  await afterFactoryUpdate(() => expect(page.factory.state.detailCardId).toBe("fx-b1.1"));
  expect(page.factory.state.workspaceId).toBe("beta");
  expect(reads.at(-1)).toBe("beta:fx-b1.1");
  page.dispose();

  const remounted = mountPage({
    connected: true,
    props: { workspaceId: "beta", ticketId: "fx-b1.1" },
    options: { ...options, requestTransport: { request: requestFor } },
  });
  await afterFactoryUpdate(() => expect(remounted.factory.state.detailCardId).toBe("fx-b1.1"));
  expect(remounted.factory.state.workspaceId).toBe("beta");
  expect(reads.at(-1)).toBe("beta:fx-b1.1");
});

it("fails a removed history destination without selecting or reading another store", async () => {
  const select = vi.fn();
  const page = mountPage({
    connected: true,
    props: { workspaceId: "beta", ticketId: "fx-b1.1" },
    options: { stores: { list: async () => [{ id: "alpha" }, { id: "beta" }], select } },
  });
  const original = page.request.getMockImplementation()!;
  page.request.mockImplementation((method, params) =>
    method === "factory.cards.get"
      ? Promise.resolve({ issue: {
          id: "fx-b1.1", title: "Deep linked ticket", issueType: "task",
          status: "open", priority: 1, labels: [],
        } })
      : original(method, params),
  );
  await afterFactoryUpdate(() => expect(page.factory.state.detailCardId).toBe("fx-b1.1"));
  page.request.mockClear();
  select.mockClear();

  page.navigate("__all__", { workspaceId: "removed", ticketId: "fx-old.1" });

  await afterFactoryUpdate(() =>
    expect(page.container.textContent).toContain(
      "The workspace in this Factory link is not authorized",
    ),
  );
  expect(page.factory.state.workspaceId).toBeUndefined();
  expect(page.factory.state.detailCardId).toBeNull();
  expect(select).not.toHaveBeenCalled();
  expect(page.request).not.toHaveBeenCalledWith("factory.cards.get", expect.anything());
  expect(page.request.mock.calls.some(([method]) => method.startsWith("factory.write."))).toBe(false);
});

it("fails a malformed history destination instead of keeping the previous store", async () => {
  const select = vi.fn();
  const page = mountPage({
    connected: true,
    props: { workspaceId: "beta", ticketId: "fx-b1.1" },
    options: { stores: { list: async () => [{ id: "alpha" }, { id: "beta" }], select } },
  });
  const original = page.request.getMockImplementation()!;
  page.request.mockImplementation((method, params) =>
    method === "factory.cards.get"
      ? Promise.resolve({ issue: {
          id: "fx-b1.1", title: "Deep linked ticket", issueType: "task",
          status: "open", priority: 1, labels: [],
        } })
      : original(method, params),
  );
  await afterFactoryUpdate(() => expect(page.factory.state.detailCardId).toBe("fx-b1.1"));
  page.request.mockClear();
  select.mockClear();

  page.navigate("__all__", { workspaceId: "not valid", ticketId: "fx-old.1" });

  await afterFactoryUpdate(() =>
    expect(page.container.textContent).toContain("The Factory link is malformed"),
  );
  expect(page.factory.state.workspaceId).toBeUndefined();
  expect(page.factory.state.detailCardId).toBeNull();
  expect(select).not.toHaveBeenCalled();
  expect(page.request).not.toHaveBeenCalled();
});

it.each([
  ["removed", { workspaceId: "removed", ticketId: "fx-old.1" },
    "The workspace in this Factory link is not authorized"],
  ["malformed", { workspaceId: "not valid", ticketId: "fx-old.1" },
    "The Factory link is malformed"],
] as const)(
  "rejects a %s history destination while the previous route read is pending",
  async (_label, destination, error) => {
    const select = vi.fn();
    let finishPendingRead: (() => void) | undefined;
    const pendingRead = new Promise<void>((resolve) => {
      finishPendingRead = resolve;
    });
    const page = mountPage({
      connected: true,
      props: { workspaceId: "beta", ticketId: "fx-b1.1" },
      options: { stores: { list: async () => [{ id: "alpha" }, { id: "beta" }], select } },
    });
    const original = page.request.getMockImplementation()!;
    page.request.mockImplementation(async (method, params) => {
      if (method !== "factory.cards.get") return original(method, params);
      const issueId = (params as { issueId: string }).issueId;
      if (issueId === "fx-a1.1") await pendingRead;
      return { issue: {
        id: issueId, title: `Deep linked ${issueId}`, issueType: "task",
        status: "open", priority: 1, labels: [],
      } };
    });
    await afterFactoryUpdate(() => expect(page.factory.state.detailCardId).toBe("fx-b1.1"));

    page.navigate("__all__", { workspaceId: "alpha", ticketId: "fx-a1.1" });
    await afterFactoryUpdate(() =>
      expect(page.request).toHaveBeenCalledWith("factory.cards.get", { issueId: "fx-a1.1" }),
    );
    page.request.mockClear();
    select.mockClear();

    page.navigate("__all__", destination);

    await afterFactoryUpdate(() => expect(page.container.textContent).toContain(error));
    expect(page.factory.state.workspaceId).toBeUndefined();
    expect(page.factory.state.detailCardId).toBeNull();
    expect(select).not.toHaveBeenCalled();
    expect(page.request).not.toHaveBeenCalledWith("factory.cards.get", expect.anything());
    expect(page.request.mock.calls.some(([method]) => method.startsWith("factory.write."))).toBe(false);

    finishPendingRead?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(page.factory.state.workspaceId).toBeUndefined();
    expect(page.factory.state.detailCardId).toBeNull();
    expect(page.container.textContent).toContain(error);
  },
);
