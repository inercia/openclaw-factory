import { BD_PINNED_INSTALL_URL } from "../../shared/startup-preflight.ts";

/** Oldest CLI release that provides every verified Factory store contract. */
export const FACTORY_MINIMUM_BD_VERSION = "1.3.4";

/** @deprecated Prefer FACTORY_MINIMUM_BD_VERSION for runtime policy. */
export const FACTORY_PINNED_VERSION = FACTORY_MINIMUM_BD_VERSION;

export interface BdVersionBanner {
  readonly version: string;
  readonly build: string;
}

const PRERELEASE_IDENTIFIER = "(?:0|[1-9]\\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)";
const SEMVER_SOURCE = "(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)" +
  `(?:-(${PRERELEASE_IDENTIFIER}(?:\\.${PRERELEASE_IDENTIFIER})*))?` +
  "(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?";
const SEMVER_PATTERN = new RegExp(`^${SEMVER_SOURCE}$`);
const BANNER_SEMVER_SOURCE = SEMVER_SOURCE.replace(/\((?!\?:)/g, "(?:");
const VERSION_BANNER_PATTERN = new RegExp(
  `^bd version (${BANNER_SEMVER_SOURCE}) \\(([A-Za-z0-9][A-Za-z0-9._+:-]*)\\)$`,
);

/**
 * Parses the semantic version separately from distribution build metadata.
 * The metadata remains required so malformed or diagnostic output cannot look
 * like a valid `bd --version` result, but is not restricted to a Git hash.
 */
export function parseBdVersionBanner(output: string): BdVersionBanner | undefined {
  const match = VERSION_BANNER_PATTERN.exec(output.trim());
  if (!match) return undefined;
  return { version: match[1]!, build: match[2]! };
}

/** Compares two valid semantic versions, including prerelease precedence. */
function compareSemanticVersions(left: string, right: string): number | undefined {
  const a = SEMVER_PATTERN.exec(left);
  const b = SEMVER_PATTERN.exec(right);
  if (!a || !b) return undefined;

  for (let index = 1; index <= 3; index += 1) {
    const difference = Number(a[index]) - Number(b[index]);
    if (difference !== 0) return difference;
  }
  const aPre = a[4]?.split(".");
  const bPre = b[4]?.split(".");
  if (!aPre && !bPre) return 0;
  if (!aPre) return 1;
  if (!bPre) return -1;
  for (let index = 0; index < Math.max(aPre.length, bPre.length); index += 1) {
    const aPart = aPre[index];
    const bPart = bPre[index];
    if (aPart === undefined) return -1;
    if (bPart === undefined) return 1;
    if (aPart === bPart) continue;
    const aNumeric = /^\d+$/.test(aPart);
    const bNumeric = /^\d+$/.test(bPart);
    if (aNumeric && bNumeric) return Number(aPart) - Number(bPart);
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
    return aPart < bPart ? -1 : 1;
  }
  return 0;
}

export function isBdVersionSupported(version: string): boolean {
  const comparison = compareSemanticVersions(version, FACTORY_MINIMUM_BD_VERSION);
  return comparison !== undefined && comparison >= 0;
}

export function unsupportedBdVersionMessage(detectedVersion?: string): string {
  const detected = detectedVersion
    ? ` Detected ${detectedVersion}.`
    : " The version banner could not be parsed.";
  return `Factory requires bd ${FACTORY_MINIMUM_BD_VERSION} or newer.${detected} Install a compatible version with \`npm install -g @beads/bd@${FACTORY_MINIMUM_BD_VERSION}\` and ensure that binary is first on the Gateway PATH. See ${BD_PINNED_INSTALL_URL}.`;
}
