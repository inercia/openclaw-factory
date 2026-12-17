import { describe, expect, it } from "vitest";

import { readFactoryPluginConfig } from "../plugin/plugin.ts";

describe("store.transport plugin configuration", () => {
  it("leaves an unset store to the runtime auto default", () => {
    const config = readFactoryPluginConfig({}).config!;
    expect(config.store?.transport).toBe("auto");
    expect(config.store?.writeTransport).toBe("cli");
    expect(config.store?.http).toEqual({
      portBase: 7331,
      portWindow: 100,
      baseUrls: {},
      serve: { enabled: true },
    });
  });

  it("derives auto reads and a managed endpoint from base URLs alone", () => {
    const parsed = readFactoryPluginConfig({
      workspaces: { board: "/tmp/board" },
      store: { http: { baseUrls: { board: "http://127.0.0.1:7331" } } },
    });
    expect(parsed.error).toBeUndefined();
    expect(parsed.config?.store).toEqual({
      transport: "auto",
      writeTransport: "cli",
      http: {
        portBase: 7331,
        portWindow: 100,
        baseUrls: { board: "http://127.0.0.1:7331" },
        serve: { enabled: true },
      },
    });
  });

  it("keeps an explicit cli as a full opt-out", () => {
    const parsed = readFactoryPluginConfig({
      workspaces: { board: "/tmp/board" },
      store: { transport: "cli", http: { baseUrls: { board: "http://127.0.0.1:7331" } } },
    });
    expect(parsed.error).toBeUndefined();
    expect(parsed.config?.store).toEqual({
      transport: "cli",
      writeTransport: "cli",
      http: { portBase: 7331, portWindow: 100, baseUrls: { board: "http://127.0.0.1:7331" } },
    });
  });

  it("keeps explicit auto provisionable without an endpoint", () => {
    const parsed = readFactoryPluginConfig({ store: { transport: "auto" } });
    expect(parsed.error).toBeUndefined();
    expect(parsed.config?.store).toEqual({
      transport: "auto",
      writeTransport: "cli",
      http: { portBase: 7331, portWindow: 100, baseUrls: {}, serve: { enabled: true } },
    });
  });

  it("carries a loopback endpoint through to the parsed configuration", () => {
    const parsed = readFactoryPluginConfig({
      workspaces: { board: "/tmp/board" },
      store: {
        transport: "auto",
        http: {
          baseUrls: { board: "http://127.0.0.1:7331" },
          actor: "programador",
          timeoutMs: 15_000,
        },
      },
    });
    expect(parsed.error).toBeUndefined();
    expect(parsed.config?.store).toEqual({
      transport: "auto",
      writeTransport: "cli",
      http: {
        baseUrls: { board: "http://127.0.0.1:7331" },
        actor: "programador",
        portBase: 7331,
        portWindow: 100,
        timeoutMs: 15_000,
        serve: { enabled: true },
      },
    });
  });

  it("allows HTTP provisioning to fail closed at the endpoint boundary", () => {
    expect(readFactoryPluginConfig({ store: { transport: "http" } }).config?.store).toEqual({
      transport: "http",
      writeTransport: "cli",
      http: { portBase: 7331, portWindow: 100, baseUrls: {}, serve: { enabled: true } },
    });
    expect(
      readFactoryPluginConfig({
        store: { transport: "http", http: { baseUrls: { board: "http://0.0.0.0:7331" } } },
      }).error,
    ).toContain("loopback");
  });

  it("refuses an unknown transport value", () => {
    expect(
      readFactoryPluginConfig({ store: { transport: "carrier-pigeon" } }).error,
    ).toContain("store.transport");
  });
});
describe("store.http supervised serve configuration", () => {
  it("turns bd serve on by default when base URLs exist", () => {
    const parsed = readFactoryPluginConfig({
      workspaces: { board: "/tmp/board" },
      store: { transport: "auto", http: { baseUrls: { board: "http://127.0.0.1:7331" } } },
    });
    expect(parsed.error).toBeUndefined();
    expect(parsed.config?.store?.http?.serve).toEqual({ enabled: true });
  });

  it("honours an explicit serve opt-out", () => {
    const parsed = readFactoryPluginConfig({
      workspaces: { board: "/tmp/board" },
      store: {
        http: {
          baseUrls: { board: "http://127.0.0.1:7331" },
          serve: { enabled: false },
        },
      },
    });
    expect(parsed.error).toBeUndefined();
    expect(parsed.config?.store?.http?.serve).toEqual({ enabled: false });
  });

  it("carries the serve switch and bounded HTTP concurrency", () => {
    const parsed = readFactoryPluginConfig({
      workspaces: { board: "/tmp/board" },
      store: {
        transport: "auto",
        writeTransport: "cli",
        http: {
          baseUrls: { board: "http://127.0.0.1:7331" },
          maxConcurrency: 4,
          serve: { enabled: true, readinessTimeoutMs: 20_000 },
        },
      },
    });
    expect(parsed.error).toBeUndefined();
    expect(parsed.config?.store?.http?.serve).toEqual({ enabled: true, readinessTimeoutMs: 20_000 });
    expect(parsed.config?.store?.http?.maxConcurrency).toBe(4);
  });

  it("rejects malformed serve settings", () => {
    const base = { transport: "auto", http: { baseUrls: { board: "http://127.0.0.1:7331" } } };
    expect(
      readFactoryPluginConfig({
        store: { ...base, http: { ...base.http, serve: { enabled: "yes" } } },
      }).error,
    ).toContain("store.http.serve.enabled");
    expect(
      readFactoryPluginConfig({
        store: { ...base, http: { ...base.http, serve: { enabled: true, readinessTimeoutMs: 10 } } },
      }).error,
    ).toContain("readinessTimeoutMs");
    expect(
      readFactoryPluginConfig({
        store: { ...base, http: { ...base.http, maxConcurrency: 0 } },
      }).error,
    ).toContain("maxConcurrency");
  });
});

describe("store.http port allocation settings", () => {
  const parse = (http: Record<string, unknown>) =>
    readFactoryPluginConfig({ store: { transport: "auto", http: { baseUrls: {}, ...http } } });

  it("accepts portBase and portWindow and rejects out-of-range values", () => {
    expect(parse({ portBase: 7400, portWindow: 50 }).config?.store?.http).toMatchObject({
      portBase: 7400,
      portWindow: 50,
    });
    expect(parse({ portWindow: 1001 }).error).toMatch(/portWindow/);
    expect(parse({ portBase: 80 }).error).toMatch(/portBase/);
  });
});
