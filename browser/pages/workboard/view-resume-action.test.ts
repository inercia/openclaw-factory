import "../../test/dom.setup.ts";
import { expectDefined } from "@openclaw/normalization-core";
import { createComponent, render } from "@solidjs/web";
import { flush } from "solid-js";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { loadMessages } from "../../i18n/locales.ts";
import {
  createFactoryCard,
  createFactoryTestClient,
} from "../../lib/workboard/test/index-helpers.ts";
import type { FactoryCard } from "../../lib/workboard/types.ts";
import { waitForFast } from "../../test/wait-for.ts";
import { factoryTestHost } from "../../test/host.setup.ts";
import { StartExecutionButton } from "./view-card-actions.tsx";
import type { FactoryProps } from "./view-helpers.tsx";
import { createFactoryRenderProps, createLoadedFactoryState } from "./view.test-support.ts";

afterEach(() => vi.restoreAllMocks());

function mountStart(
  card: FactoryCard,
  overrides: Partial<FactoryProps> = {},
  detail = true,
  locale = "en",
) {
  const { host, state } = createLoadedFactoryState();
  Object.assign(host, { locale });
  Object.assign(factoryTestHost().host, { locale });
  state.mutationReadiness = "ready";
  state.cards = [card];
  const factory = createFactoryRenderProps(host, {
    canWrite: true,
    agentsList: { defaultId: "main", agents: [{ id: "main" }] },
    ...overrides,
  });
  const container = document.createElement("div");
  document.body.append(container);
  const dispose = render(
    () =>
      createComponent(StartExecutionButton, {
        factory,
        card,
        engine: null,
        mode: "autonomous",
        detail,
      }),
    container,
  );
  onTestFinished(() => {
    dispose();
    container.remove();
  });
  flush();
  const button = expectDefined(
    container.querySelector<HTMLButtonElement>(".factory-card__start--autonomous"),
    "start button",
  );
  return { container, state, button };
}

function transitioned(card: FactoryCard, method: "start" | "resume") {
  const sessionKey = `agent:main:${method}`;
  const requests: Array<{ method: string; params: unknown }> = [];
  const client = createFactoryTestClient((called, params) => {
    requests.push({ method: called, params });
    if (called === "factory.cards.comments") return { comments: [] };
    if (called !== `factory.cards.${method}`) throw new Error(`Unexpected request: ${called}`);
    return {
      card: { ...card, status: "in_progress", updatedAt: 2, sessionKey },
      sessionKey,
      resolution: method === "resume" ? "created" : "created",
    };
  });
  return { client, requests, sessionKey };
}

it("replaces Start with Resume work on a blocked ticket and resumes directly", async () => {
  const card = createFactoryCard({ id: "card-1", status: "blocked", agentId: "main" });
  const { client, requests, sessionKey } = transitioned(card, "resume");
  const onOpenSession = vi.fn();
  const { button, container, state } = mountStart(card, { client, onOpenSession });

  expect(button.textContent?.trim()).toBe("Resume");
  expect(button.getAttribute("aria-label")).toBe("Resume work");
  expect(button.getAttribute("title")).toBe("Resume work");

  button.click();
  await waitForFast(() => expect(onOpenSession).toHaveBeenCalledWith({ sessionKey }));

  expect(requests).toEqual([
    { method: "factory.cards.comments", params: { issueId: card.id } },
    { method: "factory.cards.resume", params: { id: card.id } },
  ]);
  expect(state.cards[0]?.status).toBe("in_progress");
  // The click is the consent: no recovery dialog asks a second time.
  expect(container.querySelector("[data-test-dialog]")).toBeNull();
});

it("keeps ordinary Start for an open ticket", async () => {
  const card = createFactoryCard({ id: "card-1", status: "open", agentId: "main" });
  const { client, requests, sessionKey } = transitioned(card, "start");
  const onOpenSession = vi.fn();
  const { button } = mountStart(card, { client, onOpenSession });

  expect(button.textContent?.trim()).toBe("Start");
  expect(button.getAttribute("aria-label")).toBe("Start work");

  button.click();
  await waitForFast(() => expect(onOpenSession).toHaveBeenCalledWith({ sessionKey }));
  expect(requests).toEqual([
    { method: "factory.cards.comments", params: { issueId: card.id } },
    { method: "factory.cards.start", params: { id: card.id } },
  ]);
});

