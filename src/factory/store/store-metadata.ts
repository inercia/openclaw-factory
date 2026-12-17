/**
 * Store-owned display metadata backed by `bd config custom.*`.
 *
 * The config object is read once per operation. Unknown keys are never copied
 * into writes, so another tool can own additional `custom.openclaw.store.*`
 * settings without the viewer deleting or normalizing them.
 */

import { basename } from "node:path";

import type { FactoryRepository } from "./repository.ts";
import type { FactoryReadResult } from "./runner.ts";
import { WriteCommandError } from "./write-commands.ts";
import type { WorkspaceDisplay } from "./workspaces.ts";

export const STORE_METADATA_SCHEMA_VERSION = 1 as const;
export const STORE_CONFIG_PREFIX = "custom.openclaw.store.";

const DEFAULT_ICON = "layers";
const MAX_NAME = 80;
const MAX_DESCRIPTION = 500;
const ICON_KEYS = new Set([
  "archive",
  "archiveRestore",
  "bot",
  "boxes",
  "briefcase",
  "calendarClock",
  "code",
  "fileText",
  "folder",
  "grid",
  "kanban",
  "layers",
  "layout",
  "layoutComfortable",
  "layoutCompact",
  "list",
  "messageSquare",
  "package",
  "rocket",
  "search",
  "shield",
  "target",
  "workflow",
]);

const KEYS = {
  schemaVersion: `${STORE_CONFIG_PREFIX}schemaVersion`,
  name: `${STORE_CONFIG_PREFIX}name`,
  icon: `${STORE_CONFIG_PREFIX}icon`,
  description: `${STORE_CONFIG_PREFIX}description`,
  hideEmpty: `${STORE_CONFIG_PREFIX}columns.hideEmpty`,
  autoCollapseEmpty: `${STORE_CONFIG_PREFIX}columns.autoCollapseEmpty`,
} as const;

export interface StoreMetadataDefaults {
  readonly hideEmpty?: boolean;
  readonly autoCollapseEmpty?: boolean;
}

export interface StoreMetadataPatch {
  readonly name?: string | null;
  readonly icon?: string | null;
  readonly description?: string | null;
  readonly columns?: {
    readonly hideEmpty?: boolean | null;
    readonly autoCollapseEmpty?: boolean | null;
  };
}

export interface StoreMetadataService {
  display(workspaceId: string): Promise<WorkspaceDisplay>;
  update(workspaceId: string, patch: StoreMetadataPatch): Promise<WorkspaceDisplay>;
}

/** Builds the one store-metadata seam shared by list and update. */
export function createStoreMetadataService(input: {
  readonly repository: FactoryRepository;
  readonly root: (workspaceId: string) => string;
  readonly defaults?: StoreMetadataDefaults;
}): StoreMetadataService {
  const readConfig = async (workspaceId: string): Promise<Record<string, unknown>> => {
    const result = await input.repository.read<unknown>(workspaceId, { command: "config" });
    if (!result.ok) throw new StoreMetadataReadError(result);
    if (!isRecord(result.value)) throw new StoreMetadataReadError();
    return result.value;
  };

  const resolve = (
    workspaceId: string,
    raw: Record<string, unknown>,
  ): WorkspaceDisplay => parseStoreDisplay(raw, basename(input.root(workspaceId)), input.defaults);

  return {
    display: async (workspaceId) => resolve(workspaceId, await readConfig(workspaceId)),
    update: async (workspaceId, patch) => {
      const raw = await readConfig(workspaceId);
      const changes = planStoreMetadataUpdate(raw, patch);
      for (const change of changes) {
        const result = await input.repository.write(workspaceId, {
          kind: "config",
          action: change.value === undefined ? "unset" : "set",
          key: change.key as `custom.openclaw.store.${string}`,
          ...(change.value === undefined ? {} : { value: change.value }),
        });
        if (!result.ok) throw result.error;
        if (change.value === undefined) delete raw[change.key];
        else raw[change.key] = change.value;
      }
      return resolve(workspaceId, raw);
    },
  };
}

/** Parses one raw `bd config list --json` object into public, resolved values. */
export function parseStoreDisplay(
  raw: Record<string, unknown>,
  defaultName: string,
  defaults: StoreMetadataDefaults = {},
): WorkspaceDisplay {
  const diagnostics: string[] = [];
  const schema = raw[KEYS.schemaVersion];
  if (schema !== undefined && schema !== String(STORE_METADATA_SCHEMA_VERSION)) {
    return {
      name: defaultName,
      icon: DEFAULT_ICON,
      columns: {
        hideEmpty: defaults.hideEmpty !== false,
        autoCollapseEmpty: defaults.autoCollapseEmpty === true,
      },
      diagnostics: ["Store metadata schemaVersion is unsupported; documented defaults were used"],
    };
  }

  const name = textValue(raw[KEYS.name], "name", MAX_NAME, diagnostics, true) ?? defaultName;
  const icon = iconValue(raw[KEYS.icon], diagnostics) ?? DEFAULT_ICON;
  const description = textValue(
    raw[KEYS.description],
    "description",
    MAX_DESCRIPTION,
    diagnostics,
    false,
  );
  const hideEmpty = booleanValue(
    raw[KEYS.hideEmpty],
    "columns.hideEmpty",
    defaults.hideEmpty !== false,
    diagnostics,
  );
  const autoCollapseEmpty = booleanValue(
    raw[KEYS.autoCollapseEmpty],
    "columns.autoCollapseEmpty",
    defaults.autoCollapseEmpty === true,
    diagnostics,
  );

  return {
    name,
    icon,
    ...(description ? { description } : {}),
    columns: { hideEmpty, autoCollapseEmpty },
    overrides: {
      name: Object.hasOwn(raw, KEYS.name), icon: Object.hasOwn(raw, KEYS.icon),
      description: Object.hasOwn(raw, KEYS.description),
      hideEmpty: Object.hasOwn(raw, KEYS.hideEmpty),
      autoCollapseEmpty: Object.hasOwn(raw, KEYS.autoCollapseEmpty),
    },
    ...(diagnostics.length ? { diagnostics } : {}),
  };
}

