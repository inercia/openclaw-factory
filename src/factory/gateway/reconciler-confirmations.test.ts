import { expect, it, vi } from "vitest";
import { createReconcilerConfirmations } from "../scheduler/reconciler-confirmations.ts";
import { call, dependencies, setup } from "./fixtures.test-support.ts";

const SHA = "a123456";
const writeScopes = ["operator.read", "operator.write", "ws:alpha"];

function fixture(input: { comments?: unknown; writesDisabled?: boolean; writes?: string[] } = {}) {
  const values = new Map<string, unknown>();
  const register = vi.fn(async (key: string, value: unknown) => { values.set(key, value); });
  const reconcilerConfirmations = createReconcilerConfirmations({
    lookup: async (key) => values.get(key), register,
  });
  dependencies.reader.commentsImpl = () => input.comments ?? [
    { id: "c1", text: `PROGRESS: REVIEW: ${SHA}: OK: approved`, created_at: "2026-12-09T00:00:00Z" },
  ];
  const { registered } = setup({
    writes: { enabled: input.writesDisabled !== true, allowDelete: false, workspaces: input.writes ?? ["alpha"] },
    writer: { write: async () => ({ ok: true, value: null, durationMs: 1 }) },
    reconcilerConfirmations,
    readRequestAuthority: () => ({ attributionProfileId: "profile-1" } as never),
  });
  return { registered, register, values };
}

it("confirms a valid bulk and attributes it to the caller profile", async () => {
  const { registered, values } = fixture();
  const response = await call(registered, "factory.write.delivery.reconciler.confirm", {
    workspaceId: "alpha", entries: [{ issueId: "ob-1", commentId: "c1", sha: SHA }],
  }, writeScopes);
  expect(response).toMatchObject({ ok: true, payload: { confirmed: 1 } });
  expect(values.get("confirm:alpha:ob-1:c1")).toMatchObject({ sha: SHA, confirmedBy: "profile-1" });
});

it.each([
  ["missing comment", [], "does not exist"],
  ["non-review comment", [{ id: "c1", text: "ordinary discussion", created_at: "2026-12-09" }], "not a REVIEW"],
  ["sha mismatch", [{ id: "c1", text: `PROGRESS: REVIEW: b765432: OK: approved`, created_at: "2026-12-09" }], "does not match"],
])("rejects %s without writing", async (_name, comments, message) => {
  const { registered, register } = fixture({ comments });
  const response = await call(registered, "factory.write.delivery.reconciler.confirm", {
    workspaceId: "alpha", entries: [{ issueId: "ob-1", commentId: "c1", sha: SHA }],
  }, writeScopes);
  expect(response).toMatchObject({ ok: false, error: { code: "CONFLICT" } });
  expect(response.error?.message).toContain(message);
  expect(register).not.toHaveBeenCalled();
});

it("rejects more than 50 entries", async () => {
  const { registered } = fixture();
  const response = await call(registered, "factory.write.delivery.reconciler.confirm", {
    workspaceId: "alpha", entries: Array.from({ length: 51 }, () => ({ issueId: "ob-1", commentId: "c1", sha: SHA })),
  }, writeScopes);
  expect(response).toMatchObject({ ok: false, error: { code: "INVALID_REQUEST" } });
});

it("refuses a read-only caller", async () => {
  const { registered } = fixture();
  const response = await call(registered, "factory.write.delivery.reconciler.confirm", {
    workspaceId: "alpha", entries: [{ issueId: "ob-1", commentId: "c1", sha: SHA }],
  }, ["operator.read", "ws:alpha"]);
  expect(response).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
});

it("validates the whole batch before writing", async () => {
  const { registered, register } = fixture({ comments: [
    { id: "c1", text: `PROGRESS: REVIEW: ${SHA}: OK: approved`, created_at: "2026-12-09" },
  ] });
  const response = await call(registered, "factory.write.delivery.reconciler.confirm", {
    workspaceId: "alpha",
    entries: [
      { issueId: "ob-1", commentId: "c1", sha: SHA },
      { issueId: "ob-2", commentId: "missing", sha: SHA },
    ],
  }, writeScopes);
  expect(response).toMatchObject({ ok: false, error: { code: "CONFLICT" } });
  expect(register).not.toHaveBeenCalled();
});
