import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import { HttpStoreClient } from "./http-store.ts";
import { buildChildEnvironment } from "./runner.ts";
import type { FactoryStoreClient } from "./store-client.ts";
import { decodeWriteOutcome } from "./write-commands.ts";
import type { FactoryWriteRequest } from "./write-commands.ts";

interface Recorded {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
}

type Handler = (request: Recorded) => { status?: number; body?: unknown; raw?: string };

const servers: Server[] = [];

async function fakeServer(handler: Handler): Promise<{ baseUrl: string; requests: Recorded[] }> {
  const requests: Recorded[] = [];
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const text = Buffer.concat(chunks).toString("utf8");
    const recorded: Recorded = {
      method: req.method ?? "GET",
      path: url.pathname,
      body: text ? JSON.parse(text) : undefined,
    };
    requests.push(recorded);
    const reply = handler(recorded);
    res.statusCode = reply.status ?? 200;
    res.setHeader("content-type", "application/json");
    res.end(reply.raw ?? JSON.stringify(reply.body ?? {}));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}`, requests };
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
});

const CAPABILITIES = ["issues.list", "issues.get", "issues.update", "issues.create", "issues.addComment"];

function contextBody(): unknown {
  return { api_version: "v0", bd_version: "1.3.4", schema_version: 7, project_id: "proj-1", capabilities: CAPABILITIES };
}

function clientFor(baseUrl: string, fallback?: FactoryStoreClient) {
  return new HttpStoreClient({
    baseUrls: new Map([["board", baseUrl]]),
    actor: "openclaw-factory-plugin",
    ...(fallback ? { fallback } : {}),
  });
}

function fakeFallback(): { client: FactoryStoreClient; write: ReturnType<typeof vi.fn> } {
  const write = vi.fn(async () => ({ ok: true as const, value: null, durationMs: 3 }));
  return {
    write,
    client: {
      transport: {
        kind: "cli",
        capabilities: { reads: true, writes: true, changeStream: false, concurrentAccess: false },
      },
      read: (async <T,>() => ({ ok: true as const, value: [] as unknown as T, durationMs: 1 })) as unknown as FactoryStoreClient["read"],
      write: write as unknown as FactoryStoreClient["write"],
      probe: async () => ({ ok: true as const, value: { version: "1.3.4" }, durationMs: 1 }),
    },
  };
}

describe("write parity across transports", () => {
  it("reports a guard mismatch as the same conflict code on CLI and HTTP", async () => {
    // CLI: bd exits 13 when --if-status or --if-assignee does not match.
    expect(decodeWriteOutcome({ stdout: "", stderr: "status mismatch: ob-4", exitCode: 13 }))
      .toMatchObject({ ok: false, code: "conflict" });

    const { baseUrl, requests } = await fakeServer((request) => {
      if (request.path === "/v0/beads/context") return { body: contextBody() };
      return {
        status: 409,
        body: { code: "precondition_failed", detail: "assignee mismatch: ob-4" },
      };
    });
    const client = clientFor(baseUrl);
    const result = await client.write("board", {
      kind: "assign",
      id: "ob-4",
      assignee: "programador",
      expectedAssignee: "someone-else",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("conflict");
    const patches = requests.filter((entry) => entry.method === "PATCH");
    expect(patches).toHaveLength(1);
    expect(patches[0]?.body).toMatchObject({
      actor: "openclaw-factory-plugin",
      expected_assignee: "someone-else",
      patch: { assignee: "programador" },
    });
  });

  it("uses the same default actor as the CLI bridge and refuses a blank one", async () => {
    expect(buildChildEnvironment({}).BEADS_ACTOR).toBe("openclaw-factory-plugin");

    const { baseUrl, requests } = await fakeServer((request) => {
      if (request.path === "/v0/beads/context") return { body: contextBody() };
      return { body: { changed: true } };
    });
    const unnamed = new HttpStoreClient({ baseUrls: new Map([["board", baseUrl]]) });
    const written = await unnamed.write("board", { kind: "comment", id: "ob-4", text: "PROGRESS" });
    expect(written.ok).toBe(true);
    expect(requests.find((entry) => entry.method === "POST")?.body).toEqual({
      author: "openclaw-factory-plugin",
      text: "PROGRESS",
    });

    const blank = new HttpStoreClient({ baseUrls: new Map([["board", baseUrl]]), actor: "  " });
    const refused = await blank.write("board", { kind: "comment", id: "ob-4", text: "PROGRESS" });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error.code).toBe("invalid_request");
    expect(requests.filter((entry) => entry.method === "POST")).toHaveLength(1);
  });

  it("writes a delivery evidence comment exactly once on the chosen transport", async () => {
    const { baseUrl, requests } = await fakeServer((request) => {
      if (request.path === "/v0/beads/context") return { body: contextBody() };
      return { body: { id: "c-1" } };
    });
    const fallback = fakeFallback();
    const client = clientFor(baseUrl, fallback.client);

    const text = "PROGRESS: CHECK: abc: OK: verified";
    const result = await client.write("board", { kind: "comment", id: "ob-4", text });

    expect(result.ok).toBe(true);
    const posts = requests.filter((entry) => entry.method === "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0]?.path).toBe("/v0/beads/issues/ob-4/comments");
    expect(posts[0]?.body).toEqual({ author: "openclaw-factory-plugin", text });
    expect(fallback.write).not.toHaveBeenCalled();
  });

  it("completes a delivery record v0 does not serve on the CLI exactly once", async () => {
    const { baseUrl, requests } = await fakeServer((request) => {
      if (request.path === "/v0/beads/context") return { body: contextBody() };
      return { status: 500, body: {} };
    });
    const fallback = fakeFallback();
    const client = clientFor(baseUrl, fallback.client);
    const request: FactoryWriteRequest = {
      kind: "delivery",
      id: "ob-4",
      evidence: "e30=",
      expectedStatus: "ready_to_integrate",
      expectedAssignee: "programador",
      status: "closed",
    };

    const result = await client.write("board", request);

    expect(result.ok).toBe(true);
    expect(fallback.write).toHaveBeenCalledTimes(1);
    expect(fallback.write).toHaveBeenCalledWith("board", request);
    expect(requests.filter((entry) => entry.method !== "GET")).toHaveLength(0);
  });
});