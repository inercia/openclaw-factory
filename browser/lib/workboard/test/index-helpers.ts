import { vi } from "vitest";
import type { GatewayBrowserClient } from "../../../api/gateway.ts";
import type { GatewaySessionRow } from "../../../api/types.ts";
import type { FactoryCard } from "../types.ts";

type RequestHandler = (method: string, params: unknown) => unknown;
type RequestResponses = Record<string, unknown> | RequestHandler;

export type FactoryTestClient = GatewayBrowserClient & {
  request: ReturnType<typeof vi.fn<RequestHandler>>;
};

export function createFactoryTestClient(responses: RequestResponses): FactoryTestClient {
  const request = vi.fn(async (method: string, params: unknown) =>
    typeof responses === "function" ? responses(method, params) : responses[method],
  );
  return { request } as unknown as FactoryTestClient;
}

export function createFactoryCard(overrides: Partial<FactoryCard> = {}): FactoryCard {
  const title = overrides.title ?? "Build board";
  return {
    id: "card-1",
    title,
    status: "open",
    priority: "normal",
    labels: [],
    position: 1000,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

export function createFactoryExecution(
  overrides: Partial<NonNullable<FactoryCard["execution"]>> = {},
): NonNullable<FactoryCard["execution"]> {
  return {
    id: "exec-1",
    kind: "agent-session",
    engine: "codex",
    mode: "autonomous",
    status: "in_progress",
    model: "openai/gpt-5.5",
    sessionKey: "agent:main:dashboard:1",
    startedAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

export function createGatewaySession(
  overrides: Partial<GatewaySessionRow> = {},
): GatewaySessionRow {
  return {
    key: "agent:main:dashboard:1",
    kind: "direct",
    updatedAt: Date.now(),
    displayName: "Dashboard session",
    hasActiveRun: true,
    status: "in_progress",
    ...overrides,
  };
}
