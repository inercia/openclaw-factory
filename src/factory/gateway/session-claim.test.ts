import { expect, it } from "vitest";
import { call, setup } from "./fixtures.test-support.ts";

function claims() {
  const held = new Set<string>();
  let released = 0;
  return {
    held,
    released: () => released,
    claim: {
      acquire: async (identity: string) => {
        if (held.has(identity)) return { held: false, release: async () => {} };
        held.add(identity);
        return { held: true, release: async () => { held.delete(identity); released += 1; } };
      },
    },
  };
}

const writer = { write: async () => ({ ok: true as const, value: null, durationMs: 1 }) };

it("acquires and releases a ticket claim through a write-scoped RPC", async () => {
  const state = claims();
  const { registered } = setup({
    writes: { enabled: true, allowDelete: false, workspaces: ["alpha"] },
    writer,
    sessionClaim: state.claim,
  });
  const scopes = ["operator.write", "ws:alpha"];
  const first = await call(registered, "factory.write.session.claim", { workspaceId: "alpha", ticketId: "a1", action: "acquire" }, scopes);
  expect(first.ok).toBe(true);
  const token = (first.payload as { token?: string }).token;
  expect(token).toBeTruthy();
  expect([...state.held]).toEqual(["alpha#a1#primary"]);

  const second = await call(registered, "factory.write.session.claim", { workspaceId: "alpha", ticketId: "a1", action: "acquire" }, scopes);
  expect((second.payload as { held: boolean }).held).toBe(false);

  const freed = await call(registered, "factory.write.session.claim", { workspaceId: "alpha", action: "release", token }, scopes);
  expect((freed.payload as { released: boolean }).released).toBe(true);
  expect(state.held.size).toBe(0);
});

it("refuses a claim without write scope or with an invalid ticket", async () => {
  const { registered } = setup({
    writes: { enabled: true, allowDelete: false, workspaces: ["alpha"] },
    writer,
    sessionClaim: claims().claim,
  });
  const readOnly = await call(registered, "factory.write.session.claim", { workspaceId: "alpha", ticketId: "a1", action: "acquire" }, ["operator.read", "ws:alpha"]);
  expect(readOnly.error?.code).toBe("FORBIDDEN");
  const bad = await call(registered, "factory.write.session.claim", { workspaceId: "alpha", ticketId: "../x", action: "acquire" }, ["operator.write", "ws:alpha"]);
  expect(bad.error?.code).toBe("INVALID_REQUEST");
});
