/** Public transport API; implementation lives in focused transport modules. */
export { ALL_STORES_WORKSPACE_ID } from "../store-identity.ts";
export { FACTORY_SNAPSHOT_CHANGED_EVENT } from "./transport/types.ts";
export type {
  TransportRequest,
  FactorySnapshotChangeEvent,
  SnapshotEventSource,
  SnapshotTransportOptions,
  WriteCapability,
  SnapshotTransport,
} from "./transport/types.ts";
export { createSnapshotTransport } from "./transport/index.ts";