it("retains Resume for a blocked report with explanatory text only", async () => {
  const card = createFactoryCard({ id: "card-1", status: "blocked", agentId: "main" });
  const requests: string[] = [];
  const client = createFactoryTestClient((method) => {
    requests.push(method);
    if (method === "factory.cards.comments") {
      return {
        comments: [{
          id: "blocked-1",
          text: "PROGRESS: BLOCKED: TEXT: Waiting for an external approval",
          createdAt: "2026-01-01T00:00:00Z",
        }],
      };
    }
    if (method === "factory.cards.resume") {
      return {
        card: { ...card, status: "in_progress", updatedAt: 2 },
        sessionKey: "agent:main:resumed",
        resolution: "created",
      };
    }
    throw new Error(`Unexpected request: ${method}`);
  });
  const onOpenSession = vi.fn();
  const { button } = mountStart(card, { client, onOpenSession }, false);

  button.click();
  await waitForFast(() => expect(onOpenSession).toHaveBeenCalledOnce());
  expect(requests).toEqual(["factory.cards.comments", "factory.cards.resume"]);
});

it("sends Resume when the current blocked report is fully answered", async () => {
  const card = createFactoryCard({ id: "card-1", status: "blocked", agentId: "main" });
  const requests: string[] = [];
  const client = createFactoryTestClient((method) => {
    requests.push(method);
    if (method === "factory.cards.comments") {
      return {
        comments: [
          {
            id: "answer-2",
            text: "PROGRESS: BLOCKED: ANSWER: 2: Use staging",
            createdAt: "2026-01-01T00:02:00Z",
          },
          {
            id: "answer-1",
            text: "PROGRESS: BLOCKED: ANSWER: 1: Use the checked-in kubeconfig",
            createdAt: "2026-01-01T00:01:00Z",
          },
          {
            id: "blocked-1",
            text: [
              "PROGRESS: BLOCKED: TEXT: Waiting for access details",
              "PROGRESS: BLOCKED: QUESTION: Which kubeconfig?",
              "PROGRESS: BLOCKED: QUESTION: Which environment?",
            ].join("\n"),
            createdAt: "2026-01-01T00:00:00Z",
          },
        ],
      };
    }
    if (method === "factory.cards.resume") {
      return {
        card,
        sessionKey: "agent:main:resumed",
        resolution: "resumed",
      };
    }
    throw new Error(`Unexpected request: ${method}`);
  });
  const onOpenSession = vi.fn();
  const { button } = mountStart(card, { client, onOpenSession }, false);

  button.click();
  await waitForFast(() => expect(onOpenSession).toHaveBeenCalledOnce());
  expect(requests).toEqual(["factory.cards.comments", "factory.cards.resume"]);
});

for (const scenario of [
  { surface: "detail with no session", detail: true },
  { surface: "board with no session", detail: false },
  { surface: "active linked session", detail: false, live: true },
  { surface: "idle linked session", detail: false, live: false },
] as const) {
  it(`focuses Progress for ${scenario.surface} Resume when questions remain`, async () => {
    const card = createFactoryCard({ id: "card-1", status: "blocked", agentId: "main" });
    const methods: string[] = [];
    const client = createFactoryTestClient((method) => {
      methods.push(method);
      if (method === "factory.cards.comments") {
        return {
          comments: [{
            id: "blocked-1",
            text: "PROGRESS: BLOCKED: QUESTION: Which token?",
            createdAt: "2026-01-01T00:00:00Z",
          }],
        };
      }
      throw new Error(`Unexpected request: ${method}`);
    });
    const linkedSession = scenario.live === undefined ? [] : [{
      key: "agent:main:linked",
      hasActiveRun: scenario.live,
      status: scenario.live ? "running" : "idle",
      pluginExtensions: [{
        pluginId: "factory",
        namespace: "ticket",
        value: {
          schemaVersion: 1,
          workspaceId: "alpha",
          ticketId: card.id,
          launchSource: "manual",
          startedAt: "",
        },
      }],
    }];
    const { button, state, container } = mountStart(
      card,
      { client, sessions: linkedSession },
      scenario.detail,
    );
    const progress = document.createElement("button");
    progress.id = "factory-detail-tab-progress";
    progress.tabIndex = 0;
    container.append(progress);

    button.click();
    await waitForFast(() => expect(state.detailCardId).toBe(card.id));
    expect(state.detailTab).toBe("progress");
    expect(methods).toEqual(["factory.cards.comments"]);
    await waitForFast(() => expect(document.activeElement).toBe(progress));
  });
}

