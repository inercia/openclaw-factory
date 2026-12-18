import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

const MAX_TEXT_CHARS = 16 * 1_024;

export interface IntegrationArtifactInput {
  readonly artifactName: string;
  readonly failure: unknown;
  readonly diagnostics?: Readonly<Record<string, unknown>>;
  readonly outcome?: "failure" | "debug" | "success";
}

export async function createIntegrationArtifactDirectory(
  input: IntegrationArtifactInput,
): Promise<string> {
  const root = process.env.FACTORY_INTEGRATION_ARTIFACTS_DIR
    ? path.resolve(process.env.FACTORY_INTEGRATION_ARTIFACTS_DIR)
    : path.join(process.cwd(), ".factory-integration-artifacts");
  const safeName = sanitizeName(input.artifactName);
  const suffix = createHash("sha256")
    .update(`${input.artifactName}-${Date.now()}-${Math.random()}`)
    .digest("hex")
    .slice(0, 8);
  const artifactDir = path.join(root, `${safeName}-${suffix}`);
  await fs.mkdir(artifactDir, { recursive: true });
  await fs.writeFile(
    path.join(artifactDir, "diagnostics.json"),
    JSON.stringify(sanitizeValue({
      outcome: input.outcome ?? "failure",
      createdAt: new Date().toISOString(),
      error: errorText(input.failure),
      diagnostics: input.diagnostics ?? {},
    }), null, 2),
    "utf8",
  );
  return artifactDir;
}

export function retainIntegrationFailure(input: IntegrationArtifactInput): Promise<string> {
  return createIntegrationArtifactDirectory(input).then((artifactDir) => {
    console.error(`Factory integration artifacts: ${artifactDir}`);
    return artifactDir;
  });
}

export function retainIntegrationEvidence(input: IntegrationArtifactInput): Promise<string> {
  return createIntegrationArtifactDirectory({ ...input, outcome: "success" }).then((artifactDir) => {
    console.log(`Factory live integration evidence: ${artifactDir}`);
    return artifactDir;
  });
}

function sanitizeName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "integration";
}

function sanitizeValue(value: unknown, key = ""): unknown {
  if (typeof value === "string") return sanitizeText(key, value);
  if (Array.isArray(value)) return value.map((entry) => sanitizeValue(entry));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([entryKey, entryValue]) => [
      entryKey,
      sensitiveKey(entryKey) ? "[REDACTED]" : sanitizeValue(entryValue, entryKey),
    ]));
  }
  return value;
}

function sensitiveKey(key: string): boolean {
  return /(?:auth|authorization|cookie|credential|password|secret|token)/i.test(key);
}

function sanitizeText(key: string, value: string): string {
  if (sensitiveKey(key)) return "[REDACTED]";
  const withoutBearer = value.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]");
  const withoutAssignments = withoutBearer.replace(
    /\b(authorization|cookie|password|secret|token)\s*[:=]\s*[^\s,;]+/gi,
    "$1=[REDACTED]",
  );
  const withoutUrls = withoutAssignments.replace(/\bhttps?:\/\/[^\s"')]+/g, (match) => {
    try {
      const url = new URL(match);
      url.username = "";
      url.password = "";
      url.search = "";
      url.hash = "";
      return url.href;
    } catch {
      return match;
    }
  });
  if (withoutUrls.length <= MAX_TEXT_CHARS) return withoutUrls;
  return `${withoutUrls.slice(0, MAX_TEXT_CHARS)}\n[truncated ${withoutUrls.length - MAX_TEXT_CHARS} characters]`;
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.stack ?? error.message;
  return String(error);
}
