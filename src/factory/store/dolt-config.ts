/** Pure configuration boundary for the managed Dolt supervisor. */
export interface FactoryDoltConfig {
  /** Loopback host the server listens on. */
  readonly host: string;
  /** Explicit port; when absent the bd-discovered port is used. */
  readonly port?: number;
  /** Dolt executable name or absolute path. */
  readonly executable: string;
}

export const DEFAULT_DOLT_CONFIG: FactoryDoltConfig = {
  host: "127.0.0.1",
  executable: "dolt",
};

export function readDoltConfig(raw: unknown): { config?: FactoryDoltConfig; error?: string } {
  if (raw === undefined) return { config: DEFAULT_DOLT_CONFIG };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { error: "store.dolt must be an object" };
  }
  const record = raw as Record<string, unknown>;

  // `mode` was removed when the Dolt server became the only store layout.
  // A `server` value from an older config keeps working; anything else is
  // rejected with the migration instruction instead of silently starting.
  const modeRaw = record.mode;
  if (modeRaw !== undefined && modeRaw !== "server") {
    return {
      error:
        "store.dolt.mode is no longer supported (got \"" +
        String(modeRaw) +
        "\"); the Dolt server is the only store mode",
    };
  }
  const hostRaw = record.host;
  if (hostRaw !== undefined && (typeof hostRaw !== "string" || !hostRaw.trim())) {
    return { error: "store.dolt.host must be a non-empty string" };
  }
  const host = typeof hostRaw === "string" ? hostRaw.trim() : DEFAULT_DOLT_CONFIG.host;
  if (!isLoopbackHost(host)) {
    return { error: "store.dolt.host must be a loopback address (127.0.0.1, ::1 or localhost)" };
  }
  const portRaw = record.port;
  if (
    portRaw !== undefined &&
    (typeof portRaw !== "number" || !Number.isInteger(portRaw) || portRaw < 1 || portRaw > 65_535)
  ) {
    return { error: "store.dolt.port must be an integer between 1 and 65535" };
  }
  const executableRaw = record.executable;
  if (executableRaw !== undefined && (typeof executableRaw !== "string" || !executableRaw.trim())) {
    return { error: "store.dolt.executable must be a non-empty string" };
  }

  return {
    config: {
      host,
      executable:
        typeof executableRaw === "string" ? executableRaw.trim() : DEFAULT_DOLT_CONFIG.executable,
      ...(typeof portRaw === "number" ? { port: portRaw } : {}),
    },
  };
}

export function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}
