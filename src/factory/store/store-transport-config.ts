/**
 * `store.transport` configuration (ob-3i5.203.4).
 *
 * Reads default to `auto`: provision a loopback endpoint per configured
 * workspace, prefer HTTP when it is ready, and otherwise use the CLI. Explicit
 * `http` has no read fallback and fails if no endpoint can be allocated. An
 * explicit `cli` remains a full opt-out. Writes keep the CLI as their default
 * because it is the only adapter that runs bd hooks and auto-commit.
 *
 * Validation happens here, once, so a bad endpoint cannot reach the network:
 * the base URL must be http on loopback. `bd serve` refuses to bind anything
 * else without a token file, and this plugin never configures one.
 */

import type {
  FactoryStoreHttpConfig,
  FactoryStoreTransportMode,
} from "../plugin/transport-config-types.ts";
import { DEFAULT_PORT_BASE, DEFAULT_PORT_WINDOW, MAX_PORT_WINDOW } from "./endpoint-allocator.ts";
import type { FactoryServeConfig } from "./serve-server.ts";
import type { FactoryStoreWriteTransportKind } from "./store-client.ts";

export interface StoreTransportConfig {
  readonly transport?: FactoryStoreTransportMode;
  /** Mutation transport; the CLI stays the safe default (ob-3i5.203.7). */
  readonly writeTransport?: FactoryStoreWriteTransportKind;
  readonly http?: FactoryStoreHttpConfig;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);
const MAX_ACTOR_BYTES = 256;

