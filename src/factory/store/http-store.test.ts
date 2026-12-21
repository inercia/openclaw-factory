import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createHttpStoreClient, HttpStoreClient } from "./http-store.ts";
import { FactoryReadError, type FactoryReadRequest } from "./runner.ts";
import type { FactoryStoreClient } from "./store-client.ts";
import { WorkspaceRegistry } from "./workspaces.ts";
import type { FactoryWriteRequest } from "./write-commands.ts";
import { readStoreTransportConfig } from "./store-transport-config.ts";

interface Recorded {
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly body: unknown;
}

interface Reply {
  readonly status?: number;
  readonly contentType?: string;
  readonly body?: unknown;
  readonly raw?: string;
}

type Handler = (request: Recorded) => Reply | Promise<Reply>;

const servers: Server[] = [];

async function fakeServer(
  handler: Handler,
  port = 0,
): Promise<{ baseUrl: string; port: number; requests: Recorded[]; server: Server }> {
  const requests: Recorded[] = [];
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const text = Buffer.concat(chunks).toString("utf8");
    const recorded: Recorded = {
      method: req.method ?? "GET",
      path: url.pathname,
      query: url.searchParams,
      body: text ? JSON.parse(text) : undefined,
    };
    requests.push(recorded);
    const reply = await handler(recorded);
    const raw = reply.raw !== undefined ? reply.raw : JSON.stringify(reply.body ?? {});
    res.statusCode = reply.status ?? 200;
    res.setHeader("content-type", reply.contentType ?? "application/json");
    res.end(raw);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${address.port}`, port: address.port, requests, server };
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) => new Promise<void>((resolve) => server.close(() => resolve())),
    ),
  );
});

const CAPABILITIES = [
  "issues.list",
  "issues.get",
  "issues.update",
  "issues.create",
  "issues.addComment",
  "ready.list",
  "config.list",
];

function contextBody(capabilities: readonly string[] = CAPABILITIES): unknown {
  return {
    api_version: "v0",
    bd_version: "1.3.4",
    schema_version: 7,
    backend: "dolt",
    dolt_mode: "server",
    database: "beads",
    project_id: "proj-1",
    capabilities,
  };
}

function clientFor(baseUrl: string, extra: Partial<Parameters<typeof createHttpStoreClient>[0]> = {}) {
  return createHttpStoreClient({
    baseUrls: new Map([["board", baseUrl]]),
    actor: "programador",
    ...extra,
  });
}

function fakeFallback(): {
  client: FactoryStoreClient;
  read: ReturnType<typeof vi.fn>;
  write: ReturnType<typeof vi.fn>;
} {
  const read = vi.fn(async <T,>(_workspaceId: string, _request: FactoryReadRequest) => ({
    ok: true as const,
    value: [] as unknown as T,
    durationMs: 3,
  }));
  const write = vi.fn(async () => ({ ok: true as const, value: null, durationMs: 3 }));
  return {
    read,
    write,
    client: {
      transport: {
        kind: "cli",
        capabilities: { reads: true, writes: true, changeStream: false, concurrentAccess: false },
      },
      read: read as unknown as FactoryStoreClient["read"],
      write: write as unknown as FactoryStoreClient["write"],
      probe: async () => ({ ok: true as const, value: { version: "1.3.4" }, durationMs: 1 }),
    },
  };
}

function errorOf(result: { ok: boolean; error?: unknown }): FactoryReadError {
  expect(result.ok).toBe(false);
  const error = (result as { error?: unknown }).error;
  expect(error).toBeInstanceOf(FactoryReadError);
  return error as FactoryReadError;
}

describe("HttpStoreClient reads", () => {
  it("reports CLI until auto provisioning binds an HTTP endpoint", async () => {
    const baseUrls = new Map<string, string>();
    const fallback = fakeFallback();
    const client = createHttpStoreClient({ baseUrls, fallback: fallback.client });

    expect(client.transport).toEqual(fallback.client.transport);
    const deferred = await client.read("board", { command: "list" });
    expect(deferred.ok).toBe(true);
    expect(fallback.read).toHaveBeenCalledTimes(1);

    const { baseUrl } = await fakeServer((request) => {
      if (request.path === "/v0/beads/context") return { body: contextBody() };
      return { body: { items: [], has_more: false } };
    });
    baseUrls.set("board", baseUrl);
    client.invalidate("board");
    const served = await client.read("board", { command: "list" });
    expect(served.ok).toBe(true);
    expect(client.transport.kind).toBe("http");
    expect(client.transport.capabilities.reads).toBe(true);
  });

  it("probes capabilities from /v0/beads/context and reports the transport", async () => {
    const { baseUrl, requests } = await fakeServer((request) => {
      if (request.path === "/v0/beads/context") return { body: contextBody() };
      if (request.path === "/v0/beads/issues") return { body: { items: [], has_more: false } };
      return { status: 404, body: {} };
    });
    const logs: string[] = [];
    const client = clientFor(baseUrl, { log: (message) => logs.push(message) });

    expect(client.transport.capabilities.probed).toBe(false);
    const probe = await client.probe("board");
    expect(probe.ok).toBe(true);
    if (probe.ok) {
      expect(probe.value).toMatchObject({ version: "1.3.4", projectId: "proj-1", schemaVersion: 7 });
    }
    expect(requests).toHaveLength(1);

    const list = await client.read("board", { command: "list" });
    expect(list.ok).toBe(true);
    expect(client.transport.kind).toBe("http");
    expect(client.transport.capabilities.reads).toBe(true);
    expect(client.transport.capabilities.writes).toBe(true);
    expect(logs.some((line) => line.includes("store transport http"))).toBe(true);
  });

  it("lists issues and ready work through their v0 pages", async () => {
    const { baseUrl, requests } = await fakeServer((request) => {
      if (request.path === "/v0/beads/context") return { body: contextBody() };
      if (request.path === "/v0/beads/issues") return { body: { items: [{ id: "ob-1" }], has_more: false } };
      if (request.path === "/v0/beads/ready") return { body: { items: [{ id: "ob-2" }], has_more: false } };
      return { status: 404, body: {} };
    });
    const client = clientFor(baseUrl);

    const list = await client.read("board", { command: "list" });
    expect(list).toMatchObject({ ok: true, value: [{ id: "ob-1" }] });
    const ready = await client.read("board", { command: "ready" });
    expect(ready).toMatchObject({ ok: true, value: [{ id: "ob-2" }] });

    const listRequest = requests.find((entry) => entry.path === "/v0/beads/issues");
    expect(listRequest?.query.get("all")).toBe("true");
    expect(listRequest?.query.get("limit")).toBe("0");
    const readyRequest = requests.find((entry) => entry.path === "/v0/beads/ready");
    expect(readyRequest?.query.get("limit")).toBe("0");
  });

  it("wraps one issue in the CLI array shape and asks for comments and dependents", async () => {
    const issue = { id: "ob-7", title: "T", status: "open", issue_type: "task", priority: 1 };
    const { baseUrl, requests } = await fakeServer((request) => {
      if (request.path === "/v0/beads/context") return { body: contextBody() };
      if (request.path === "/v0/beads/issues/ob-7") {
        return { body: { ...issue, comments: [{ id: "c1", text: "hi", created_at: "2026-01-01T00:00:00Z" }] } };
      }
      return { status: 404, body: {} };
    });
    const client = clientFor(baseUrl);

    const show = await client.read<unknown[]>("board", { command: "show", id: "ob-7" });
    expect(show.ok).toBe(true);
    if (show.ok) {
      expect(Array.isArray(show.value)).toBe(true);
      expect(show.value[0]).toMatchObject({ id: "ob-7" });
    }
    const detail = requests.find((entry) => entry.path === "/v0/beads/issues/ob-7" && entry.query.has("include_comments"));
    expect(detail?.query.get("include_dependents")).toBe("true");

    const comments = await client.read("board", { command: "comments", id: "ob-7" });
    expect(comments).toMatchObject({ ok: true, value: [{ id: "c1", text: "hi" }] });
  });

  it("maps children onto the parent filter and rejects an unsafe id", async () => {
    const { baseUrl, requests } = await fakeServer((request) => {
      if (request.path === "/v0/beads/context") return { body: contextBody() };
      if (request.path === "/v0/beads/issues") {
        return { body: { items: [{ id: "ob-8", title: "child", status: "open" }], has_more: false } };
      }
      return { status: 404, body: {} };
    });
    const client = clientFor(baseUrl);

    const children = await client.read("board", { command: "children", id: "ob-7" });
    expect(children).toMatchObject({ ok: true, value: [{ id: "ob-8" }] });
    const listRequest = requests.find((entry) => entry.path === "/v0/beads/issues");
    expect(listRequest?.query.get("parent")).toBe("ob-7");

    const unsafe = await client.read("board", { command: "show", id: "../../etc/passwd" });
    const error = errorOf(unsafe);
    expect(error.code).toBe("invalid_request");
  });

  it("converts the config list into the CLI flat map", async () => {
    const { baseUrl } = await fakeServer((request) => {
      if (request.path === "/v0/beads/context") return { body: contextBody() };
      if (request.path === "/v0/beads/config") {
        return { body: [{ key: "custom.delivery.integration.handoff", value: "staged" }] };
      }
      return { status: 404, body: {} };
    });
    const client = clientFor(baseUrl);
    const config = await client.read("board", { command: "config" });
    expect(config).toMatchObject({
      ok: true,
      value: { "custom.delivery.integration.handoff": "staged" },
    });
  });

  it("unwraps the paged config envelope returned by bd serve", async () => {
    const { baseUrl } = await fakeServer((request) => {
      if (request.path === "/v0/beads/context") return { body: contextBody() };
      if (request.path === "/v0/beads/config") {
        return {
          body: {
            has_more: false,
            items: [
              { key: "custom.delivery.initialized", value: "true" },
              { key: "custom.delivery.revision", value: "v1:abc" },
            ],
          },
        };
      }
      return { status: 404, body: {} };
    });
    const client = clientFor(baseUrl);
    const config = await client.read("board", { command: "config" });
    expect(config).toMatchObject({
      ok: true,
      value: {
        "custom.delivery.initialized": "true",
        "custom.delivery.revision": "v1:abc",
      },
    });
  });
});

describe("HttpStoreClient error mapping", () => {
  const cases: Array<{ status: number; body: unknown; code: string }> = [
    { status: 404, body: { status: 404, code: "not_found", detail: "no such issue" }, code: "not_found" },
    { status: 400, body: { status: 400, code: "invalid_argument", detail: "bad", param: "limit" }, code: "invalid_request" },
    { status: 409, body: { status: 409, code: "precondition_failed", detail: "stale" }, code: "conflict" },
    { status: 409, body: { status: 409, code: "already_claimed" }, code: "conflict" },
    { status: 503, body: { status: 503, code: "busy", detail: "try later" }, code: "store_locked" },
    { status: 500, body: { status: 500, code: "internal" }, code: "command_failed" },
  ];

  for (const entry of cases) {
    it(`maps HTTP ${entry.status} ${String((entry.body as { code?: string }).code)} to ${entry.code}`, async () => {
      const { baseUrl } = await fakeServer((request) => {
        if (request.path === "/v0/beads/context") return { body: contextBody() };
        return { status: entry.status, contentType: "application/problem+json", body: entry.body };
      });
      const client = clientFor(baseUrl);
      const error = errorOf(await client.read("board", { command: "list" }));
      expect(error.code).toBe(entry.code);
    });
  }

  it("refuses a body that is not JSON", async () => {
    const { baseUrl } = await fakeServer((request) => {
      if (request.path === "/v0/beads/context") return { body: contextBody() };
      return { raw: "not json", contentType: "application/json" };
    });
    const client = clientFor(baseUrl);
    const error = errorOf(await client.read("board", { command: "list" }));
    expect(error.code).toBe("invalid_output");
  });

  it("enforces the response byte budget", async () => {
    const { baseUrl } = await fakeServer((request) => {
      if (request.path === "/v0/beads/context") return { body: contextBody() };
      return { raw: JSON.stringify({ items: [], padding: "x".repeat(4000) }) };
    });
    const client = clientFor(baseUrl, { budgets: { maxStdoutBytes: 1024 } });
    const error = errorOf(await client.read("board", { command: "list" }));
    expect(error.code).toBe("output_too_large");
  });

  it("enforces the row budget", async () => {
    const { baseUrl } = await fakeServer((request) => {
      if (request.path === "/v0/beads/context") return { body: contextBody() };
      return { body: { items: [{ id: "a" }, { id: "b" }, { id: "c" }], has_more: false } };
    });
    const client = clientFor(baseUrl, { budgets: { maxRows: 2 } });
    const error = errorOf(await client.read("board", { command: "list" }));
    expect(error.code).toBe("row_limit");
  });

  it("aborts a request that exceeds its time budget", async () => {
    const { baseUrl } = await fakeServer(async (request) => {
      if (request.path === "/v0/beads/context") return { body: contextBody() };
      await new Promise((resolve) => setTimeout(resolve, 300));
      return { body: { items: [], has_more: false } };
    });
    const client = clientFor(baseUrl, { budgets: { timeoutMs: 50 } });
    const error = errorOf(await client.read("board", { command: "list" }));
    expect(error.code).toBe("timeout");
  });
});

describe("HttpStoreClient capability negotiation and fallback", () => {
  it("falls back to the CLI when the server does not advertise the operation", async () => {
    const { baseUrl } = await fakeServer((request) => {
      if (request.path === "/v0/beads/context") return { body: contextBody(["issues.list"]) };
      return { body: { items: [{ id: "http" }], has_more: false } };
    });
    const fallback = fakeFallback();
    const client = clientFor(baseUrl, { fallback: fallback.client });

    const ready = await client.read("board", { command: "ready" });
    expect(ready.ok).toBe(true);
    expect(fallback.read).toHaveBeenCalledWith("board", { command: "ready" });
  });

  it("falls back to the CLI for a server that is down, and never retries the probe", async () => {
    const fallback = fakeFallback();
    const client = clientFor("http://127.0.0.1:1", { fallback: fallback.client });
    const first = await client.read("board", { command: "list" });
    const second = await client.read("board", { command: "list" });
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(fallback.read).toHaveBeenCalledTimes(2);
  });

  it("fails loudly without a fallback", async () => {
    const { baseUrl } = await fakeServer((request) => {
      if (request.path === "/v0/beads/context") return { body: contextBody(["issues.list"]) };
      return { status: 404, body: {} };
    });
    const client = clientFor(baseUrl);
    const error = errorOf(await client.read("board", { command: "blocked" }));
    expect(error.code).toBe("invalid_request");
    expect(error.message).toContain("blocked");
  });
});

describe("HttpStoreClient writes", () => {
  it("sends the actor and the status guard in a PATCH", async () => {
    const { baseUrl, requests } = await fakeServer((request) => {
      if (request.path === "/v0/beads/context") return { body: contextBody() };
      if (request.method === "PATCH") return { body: { issue: { id: "ob-4" }, changed: true, revision: "9" } };
      return { status: 404, body: {} };
    });
    const client = clientFor(baseUrl);
    const result = await client.write("board", {
      kind: "status",
      id: "ob-4",
      status: "in_progress",
      expectedStatus: "open",
      reason: "started",
    });
    expect(result.ok).toBe(true);
    const patch = requests.find((entry) => entry.method === "PATCH");
    expect(patch?.path).toBe("/v0/beads/issues/ob-4");
    expect(patch?.body).toEqual({
      actor: "programador",
      expected_status: "open",
      patch: { status: "in_progress", append_notes: "started" },
    });
  });

  it("maps a plain field patch and refuses metadata edits without a fallback", async () => {
    const { baseUrl, requests } = await fakeServer((request) => {
      if (request.path === "/v0/beads/context") return { body: contextBody() };
      if (request.method === "PATCH") return { body: { changed: true, revision: "1" } };
      return { status: 404, body: {} };
    });
    const client = clientFor(baseUrl);
    const updated = await client.write("board", {
      kind: "update",
      id: "ob-4",
      expectedStatus: "open",
      patch: { title: "New", priority: 2, addLabels: ["x"] },
    });
    expect(updated.ok).toBe(true);
    const patch = requests.find((entry) => entry.method === "PATCH");
    expect(patch?.body).toMatchObject({
      actor: "programador",
      expected_status: "open",
      patch: { title: "New", priority: 2, add_labels: ["x"] },
    });

    const refused = await client.write("board", {
      kind: "update",
      id: "ob-4",
      expectedStatus: "open",
      patch: { repository: "/tmp/repo" },
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error.code).toBe("invalid_request");
  });

  it("appends a comment with the actor as author", async () => {
    const { baseUrl, requests } = await fakeServer((request) => {
      if (request.path === "/v0/beads/context") return { body: contextBody() };
      if (request.method === "POST") return { body: { id: "c-1" } };
      return { status: 404, body: {} };
    });
    const client = clientFor(baseUrl);
    const result = await client.write("board", { kind: "comment", id: "ob-4", text: "PROGRESS" });
    expect(result.ok).toBe(true);
    const post = requests.find((entry) => entry.method === "POST");
    expect(post?.path).toBe("/v0/beads/issues/ob-4/comments");
    expect(post?.body).toEqual({ author: "programador", text: "PROGRESS" });
  });

  it("overrides a comment author from a validated internal actor", async () => {
    const { baseUrl, requests } = await fakeServer((request) => {
      if (request.path === "/v0/beads/context") return { body: contextBody() };
      if (request.method === "POST") return { body: { id: "c-1" } };
      return { status: 404, body: {} };
    });
    const client = clientFor(baseUrl);
    const result = await client.write("board", {
      kind: "comment",
      id: "ob-4",
      actor: "openclaw-integrator:integration-123",
      text: "PROGRESS",
    });
    expect(result.ok).toBe(true);
    const post = requests.find((entry) => entry.method === "POST");
    expect(post?.body).toEqual({
      author: "openclaw-integrator:integration-123",
      text: "PROGRESS",
    });
  });

  it("refuses an invalid internal comment actor before sending HTTP", async () => {
    const { baseUrl, requests } = await fakeServer((request) => {
      if (request.path === "/v0/beads/context") return { body: contextBody() };
      return { status: 500, body: {} };
    });
    const client = clientFor(baseUrl);
    const result = await client.write("board", {
      kind: "comment",
      id: "ob-4",
      actor: "programador",
      text: "PROGRESS",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("invalid_request");
    expect(requests.filter((entry) => entry.method === "POST")).toHaveLength(0);
  });

  it("delegates a create that carries checkout intent to the CLI", async () => {
    const { baseUrl, requests } = await fakeServer((request) => {
      if (request.path === "/v0/beads/context") return { body: contextBody() };
      return { status: 500, body: {} };
    });
    const fallback = fakeFallback();
    const client = clientFor(baseUrl, { fallback: fallback.client });
    const result = await client.write("board", {
      kind: "create",
      title: "T",
      status: "open",
      repository: "/tmp/repo",
      worktreeMode: "managed",
    });
    expect(result.ok).toBe(true);
    expect(fallback.write).toHaveBeenCalledTimes(1);
    expect(requests.filter((entry) => entry.method === "POST")).toHaveLength(0);
  });

  it("does not retry a failed write", async () => {
    const { baseUrl, requests } = await fakeServer((request) => {
      if (request.path === "/v0/beads/context") return { body: contextBody() };
      if (request.method === "PATCH") {
        return { status: 409, contentType: "application/problem+json", body: { code: "precondition_failed" } };
      }
      return { status: 404, body: {} };
    });
    const client = clientFor(baseUrl);
    const result = await client.write("board", {
      kind: "status",
      id: "ob-4",
      status: "blocked",
      expectedStatus: "open",
    });
    expect(result.ok).toBe(false);
    expect(requests.filter((entry) => entry.method === "PATCH")).toHaveLength(1);
  });

  it("delegates closure to the CLI close command", async () => {
    const { baseUrl, requests } = await fakeServer((request) => {
      if (request.path === "/v0/beads/context") return { body: contextBody() };
      return { status: 500, body: {} };
    });
    const fallback = fakeFallback();
    const client = clientFor(baseUrl, { fallback: fallback.client });
    const request = {
      kind: "status" as const,
      id: "ob-4",
      status: "closed" as const,
      expectedStatus: "blocked" as const,
    };

    expect((await client.write("board", request)).ok).toBe(true);
    expect(fallback.write).toHaveBeenCalledWith("board", request);
    expect(requests.filter((entry) => entry.method === "PATCH")).toHaveLength(0);
  });

  it("refuses a write when the actor is missing", async () => {
    const { baseUrl } = await fakeServer(() => ({ body: contextBody() }));
    const client = createHttpStoreClient({
      baseUrls: new Map([["board", baseUrl]]),
      actor: "   ",
    });
    const result = await client.write("board", { kind: "comment", id: "ob-4", text: "x" });
    expect(result.ok).toBe(false);
  });
});

describe("store.transport configuration", () => {
  it("defaults to auto and keeps an absent endpoint provisionable", () => {
    expect(readStoreTransportConfig({})).toEqual({
      config: {
        transport: "auto",
        writeTransport: "cli",
        http: { portBase: 7331, portWindow: 100, baseUrls: {}, serve: { enabled: true } },
      },
    });
    expect(readStoreTransportConfig({ http: { baseUrls: { board: "http://127.0.0.1:7331" } } })).toEqual({
      config: {
        transport: "auto",
        writeTransport: "cli",
        http: {
          portBase: 7331,
          portWindow: 100,
          baseUrls: { board: "http://127.0.0.1:7331" },
          serve: { enabled: true },
        },
      },
    });
    expect(readStoreTransportConfig({ http: { baseUrls: {} } })).toEqual({
      config: {
        transport: "auto",
        writeTransport: "cli",
        http: { portBase: 7331, portWindow: 100, baseUrls: {}, serve: { enabled: true } },
      },
    });
  });

  it("accepts loopback endpoints for http and auto", () => {
    const http = readStoreTransportConfig({
      transport: "http",
      http: { baseUrls: { board: "http://127.0.0.1:7331/" }, actor: "programador", timeoutMs: 5000 },
    });
    expect(http.error).toBeUndefined();
    expect(http.config?.transport).toBe("http");
    expect(http.config?.http?.baseUrls.board).toBe("http://127.0.0.1:7331");
    expect(readStoreTransportConfig({ transport: "auto", http: { baseUrls: { b: "http://[::1]:9" } } }).error)
      .toBeUndefined();
  });

  it("rejects non-loopback addresses and credentials", () => {
    expect(
      readStoreTransportConfig({ transport: "http", http: { baseUrls: { b: "http://10.0.0.5:7331" } } }).error,
    ).toContain("loopback");
    expect(
      readStoreTransportConfig({ transport: "http", http: { baseUrls: { b: "https://127.0.0.1:7331" } } }).error,
    ).toContain("http");
    expect(
      readStoreTransportConfig({ transport: "http", http: { baseUrls: { b: "http://u:p@127.0.0.1:7331" } } }).error,
    ).toContain("credentials");
    expect(readStoreTransportConfig({ transport: "http" }).config).toEqual({
      transport: "http",
      writeTransport: "cli",
      http: { portBase: 7331, portWindow: 100, baseUrls: {}, serve: { enabled: true } },
    });
    expect(readStoreTransportConfig({ transport: "carrier-pigeon" }).error).toContain("store.transport");
  });

  it("rejects a bad timeout and actor", () => {
    expect(
      readStoreTransportConfig({
        transport: "http",
        http: { baseUrls: { b: "http://127.0.0.1:1" }, timeoutMs: 10 },
      }).error,
    ).toContain("timeoutMs");
    expect(
      readStoreTransportConfig({
        transport: "http",
        http: { baseUrls: { b: "http://127.0.0.1:1" }, actor: "bad\nactor" },
      }).error,
    ).toContain("control characters");
  });
});


describe("HttpStoreClient supervised endpoint behaviour", () => {
  const closeServer = (server: Server): Promise<void> =>
    new Promise<void>((resolve) => server.close(() => resolve()));

  it("degrades a read to the CLI when a healthy endpoint dies, and recovers on invalidate", async () => {
    const first = await fakeServer((request) => {
      if (request.path === "/v0/beads/context") return { body: contextBody() };
      return { body: { items: [{ id: "http" }], has_more: false } };
    });
    const fallback = fakeFallback();
    const client = clientFor(first.baseUrl, { fallback: fallback.client, recoveryProbeMs: 60_000 });

    const served = await client.read("board", { command: "list" });
    expect(served.ok).toBe(true);
    expect(fallback.read).not.toHaveBeenCalled();
    expect(client.transport.kind).toBe("http");

    await closeServer(first.server);
    const degraded = await client.read("board", { command: "list" });
    expect(degraded.ok).toBe(true);
    expect(fallback.read).toHaveBeenCalledTimes(1);
    expect(client.transport.kind).toBe("cli");

    // The endpoint comes back, but the recovery window keeps the fallback.
    const second = await fakeServer((request) => {
      if (request.path === "/v0/beads/context") return { body: contextBody() };
      return { body: { items: [{ id: "http-again" }], has_more: false } };
    }, first.port);
    const stillDegraded = await client.read("board", { command: "list" });
    expect(stillDegraded.ok).toBe(true);
    expect(fallback.read).toHaveBeenCalledTimes(2);

    // The lifecycle supervisor invalidates after a start or adoption.
    client.invalidate("board");
    const recovered = await client.read("board", { command: "list" });
    expect(recovered.ok).toBe(true);
    expect(fallback.read).toHaveBeenCalledTimes(2);
    expect(second.requests.some((entry) => entry.path === "/v0/beads/issues")).toBe(true);
    expect(client.transport.kind).toBe("http");
  });

  it("never delegates a write after a transport failure", async () => {
    const first = await fakeServer((request) => {
      if (request.path === "/v0/beads/context") return { body: contextBody() };
      return { body: { items: [], has_more: false } };
    });
    const fallback = fakeFallback();
    const client = clientFor(first.baseUrl, { fallback: fallback.client });
    expect((await client.read("board", { command: "list" })).ok).toBe(true);

    await closeServer(first.server);
    const written = await client.write("board", {
      kind: "status",
      id: "ob-4",
      status: "blocked",
      expectedStatus: "open",
    });
    expect(written.ok).toBe(false);
    expect(fallback.write).not.toHaveBeenCalled();
  });

  it("bounds concurrent requests and reports its own queue", async () => {
    let active = 0;
    let maxActive = 0;
    const { baseUrl } = await fakeServer(async (request) => {
      if (request.path === "/v0/beads/context") return { body: contextBody() };
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 60));
      active -= 1;
      return { body: { items: [], has_more: false } };
    });
    const client = clientFor(baseUrl, { concurrency: { maxConcurrent: 2, maxQueue: 10 } });

    const reads = Array.from({ length: 5 }, () =>
      client.read("board", { command: "list" }),
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(client.stats().queued).toBeGreaterThan(0);
    const results = await Promise.all(reads);
    expect(results.every((result) => result.ok)).toBe(true);
    expect(maxActive).toBeLessThanOrEqual(2);
    expect(client.stats()).toEqual({ active: 0, queued: 0 });
  });
});
describe("HttpStoreClient lifecycle", () => {
  it("closes the fallback and reports unknown workspaces", async () => {
    const close = vi.fn(async () => undefined);
    const fallback = fakeFallback();
    const client = new HttpStoreClient({
      baseUrls: new Map(),
      fallback: { ...fallback.client, close },
    });
    const result = await client.read("missing", { command: "list" });
    expect(result.ok).toBe(true);
    expect(fallback.read).toHaveBeenCalledWith("missing", { command: "list" });
    await client.close();
    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe("workspace identity over bd serve v0", () => {
  it.each([
    { name: "matching store", remote: {}, local: {}, code: undefined },
    { name: "foreign project", remote: { project_id: "12345679" }, local: {}, code: "invalid_output" },
    { name: "foreign database", remote: { database: "other" }, local: {}, code: "invalid_output" },
    { name: "foreign cwd", remote: { cwd_repo_root: tmpdir() }, local: {}, code: "invalid_output" },
    { name: "explicit remote redirect", remote: { is_redirected: true }, local: {}, code: "invalid_output" },
    { name: "local redirect", remote: {}, local: { is_redirected: true }, code: "store_redirected" },
    { name: "local worktree", remote: {}, local: { is_worktree: true }, code: "store_worktree" },
    { name: "missing local proof", remote: {}, local: { is_redirected: undefined }, code: "invalid_store_payload" },
  ])("checks $name with no data fallback", async ({ remote, local, code }) => {
    const root = mkdtempSync(join(tmpdir(), "factory-http-identity-"));
    const beadsDir = join(root, ".beads");
    mkdirSync(beadsDir);
    try {
      const context = {
        bd_version: "1.3.4", schema_version: 1, dolt_mode: "server",
        database: "beads", project_id: "12345678", beads_dir: beadsDir, repo_root: root,
      };
      const { baseUrl } = await fakeServer(() => ({ body: { ...context, ...remote } }));
      const read = vi.fn(async <T,>(_id: string, request: FactoryReadRequest) => ({
        ok: true as const,
        value: (request.command === "where" ? { path: beadsDir } : {
          ...context, cwd_repo_root: root, is_redirected: false, is_worktree: false, ...local,
        }) as T,
        durationMs: 1,
      }));
      const client = clientFor(baseUrl, { identityReader: { read } });
      const registry = WorkspaceRegistry.create({ executable: "bd", workspaces: { board: root } });
      if (code) await expect(registry.verify("board", client)).rejects.toMatchObject({ code });
      else await expect(registry.verify("board", client)).resolves.toMatchObject({
        identity: { projectId: "12345678" },
      });
      expect(read.mock.calls.map(([, request]) => request.command)).toEqual(["where", "context"]);
      const result = await client.read("board", { command: "statuses" });
      expect(result).toMatchObject({ ok: false, error: { code: "invalid_request" } });
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("uses the CLI fallback as the identity reader when none is configured", async () => {
    const root = mkdtempSync(join(tmpdir(), "factory-http-identity-fallback-"));
    const beadsDir = join(root, ".beads");
    mkdirSync(beadsDir);
    try {
      const context = {
        bd_version: "1.3.4", schema_version: 1, dolt_mode: "server",
        database: "beads", project_id: "12345678", beads_dir: beadsDir, repo_root: root,
      };
      const { baseUrl } = await fakeServer(() => ({ body: context }));
      const read = vi.fn(async <T,>(_id: string, request: FactoryReadRequest) => ({
        ok: true as const,
        value: (request.command === "where" ? { path: beadsDir } : {
          ...context, cwd_repo_root: root, is_redirected: false, is_worktree: false,
        }) as T,
        durationMs: 1,
      }));
      const fallback = {
        transport: {
          kind: "cli" as const,
          capabilities: { reads: true, writes: true, changeStream: false, concurrentAccess: false },
        },
        read: read as unknown as FactoryStoreClient["read"],
        write: vi.fn() as unknown as FactoryStoreClient["write"],
        probe: async () => ({ ok: true as const, value: { version: "1.3.4" }, durationMs: 1 }),
      };
      const client = clientFor(baseUrl, { fallback });
      const registry = WorkspaceRegistry.create({ executable: "bd", workspaces: { board: root } });
      await expect(registry.verify("board", client)).resolves.toMatchObject({
        identity: { projectId: "12345678" },
      });
      expect(read.mock.calls.map(([, request]) => request.command)).toEqual(["where", "context"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reuses the local identity proof within its budget and refreshes after invalidate", async () => {
    const root = mkdtempSync(join(tmpdir(), "factory-http-identity-cache-"));
    const beadsDir = join(root, ".beads");
    mkdirSync(beadsDir);
    try {
      const context = {
        bd_version: "1.3.4", schema_version: 1, dolt_mode: "server",
        database: "beads", project_id: "12345678", beads_dir: beadsDir, repo_root: root,
      };
      const { baseUrl, requests } = await fakeServer(() => ({ body: context }));
      const read = vi.fn(async <T,>(_id: string, request: FactoryReadRequest) => ({
        ok: true as const,
        value: (request.command === "where" ? { path: beadsDir } : {
          ...context, cwd_repo_root: root, is_redirected: false, is_worktree: false,
        }) as T,
        durationMs: 1,
      }));
      const client = clientFor(baseUrl, { identityReader: { read } });
      const registry = WorkspaceRegistry.create({ executable: "bd", workspaces: { board: root } });

      await registry.verify("board", client);
      await registry.verify("board", client);
      expect(read).toHaveBeenCalledTimes(2);
      // The endpoint is still consulted: the proof is cached, not the answer shape.
      expect(requests.filter((request) => request.path === "/v0/beads/context")).toHaveLength(2);

      client.invalidate("board");
      await registry.verify("board", client);
      expect(read).toHaveBeenCalledTimes(4);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