/** Validates an incoming patch and plans the exact set/unset operations. */
export function planStoreMetadataUpdate(
  raw: Record<string, unknown>,
  patch: StoreMetadataPatch,
): readonly { readonly key: string; readonly value?: string }[] {
  if (!isRecord(patch)) throw new WriteCommandError("INVALID_REQUEST", "patch must be an object");
  const schema = raw[KEYS.schemaVersion];
  if (schema !== undefined && schema !== String(STORE_METADATA_SCHEMA_VERSION)) {
    throw new WriteCommandError("INVALID_REQUEST", "Store metadata schemaVersion is unsupported");
  }
  const changes: { key: string; value?: string }[] = [];
  const setText = (key: string, field: "name" | "icon" | "description", value: unknown) => {
    if (value === undefined) return;
    if (value === null || value === "") {
      if (Object.hasOwn(raw, key)) changes.push({ key });
      return;
    }
    const parsed = validatePatchText(field, value);
    if (raw[key] !== parsed) changes.push({ key, value: parsed });
  };

  setText(KEYS.name, "name", patch.name);
  setText(KEYS.icon, "icon", patch.icon);
  setText(KEYS.description, "description", patch.description);

  if (patch.columns !== undefined) {
    if (!isRecord(patch.columns)) {
      throw new WriteCommandError("INVALID_REQUEST", "columns must be an object");
    }
    for (const key of Object.keys(patch.columns)) {
      if (key !== "hideEmpty" && key !== "autoCollapseEmpty") {
        throw new WriteCommandError("INVALID_REQUEST", `columns.${key} is not editable`);
      }
    }
    for (const [field, key] of [
      ["hideEmpty", KEYS.hideEmpty],
      ["autoCollapseEmpty", KEYS.autoCollapseEmpty],
    ] as const) {
      const value = patch.columns[field];
      if (value === undefined) continue;
      if (value === null) {
        if (Object.hasOwn(raw, key)) changes.push({ key });
        continue;
      }
      if (typeof value !== "boolean") {
        throw new WriteCommandError("INVALID_REQUEST", `columns.${field} must be a boolean`);
      }
      if (raw[key] !== String(value)) changes.push({ key, value: String(value) });
    }
  }

  if (changes.length && raw[KEYS.schemaVersion] !== String(STORE_METADATA_SCHEMA_VERSION)) {
    changes.unshift({ key: KEYS.schemaVersion, value: String(STORE_METADATA_SCHEMA_VERSION) });
  }
  return changes;
}

function validatePatchText(field: "name" | "icon" | "description", value: unknown): string {
  if (typeof value !== "string") {
    throw new WriteCommandError("INVALID_REQUEST", `${field} must be a string or null`);
  }
  const text = value.trim();
  if (field === "icon") {
    if (!ICON_KEYS.has(text)) {
      throw new WriteCommandError("INVALID_REQUEST", "icon is not a supported viewer icon");
    }
    return text;
  }
  const limit = field === "name" ? MAX_NAME : MAX_DESCRIPTION;
  if (text.length === 0 && field === "name") {
    throw new WriteCommandError("INVALID_REQUEST", "name cannot be empty");
  }
  if (text.length > limit) {
    throw new WriteCommandError("INVALID_REQUEST", `${field} must be at most ${limit} characters`);
  }
  if (/[\u0000-\u001f\u007f]/.test(text)) {
    throw new WriteCommandError("INVALID_REQUEST", `${field} must not contain control characters`);
  }
  if (field === "name" && /[\r\n]/.test(text)) {
    throw new WriteCommandError("INVALID_REQUEST", "name must be one line");
  }
  return text;
}

function textValue(
  value: unknown,
  field: string,
  max: number,
  diagnostics: string[],
  required: boolean,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    diagnostics.push(`Store metadata ${field} is malformed and was ignored`);
    return undefined;
  }
  const text = value.trim();
  if ((required && !text) || text.length > max || /[\u0000-\u001f\u007f]/.test(text)) {
    diagnostics.push(`Store metadata ${field} is invalid and was ignored`);
    return undefined;
  }
  return text || undefined;
}

function iconValue(value: unknown, diagnostics: string[]): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !ICON_KEYS.has(value.trim())) {
    diagnostics.push("Store metadata icon is invalid and was ignored");
    return undefined;
  }
  return value.trim();
}

function booleanValue(
  value: unknown,
  field: string,
  fallback: boolean,
  diagnostics: string[],
): boolean {
  if (value === undefined) return fallback;
  if (value === true || value === "true") return true;
  if (value === false || value === "false") return false;
  diagnostics.push(`Store metadata ${field} is malformed and its default was used`);
  return fallback;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

class StoreMetadataReadError extends Error {
  readonly code: string;
  constructor(result?: FactoryReadResult<unknown>) {
    const error = result && !result.ok ? result.error : undefined;
    super(error?.message ?? "Store metadata could not be read");
    this.code = error?.code ?? "invalid_output";
  }
}
