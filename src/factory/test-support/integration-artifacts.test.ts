import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createIntegrationArtifactDirectory } from "./integration-artifacts.test-support.ts";

const originalArtifactRoot = process.env.FACTORY_INTEGRATION_ARTIFACTS_DIR;
let artifactRoot: string | undefined;

afterEach(async () => {
  if (originalArtifactRoot === undefined) delete process.env.FACTORY_INTEGRATION_ARTIFACTS_DIR;
  else process.env.FACTORY_INTEGRATION_ARTIFACTS_DIR = originalArtifactRoot;
  if (artifactRoot) await fs.rm(artifactRoot, { recursive: true, force: true });
  artifactRoot = undefined;
});

describe("integration failure artifacts", () => {
  it("redacts credentials and URL parameters in bounded diagnostics", async () => {
    artifactRoot = await fs.mkdtemp(path.join(os.tmpdir(), "factory-artifact-test-"));
    process.env.FACTORY_INTEGRATION_ARTIFACTS_DIR = artifactRoot;
    const directory = await createIntegrationArtifactDirectory({
      artifactName: "Sanitized failure",
      failure: new Error("request failed for Bearer very-secret-token"),
      diagnostics: {
        token: "very-secret-token",
        gatewayLog: "token=plain-secret GET https://user:pass@example.invalid/path?token=very-secret-token#fragment",
        nested: { authorization: "Basic abc123", url: "http://127.0.0.1:1234/#token=also-secret" },
        repeated: "x".repeat(20_000),
      },
    });
    const serialized = await fs.readFile(path.join(directory, "diagnostics.json"), "utf8");

    expect(serialized).not.toContain("very-secret-token");
    expect(serialized).not.toContain("plain-secret");
    expect(serialized).not.toContain("also-secret");
    expect(serialized).not.toContain("abc123");
    expect(serialized).not.toContain("user:pass");
    expect(serialized).not.toContain("#fragment");
    expect(serialized).toContain("Bearer [REDACTED]");
    expect(serialized).toContain("[truncated");
    expect(JSON.parse(serialized).diagnostics.token).toBe("[REDACTED]");
  });
});