it("keeps Resume in the answer flow when the current report is only partly answered", async () => {
  const card = createFactoryCard({ id: "card-1", status: "blocked", agentId: "main" });
  const methods: string[] = [];
  const client = createFactoryTestClient((method) => {
    methods.push(method);
    if (method === "factory.cards.comments") {
      return {
        comments: [
          {
            id: "answer-1",
            text: "PROGRESS: BLOCKED: ANSWER: 1: Use staging",
            createdAt: "2026-01-01T00:01:00Z",
          },
          {
            id: "blocked-1",
            text: [
              "PROGRESS: BLOCKED: QUESTION: Which environment?",
              "PROGRESS: BLOCKED: QUESTION: Which token?",
            ].join("\n"),
            createdAt: "2026-01-01T00:00:00Z",
          },
        ],
      };
    }
    throw new Error(`Unexpected request: ${method}`);
  });
  const { button, state, container } = mountStart(card, { client }, false);
  const progress = document.createElement("button");
  progress.id = "factory-detail-tab-progress";
  container.append(progress);

  button.click();
  await waitForFast(() => expect(state.detailCardId).toBe(card.id));
  expect(state.detailTab).toBe("progress");
  expect(methods).toEqual(["factory.cards.comments"]);
});

it("reports an unusable legacy link instead of replacing it", () => {
  const card = createFactoryCard({
    id: "card-1",
    status: "blocked",
    agentId: "main",
    sessionKey: "subagent:legacy-link",
  });
  const client = createFactoryTestClient(() => {
    throw new Error("A disabled control must not write");
  });
  const { button } = mountStart(card, { client, sessionResolution: { key: "subagent:legacy-link", status: "unknown" } });

  expect(button.textContent?.trim()).toBe("Resume");
  expect(button.getAttribute("aria-label")).toBe("Resume work");
  expect(button.disabled).toBe(true);
  expect(button.getAttribute("title")).toContain("A session is already linked");
  expect(button.getAttribute("aria-description")).toBe(button.getAttribute("title"));
});

it("keeps the Start wording on an in-progress ticket", () => {
  const card = createFactoryCard({ id: "card-1", status: "in_progress", agentId: "main" });
  const { button } = mountStart(card);
  expect(button.textContent?.trim()).toBe("Start");
  expect(button.getAttribute("aria-label")).toBe("Start work");
});

it("keeps a short localized Start label and the refusal in the tooltip", async () => {
  await loadMessages("es");
  const card = createFactoryCard({
    id: "card-1",
    status: "open",
    agentId: "main",
    sessionKey: "agent:main:unknown",
  });
  const { button } = mountStart(card, {
    client: createFactoryTestClient(() => {
      throw new Error("A disabled control must not write");
    }),
    sessionResolution: { key: "agent:main:unknown", status: "unknown" },
  }, true, "es");

  expect(button.textContent?.trim()).toBe("Iniciar");
  expect(button.getAttribute("aria-label")).toBe("Iniciar trabajo");
  expect(button.disabled).toBe(true);
  expect(button.title).toContain("A session is already linked");
  expect(button.getAttribute("aria-description")).toBe(button.title);
});
