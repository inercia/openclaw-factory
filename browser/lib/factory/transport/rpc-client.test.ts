import { describe, expect, it, vi } from "vitest";
import { createRpcClient } from "./rpc-client.ts";

describe("raw RPC client", () => {
  it.each([
    "factory.write.issue.update",
    "factory.boards.upsert",
    "factory.boards.delete",
    "sessions.pluginPatch",
  ])("invalidates an uncertain %s write without replacing its error", async (method) => {
    const error = new Error("response lost");
    const invalidate = vi.fn();
    const request = vi.fn().mockRejectedValue(error);
    const params = { issueId: "a1" };
    await expect(createRpcClient(request, invalidate)(method, params)).rejects.toBe(error);
    expect(request).toHaveBeenCalledExactlyOnceWith(method, params);
    expect(invalidate).toHaveBeenCalledExactlyOnceWith();
  });

  it("forwards reads unchanged without invalidating the snapshot", async () => {
    const result = { generation: 2 };
    const request = vi.fn().mockResolvedValue(result);
    const invalidate = vi.fn();
    const params = { workspaceId: "alpha" };
    await expect(createRpcClient(request, invalidate)("factory.viewer.snapshot.read", params))
      .resolves.toBe(result);
    expect(request).toHaveBeenCalledExactlyOnceWith("factory.viewer.snapshot.read", params);
    expect(invalidate).not.toHaveBeenCalled();
  });
});
