import { afterEach, beforeEach } from "vitest";
import { bindFactoryHost } from "../host.ts";
import { createFactoryTestHost } from "./host.ts";

let fixture: ReturnType<typeof createFactoryTestHost>;
let unbind: (() => void) | undefined;

beforeEach(() => {
  fixture = createFactoryTestHost();
  unbind = bindFactoryHost(fixture.host);
});

afterEach(() => {
  unbind?.();
  fixture.dispose();
});

export function factoryTestHost() {
  return fixture;
}
