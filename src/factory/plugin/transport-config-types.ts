import type { FactoryServeConfig } from "../store/serve-server.ts";
import type { FactoryStoreWriteTransportKind } from "../store/store-client.ts";

/** Selected read transport. `auto` prefers HTTP and falls back to the CLI. */
export type FactoryStoreTransportMode = "cli" | "http" | "auto";

/** Selected mutation transport. The CLI is the only one that runs bd hooks. */
export type FactoryStoreWriteTransportMode = FactoryStoreWriteTransportKind;

export interface FactoryStoreHttpConfig {
  /** Caller-asserted actor for HTTP writes; defaults to the CLI bridge actor. */
  readonly actor?: string;
  /** Per-request budget; defaults to the runner's `timeoutMs`. */
  readonly timeoutMs?: number;
  /** Workspace id to loopback base URL. */
  readonly baseUrls: Readonly<Record<string, string>>;
  /** Bounded HTTP concurrency, separate from the CLI runner's process slots. */
  readonly maxConcurrency?: number;
  /** First loopback port tried for workspaces without a base URL; default 7331. */
  readonly portBase?: number;
  /** Ports scanned from `portBase`; default 100, at most 1000. */
  readonly portWindow?: number;
  /** Managed `bd serve` lifecycle; enabled by default for auto and http reads. */
  readonly serve?: FactoryServeConfig;
}
