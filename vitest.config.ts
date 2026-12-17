import { defineConfig } from "vitest/config";

// The SDK test aliases are gone with the retired runtime: the shipped plugin
// imports `openclaw/plugin-sdk/*` from the host package, not from compat.
export default defineConfig({
  test: {
    environment: "node",
    include: ["*.test.ts", "src/**/*.test.ts", "browser/lib/factory/**/*.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    maxWorkers: 2,
    minWorkers: 1,
  },
});