export function readStoreTransportConfig(raw: unknown): {
  config?: StoreTransportConfig;
  error?: string;
} {
  if (raw === undefined) return { config: automaticTransportConfig() };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { error: "store must be an object" };
  }
  const record = raw as Record<string, unknown>;

  const transportRaw = record.transport;
  if (
    transportRaw === undefined &&
    record.http === undefined &&
    record.writeTransport === undefined
  ) {
    // A fresh install selects auto and lets the lifecycle provision endpoints
    // for configured workspaces. The config parser cannot start a listener and
    // a runtime with no configured workspaces still provisions nothing.
    return { config: automaticTransportConfig() };
  }
  let transport: FactoryStoreTransportMode | undefined;
  if (transportRaw !== undefined) {
    if (transportRaw !== "cli" && transportRaw !== "http" && transportRaw !== "auto") {
      return { error: 'store.transport must be "cli", "http" or "auto"' };
    }
    transport = transportRaw;
  }

  const writeTransportRaw = record.writeTransport;
  let writeTransport: FactoryStoreWriteTransportKind | undefined;
  if (writeTransportRaw !== undefined) {
    if (writeTransportRaw !== "cli" && writeTransportRaw !== "http") {
      return { error: 'store.writeTransport must be "cli" or "http"' };
    }
    // Preferring HTTP for writes without an HTTP read transport would be a
    // half-configured store: no endpoint is validated and no capability is
    // negotiated, so the opt-in could only fail at request time.
    if (
      writeTransportRaw === "http" &&
      transport !== undefined &&
      transport !== "http" &&
      transport !== "auto"
    ) {
      return { error: 'store.writeTransport "http" requires store.transport "http" or "auto"' };
    }
    writeTransport = writeTransportRaw;
  }

  const httpRaw = record.http;
  if (httpRaw === undefined) {
    return {
      config: {
        transport: transport ?? "auto",
        writeTransport: writeTransport ?? "cli",
        ...(transport !== "cli" ? { http: automaticHttpConfig() } : {}),
      },
    };
  }
  if (typeof httpRaw !== "object" || httpRaw === null || Array.isArray(httpRaw)) {
    return { error: "store.http must be an object" };
  }
  const http = httpRaw as Record<string, unknown>;

  const actorRaw = http.actor;
  if (actorRaw !== undefined) {
    if (typeof actorRaw !== "string") return { error: "store.http.actor must be a string" };
    const actor = actorRaw.trim();
    if (!actor) return { error: "store.http.actor must not be empty" };
    if (Buffer.byteLength(actor, "utf8") > MAX_ACTOR_BYTES) {
      return { error: `store.http.actor must be at most ${MAX_ACTOR_BYTES} bytes` };
    }
    if (/[\u0000-\u001F\u007F-\u009F\u2028\u2029]/.test(actor)) {
      return { error: "store.http.actor must not contain control characters" };
    }
  }

  const timeoutRaw = http.timeoutMs;
  if (
    timeoutRaw !== undefined &&
    (typeof timeoutRaw !== "number" ||
      !Number.isFinite(timeoutRaw) ||
      timeoutRaw < 1_000 ||
      timeoutRaw > 300_000)
  ) {
    return { error: "store.http.timeoutMs must be a number from 1000 to 300000" };
  }

  const baseUrlsRaw = http.baseUrls;
  if (
    baseUrlsRaw !== undefined &&
    (typeof baseUrlsRaw !== "object" || baseUrlsRaw === null || Array.isArray(baseUrlsRaw))
  ) {
    return { error: "store.http.baseUrls must be an object mapping workspace id to a loopback URL" };
  }
  const baseUrls: Record<string, string> = {};
  for (const [workspaceId, value] of Object.entries(baseUrlsRaw ?? {})) {
    if (typeof value !== "string" || !value.trim()) {
      return { error: `store.http.baseUrls.${workspaceId} must be a URL string` };
    }
    const problems = validateLoopbackUrl(value.trim());
    if (problems) return { error: `store.http.baseUrls.${workspaceId}: ${problems}` };
    baseUrls[workspaceId] = value.trim().replace(/\/$/, "");
  }

  const maxConcurrencyRaw = http.maxConcurrency;
  if (
    maxConcurrencyRaw !== undefined &&
    (typeof maxConcurrencyRaw !== "number" ||
      !Number.isInteger(maxConcurrencyRaw) ||
      maxConcurrencyRaw < 1 ||
      maxConcurrencyRaw > 64)
  ) {
    return { error: "store.http.maxConcurrency must be an integer from 1 to 64" };
  }

  const portBaseRaw = http.portBase;
  if (
    portBaseRaw !== undefined &&
    (typeof portBaseRaw !== "number" ||
      !Number.isInteger(portBaseRaw) ||
      portBaseRaw < 1024 ||
      portBaseRaw > 65_535)
  ) {
    return { error: "store.http.portBase must be an integer from 1024 to 65535" };
  }
  const portWindowRaw = http.portWindow;
  if (
    portWindowRaw !== undefined &&
    (typeof portWindowRaw !== "number" ||
      !Number.isInteger(portWindowRaw) ||
      portWindowRaw < 1 ||
      portWindowRaw > MAX_PORT_WINDOW)
  ) {
    return { error: `store.http.portWindow must be an integer from 1 to ${MAX_PORT_WINDOW}` };
  }
  if (
    (portBaseRaw ?? DEFAULT_PORT_BASE) + (portWindowRaw ?? DEFAULT_PORT_WINDOW) - 1 >
    65_535
  ) {
    return { error: "store.http.portBase + portWindow exceeds the port range" };
  }

  // Absence means provisionable, not disabled. Endpoint allocation happens in
  // the plugin lifecycle where workspace identity and the retained runtime
  // keyed store are available. Explicit `http` therefore fails at operation
  // time if allocation fails, while auto retains its per-read CLI fallback.
  const effectiveTransport = transport ?? "auto";

  let serve: FactoryServeConfig | undefined;
  const serveRaw = http.serve;
  if (serveRaw === undefined) {
    // Auto-provisioned and explicit loopback endpoints are managed unless the
    // operator turns supervision off. No configured workspaces still means no
    // listener, because allocation is driven by the registry.
    if (effectiveTransport !== "cli") {
      serve = { enabled: true };
    }
  } else {
    if (typeof serveRaw !== "object" || serveRaw === null || Array.isArray(serveRaw)) {
      return { error: "store.http.serve must be an object" };
    }
    const serveRecord = serveRaw as Record<string, unknown>;
    const enabledRaw = serveRecord.enabled;
    if (enabledRaw !== undefined && typeof enabledRaw !== "boolean") {
      return { error: "store.http.serve.enabled must be a boolean" };
    }
    const readinessRaw = serveRecord.readinessTimeoutMs;
    if (
      readinessRaw !== undefined &&
      (typeof readinessRaw !== "number" ||
        !Number.isFinite(readinessRaw) ||
        readinessRaw < 1_000 ||
        readinessRaw > 120_000)
    ) {
      return { error: "store.http.serve.readinessTimeoutMs must be a number from 1000 to 120000" };
    }
    serve = {
      enabled: enabledRaw ?? true,
      ...(typeof readinessRaw === "number" ? { readinessTimeoutMs: readinessRaw } : {}),
    };
  }

  const httpConfig: FactoryStoreHttpConfig = {
    ...(typeof actorRaw === "string" && actorRaw.trim() ? { actor: actorRaw.trim() } : {}),
    ...(typeof timeoutRaw === "number" ? { timeoutMs: timeoutRaw } : {}),
    ...(typeof maxConcurrencyRaw === "number" ? { maxConcurrency: maxConcurrencyRaw } : {}),
    ...(serve ? { serve } : {}),
    portBase: portBaseRaw ?? DEFAULT_PORT_BASE,
    portWindow: portWindowRaw ?? DEFAULT_PORT_WINDOW,
    baseUrls,
  };
  const base = {
    ...(effectiveTransport ? { transport: effectiveTransport } : {}),
    writeTransport: writeTransport ?? "cli",
  };
  if (effectiveTransport === undefined) return { config: base };
  return { config: { ...base, http: httpConfig } };
}

function automaticTransportConfig(): StoreTransportConfig {
  return { transport: "auto", writeTransport: "cli", http: automaticHttpConfig() };
}

function automaticHttpConfig(): FactoryStoreHttpConfig {
  return {
    portBase: DEFAULT_PORT_BASE,
    portWindow: DEFAULT_PORT_WINDOW,
    baseUrls: {},
    serve: { enabled: true },
  };
}

function validateLoopbackUrl(value: string): string | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "not a valid absolute URL";
  }
  if (url.protocol !== "http:") return "must use http";
  if (!LOOPBACK_HOSTS.has(url.hostname)) {
    return "must point at a loopback host (127.0.0.1, ::1 or localhost)";
  }
  if (url.username || url.password) return "must not carry credentials";
  if (url.search || url.hash) return "must not carry a query or fragment";
  return undefined;
}
