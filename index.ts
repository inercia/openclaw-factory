/**
 * Factory plugin entry.
 *
 * Registration is intentionally limited to the `factory.viewer.*` read surface
 * and its background runner. The legacy Workboard runtime (SQL store, 39 tools,
 * CLI command, dispatcher, lifecycle sync, Sessions boards, notification
 * services) was removed from the tree in November 2026; the archive is the git
 * tag `legacy-v1-runtime`. None of it is imported, so none of it can register or
 * open a database.
 */

import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";

import {
  registerFactoryPlugin,
  type FactoryPluginHost,
} from "./src/factory/plugin/plugin.js";

export default definePluginEntry({
  id: "factory",
  name: "Factory",
  description: "Factory board and agent workflow for the native bd CLI.",
  register(api) {
    // The read-only runtime needs a narrow, structurally compatible slice of the
    // plugin API; the full host API is wider than that contract.
    registerFactoryPlugin(api as unknown as FactoryPluginHost);
  },
});
