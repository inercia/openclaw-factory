import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import type { StoreIdentity } from "./workspaces.ts";

export const STORE_ADOPTION_SCHEMA_VERSION = 1;

export interface StoreAdoptionEntry {
  readonly canonicalPath: string;
  readonly projectId: string;
  readonly decision: "adopted" | "ignored";
  readonly decidedAt: string;
  readonly decidedBy: string;
  readonly fingerprint: string;
}

interface StoreAdoptionDocument {
  readonly schemaVersion: number;
  readonly entries: readonly StoreAdoptionEntry[];
}

export interface StoreFingerprintInput {
  readonly canonicalPath: string;
  readonly identity: StoreIdentity;
}

/**
 * Decisions live outside every Factory store. The file is deliberately not a
 * Gateways/workspaces configuration file and never modifies openclaw.json.
 */
export class StoreAdoptionRegistry {
  private entries = new Map<string, StoreAdoptionEntry>();
  private loaded?: Promise<void>;
  private missing = false;

  constructor(
    readonly file: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async load(): Promise<void> {
    this.loaded ??= this.read();
    await this.loaded;
  }

  get(canonicalPath: string): StoreAdoptionEntry | undefined {
    return this.entries.get(canonicalPath);
  }

  isUninitialized(): boolean {
    return this.missing;
  }

  async decide(
    input: Omit<StoreAdoptionEntry, "decidedAt" | "decidedBy"> & { readonly decidedBy: string },
  ): Promise<StoreAdoptionEntry> {
    await this.load();
    const entry: StoreAdoptionEntry = {
      ...input,
      decidedAt: this.now().toISOString(),
    };
    const next = new Map(this.entries);
    next.set(entry.canonicalPath, entry);
    await this.persist(next);
    this.entries = next;
    return entry;
  }

  async forget(canonicalPath: string): Promise<void> {
    await this.load();
    const next = new Map(this.entries);
    if (!next.delete(canonicalPath)) return;
    await this.persist(next);
    this.entries = next;
  }

  private async read(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.missing = true;
        return;
      }
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error("Factory store adoption registry is invalid JSON");
    }
    if (!isRecord(parsed) || parsed.schemaVersion !== STORE_ADOPTION_SCHEMA_VERSION || !Array.isArray(parsed.entries)) {
      throw new Error("Factory store adoption registry has an unsupported shape");
    }
    const entries = new Map<string, StoreAdoptionEntry>();
    for (const value of parsed.entries) {
      if (
        !isRecord(value) ||
        typeof value.canonicalPath !== "string" || !value.canonicalPath.startsWith("/") ||
        typeof value.projectId !== "string" || !value.projectId ||
        (value.decision !== "adopted" && value.decision !== "ignored") ||
        typeof value.decidedAt !== "string" || !value.decidedAt ||
        typeof value.decidedBy !== "string" || !value.decidedBy ||
        typeof value.fingerprint !== "string" || !value.fingerprint
      ) {
        throw new Error("Factory store adoption registry contains an invalid entry");
      }
      entries.set(value.canonicalPath, value as unknown as StoreAdoptionEntry);
    }
    this.entries = entries;
  }

  private async persist(entries: ReadonlyMap<string, StoreAdoptionEntry>): Promise<void> {
    const directory = dirname(this.file);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    const document: StoreAdoptionDocument = {
      schemaVersion: STORE_ADOPTION_SCHEMA_VERSION,
      entries: [...entries.values()].sort((left, right) => left.canonicalPath.localeCompare(right.canonicalPath)),
    };
    try {
      await writeFile(temporary, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600, flag: "wx" });
      await chmod(temporary, 0o600);
      await rename(temporary, this.file);
      await chmod(this.file, 0o600);
      this.missing = false;
    } finally {
      await rm(temporary, { force: true });
    }
  }
}

export async function fingerprintStore(input: StoreFingerprintInput): Promise<string> {
  const details = await stat(`${input.canonicalPath}/.beads`);
  const material = JSON.stringify({
    canonicalPath: input.canonicalPath,
    projectId: input.identity.projectId,
    schemaVersion: input.identity.schemaVersion,
    doltMode: input.identity.doltMode,
    databaseName: input.identity.databaseName ?? null,
    device: String(details.dev),
    inode: String(details.ino),
  });
  return createHash("sha256").update(material).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
