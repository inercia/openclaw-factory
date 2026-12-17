import { expectedDistributionPaths } from "./distribution-files.mjs";
import { listSkillFiles } from "./skill-files.mjs";

export const PUBLIC_PACKAGE_ALLOWLIST = Object.freeze([
  "dist/index.js",
  "dist/factory-artifact.json",
  "dist/control-ui",
  "dist/scheduler/dispatch.mjs",
  "assets/icon.png",
  "assets/activity.svg",
  "assets/factory-board.png",
  "openclaw.plugin.json",
  "skills/factory/SKILL.md",
  "skills/factory/references",
  "docs/README.md",
  "docs/architecture.md",
  "docs/reference/delivery-sessions.md",
  "docs/reference/store-runtime.md",
  "docs/reference/security.md",
  "docs/reference/integration-testing.md",
  "CONTRIBUTING.md",
  "SECURITY.md",
  "README.md",
  "LICENSE",
  "UPSTREAM.json",
  "scripts/diagnose-artifact.mjs",
]);

export async function expectedPublicPackagePaths(root, manifest) {
  return [
    "package.json",
    "LICENSE",
    "README.md",
    "CONTRIBUTING.md",
    "SECURITY.md",
    "UPSTREAM.json",
    "openclaw.plugin.json",
    "scripts/diagnose-artifact.mjs",
    "assets/activity.svg",
    "assets/factory-board.png",
    "assets/icon.png",
    "dist/factory-artifact.json",
    ...PUBLIC_PACKAGE_ALLOWLIST.filter((entry) => entry.startsWith("docs/")),
    ...(await listSkillFiles(root)),
    ...(await expectedDistributionPaths(root, manifest)),
  ].sort();
}
