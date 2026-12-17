import "./test/dom.setup.ts";
import { expect, it, vi } from "vitest";
import factoryPlugin from "./index.ts";
import { FACTORY_TICKET_LINK_PROVIDER_ID } from "./lib/factory/ticket-links.ts";
import { factoryTestHost } from "./test/host.setup.ts";

it("registers one Factory Markdown link provider for the plugin activation", async () => {
  const fixture = factoryTestHost();
  fixture.connection.connected = true;
  const dispose = vi.fn();
  const register = vi.fn(() => dispose);
  Object.assign(fixture.host.ui, { registerMarkdownLinkProvider: register });
  fixture.host.request = vi.fn(async () => ({ workspaces: [] })) as typeof fixture.host.request;

  const stop = await factoryPlugin.activate(fixture.host);
  expect(register).toHaveBeenCalledOnce();
  expect(register.mock.calls[0]?.[0]).toMatchObject({ id: FACTORY_TICKET_LINK_PROVIDER_ID });

  stop?.();
  expect(dispose).toHaveBeenCalledOnce();
});
