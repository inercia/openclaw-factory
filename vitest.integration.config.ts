import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/integration/**/*.integration.test.ts"],
    testTimeout: 120_000,
    hookTimeout: 35_000,
    maxWorkers: 1,
    minWorkers: 1,
  },
});
