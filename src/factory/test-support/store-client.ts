/** Test helper: a store client over a stub reader and an optional writer. */
import type {
  FactoryReadRequest,
  FactoryStoreClient,
  FactoryStoreContext,
  FactoryStoreTransport,
} from "../store/store-client.ts";
import type { FactoryWriteResult } from "../store/runner.ts";
import type { FactoryWriteRequest } from "../store/write-commands.ts";
import type { FactoryStoreReader } from "../store/workspaces.ts";

export const TEST_STORE_TRANSPORT: FactoryStoreTransport = {
  kind: "cli",
  capabilities: {
    reads: true,
    writes: true,
    changeStream: false,
    concurrentAccess: false,
  },
};

export function storeClientFor(
  reader: FactoryStoreReader,
  write: (workspaceId: string, request: FactoryWriteRequest) => Promise<FactoryWriteResult> =
    async () => ({ ok: true, value: null, durationMs: 0 }),
): FactoryStoreClient {
  return {
    transport: TEST_STORE_TRANSPORT,
    read: <T = unknown>(workspaceId: string, request: FactoryReadRequest) =>
      reader.read<T>(workspaceId, request),
    write: (workspaceId, request) => write(workspaceId, request),
    probe: (workspaceId) =>
      reader.read<FactoryStoreContext>(workspaceId, { command: "context" }),
  };
}
