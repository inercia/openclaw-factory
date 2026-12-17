/**
 * Host-side claim around one ticket's resolve+create. A lock file created with
 * O_EXCL is the atomic step; a stale lock expires after the TTL. Losers wait a
 * bounded time and then fail closed. Running without the claim could let one
 * caller treat another launch's not-yet-linked worktree as a stale reservation.
 */

import { mkdir, open, readFile, rm, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { TicketSessionClaim } from "../../shared/session-launch.ts";

export interface TicketClaimOptions {
  readonly dir: string;
  readonly ttlMs?: number;
  readonly waitMs?: number;
  readonly pollMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface TicketClaimHandle {
  readonly held: boolean;
  release(): Promise<void>;
}

export function createTicketClaim(
  options: TicketClaimOptions,
): TicketSessionClaim & { acquire(identity: string): Promise<TicketClaimHandle> } {
  const ttlMs = options.ttlMs ?? 30_000;
  const waitMs = options.waitMs ?? 10_000;
  const pollMs = options.pollMs ?? 100;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));

  const tryAcquire = async (path: string, owner: string): Promise<boolean> => {
    try {
      const handle = await open(path, "wx");
      try {
        await handle.writeFile(JSON.stringify({ owner, at: now() }));
      } finally {
        await handle.close();
      }
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      return false;
    }
  };

  const expired = async (path: string): Promise<boolean> => {
    try {
      const raw = JSON.parse(await readFile(path, "utf8")) as { at?: unknown };
      const at = typeof raw.at === "number" ? raw.at : (await stat(path)).mtimeMs;
      return now() - at >= ttlMs;
    } catch (error) {
      // A vanished lock is free; an unreadable one is judged by its age.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
      try {
        return now() - (await stat(path)).mtimeMs >= ttlMs;
      } catch {
        return true;
      }
    }
  };

  const acquire = async (identity: string): Promise<{ readonly held: boolean; release(): Promise<void> }> => {
    await mkdir(options.dir, { recursive: true });
    const path = join(options.dir, createHash("sha256").update(identity).digest("hex").slice(0, 32) + ".lock");
    const owner = `${process.pid}:${now()}:${Math.random().toString(36).slice(2)}`;
    const deadline = now() + waitMs;
    let held = false;
    for (;;) {
      if (await tryAcquire(path, owner)) { held = true; break; }
      if (await expired(path)) {
        await rm(path, { force: true });
        continue;
      }
      if (now() >= deadline) break;
      await sleep(pollMs);
    }
    return {
      held,
      release: async () => {
        if (held) {
          held = false;
          try {
            const current = JSON.parse(await readFile(path, "utf8")) as { owner?: unknown };
            if (current.owner === owner) await rm(path, { force: true });
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
        }
      },
    };
  };

  return {
    acquire,
    async run<T>(identity: string, work: () => Promise<T>): Promise<T> {
      const claim = await acquire(identity);
      if (!claim.held) {
        throw Object.assign(new Error(
          "Another Factory session launch still holds this ticket claim. Wait for it to finish and refresh before retrying; no session or worktree was changed.",
        ), { code: "SESSION_LAUNCH_BUSY" });
      }
      try {
        return await work();
      } finally {
        await claim.release();
      }
    },
  };
}
