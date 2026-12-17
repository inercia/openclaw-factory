import type { TransportRequest } from "./types.ts";

/** Forward raw Gateway RPCs and invalidate snapshots even after uncertain writes. */
export function createRpcClient(request: TransportRequest, invalidate: () => void): TransportRequest {
  return async (method, params) => {
    const write =
      /^factory\.write\./.test(method) ||
      method === "factory.boards.upsert" ||
      method === "factory.boards.delete" ||
      method === "sessions.pluginPatch";
    try {
      return await request(method, params);
    } finally {
      if (write) invalidate();
    }
  };
}
