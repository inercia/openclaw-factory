import { spawn } from "node:child_process";
import { it, expect } from "vitest";

import { createHttpStoreClient } from "./http-store.ts";
import { createCliStoreClient } from "./store-client.ts";

/**
 * Live parity test against a real `bd serve` (ob-3i5.203.4).
 *
 * It only runs when both prerequisites are true, because neither can be
 * provided by the test itself:
 *
 * - `FACTORY_HTTP_TEST_STORE` names a DISPOSABLE store copy. The suite never
 *   points a server at the shared board.
 * - `bd serve` must be able to start. The pinned bd refuses on an embedded
 *   Dolt workspace ("bd serve requires a Dolt SQL server"), and this host has
 *   no `dolt` binary, so the test skips with that message instead of faking a
 *   pass.
 *
 * The write half is opt-in through `FACTORY_HTTP_TEST_WRITE=1` because a
 * comment is a real mutation of the fixture.
 */

interface Running {
  readonly url: string;
  readonly child: ReturnType<typeof spawn>;
  readonly stderr: () => string;
}

function startServe(root: string): Promise<Running | { error: string }> {
  return new Promise((resolve) => {
    const child = spawn("bd", ["-C", root, "serve", "--addr", "127.0.0.1:0"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    let settled = false;
    const finish = (value: Running | { error: string }) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const timer = setTimeout(() => finish({ error: "bd serve printed no address within 20s" }), 20_000);
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.stdout.on("data", (chunk: Buffer) => {
      const match = /http:\/\/127\.0\.0\.1:(\d+)/.exec(chunk.toString());
      if (!match) return;
      clearTimeout(timer);
      finish({
        url: `http://127.0.0.1:${match[1]}`,
        child,
        stderr: () => stderr,
      });
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      finish({ error: stderr.trim() || `bd serve exited with ${String(code)}` });
    });
  });
}

it("reads the same snapshot through bd serve and the CLI", async (context) => {
  const root = process.env.FACTORY_HTTP_TEST_STORE?.trim();
  if (!root) {
    context.skip("FACTORY_HTTP_TEST_STORE (a throwaway store copy) is not set");
    return;
  }
  const server = await startServe(root);
  if ("error" in server) {
    context.skip(`bd serve unavailable: ${server.error}`);
    return;
  }
  try {
    const http = createHttpStoreClient({
      baseUrls: new Map([["board", server.url]]),
      actor: "openclaw-factory-test",
      budgets: { timeoutMs: 10_000 },
    });
    const cli = createCliStoreClient({ executable: "bd", workspaces: new Map([["board", root]]) });

    const httpList = await http.read("board", { command: "list" });
    const cliList = await cli.read("board", { command: "list" });
    expect(httpList.ok).toBe(true);
    expect(cliList.ok).toBe(true);
    if (httpList.ok && cliList.ok) {
      const ids = (value: unknown) =>
        Array.isArray(value)
          ? value.map((row) => (row as { id?: unknown }).id).sort()
          : [];
      expect(ids(httpList.value)).toEqual(ids(cliList.value));
    }

    if (process.env.FACTORY_HTTP_TEST_WRITE === "1") {
      const first = Array.isArray(httpList.value) ? httpList.value[0] : undefined;
      const id = (first as { id?: string } | undefined)?.id;
      expect(id).toBeTruthy();
      if (id) {
        const written = await cli.write("board", {
          kind: "comment",
          id,
          text: "HTTP transport parity probe",
        });
        expect(written.ok).toBe(true);
        const comments = await http.read("board", { command: "comments", id });
        expect(comments.ok).toBe(true);
        if (comments.ok) {
          expect(JSON.stringify(comments.value)).toContain("HTTP transport parity probe");
        }
      }
    } else {
      context.skip("write parity is opt-in through FACTORY_HTTP_TEST_WRITE=1");
    }
  } finally {
    server.child.kill("SIGTERM");
  }
});
