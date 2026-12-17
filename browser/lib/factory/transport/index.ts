import type { SnapshotTransport, SnapshotTransportOptions } from "./types.ts";
import { createSnapshotCoordinator } from "./snapshot-coordinator.ts";
import { createReadAliases } from "./read-aliases.ts";
import { createMutations } from "./mutations.ts";
import { READ_ALIASES } from "./helpers.ts";

export function createSnapshotTransport(options: SnapshotTransportOptions): SnapshotTransport {
  const context = createSnapshotCoordinator(options);
  const read = createReadAliases(context);
  const mutate = createMutations(context);
  const reads = new Set<string>(Object.values(READ_ALIASES));
  return {
    ...context.transport,
    request: (method, params) => reads.has(method) ? read(method, params) : mutate(method, params),
  };
}
