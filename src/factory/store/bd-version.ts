import { BD_PINNED_INSTALL_URL } from "../../shared/startup-preflight.ts";

/** Pinned CLI version; a different release is an unverified store contract. */
export const FACTORY_PINNED_VERSION = "1.3.4";

export interface BdVersionBanner {
  readonly version: string;
  readonly build: string;
}

/**
 * Parses the semantic version separately from distribution build metadata.
 * The metadata remains required so malformed or diagnostic output cannot look
 * like a valid `bd --version` result, but is not restricted to a Git hash.
 */
export function parseBdVersionBanner(output: string): BdVersionBanner | undefined {
  const match = /^bd version ((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?(?:\+[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?) \(([A-Za-z0-9][A-Za-z0-9._+:-]*)\)$/.exec(
    output.trim(),
  );
  if (!match) return undefined;
  return { version: match[1]!, build: match[2]! };
}

export function unsupportedBdVersionMessage(detectedVersion?: string): string {
  const detected = detectedVersion
    ? ` Detected ${detectedVersion}.`
    : " The version banner could not be parsed.";
  return `Factory requires bd ${FACTORY_PINNED_VERSION}.${detected} Install the exact version with \`npm install -g @beads/bd@${FACTORY_PINNED_VERSION}\` and ensure that binary is first on the Gateway PATH. See ${BD_PINNED_INSTALL_URL}.`;
}
