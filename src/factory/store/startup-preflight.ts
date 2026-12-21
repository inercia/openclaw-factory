import {
  BD_INSTALL_URL,
  BD_PINNED_INSTALL_URL,
  DOLT_INSTALL_URL,
  type FactoryStartupPreflightResult,
} from "../../shared/startup-preflight.ts";
import {
  FACTORY_MINIMUM_BD_VERSION,
  isBdVersionSupported,
  parseBdVersionBanner,
  unsupportedBdVersionMessage,
} from "./bd-version.ts";
import type { FactoryReadResult } from "./store-client.ts";
import {
  compareVersions,
  DOLT_PINNED_VERSION,
  parseDoltVersion,
  spawnDoltRunner,
  type DoltRunner,
} from "./dolt-server.ts";
import { buildChildEnvironment } from "./store-client.ts";
import type { FactoryStoreReader, WorkspaceRegistry } from "./workspaces.ts";

export interface FactoryStartupPreflightOptions {
  readonly registry: WorkspaceRegistry;
  readonly reader: FactoryStoreReader;
  readonly doltExecutable: string;
  readonly checkDoltReachable?: (workspaceId: string) => Promise<boolean> | boolean;
  readonly doltRunner?: DoltRunner;
  readonly environment?: NodeJS.ProcessEnv;
  readonly now?: () => number;
  readonly log?: (message: string) => void;
}

type Success = Extract<FactoryStartupPreflightResult, { ok: true }>;

/**
 * Bounded, read-only setup check for the dashboard. Only successful results
 * are cached. The service is process-local, so plugin reloads and Gateway
 * restarts naturally invalidate every entry.
 */
export class FactoryStartupPreflight {
  private readonly cache = new Map<string, Success>();
  private readonly inflight = new Map<string, Promise<FactoryStartupPreflightResult>>();
  private readonly runner: DoltRunner;

  constructor(private readonly options: FactoryStartupPreflightOptions) {
    this.runner = options.doltRunner ?? spawnDoltRunner;
  }

  async check(
    workspaceId: string,
    refresh = false,
  ): Promise<FactoryStartupPreflightResult> {
    this.options.registry.resolve(workspaceId);
    if (refresh) this.cache.clear();
    const cached = this.cache.get(workspaceId);
    if (cached) return { ...cached, cached: true };
    const existing = this.inflight.get(workspaceId);
    if (existing) return existing;
    const pending = this.run(workspaceId)
      .then((result) => {
        if (result.ok) {
          this.cache.set(workspaceId, { ...result, cached: false });
        }
        return result;
      })
      .finally(() => {
        this.inflight.delete(workspaceId);
      });
    this.inflight.set(workspaceId, pending);
    return pending;
  }

  private async run(workspaceId: string): Promise<FactoryStartupPreflightResult> {
    const checkedAt = () => new Date(this.options.now?.() ?? Date.now()).toISOString();
    const bd = await this.options.reader.read<string>(workspaceId, { command: "version" });
    if (!bd.ok) {
      return this.failure(workspaceId, checkedAt(), bd.error.code === "missing_executable"
        ? {
            code: "bd_missing",
            message: `bd is not installed. Please download it from ${BD_INSTALL_URL}`,
            helpUrl: BD_INSTALL_URL,
          }
        : {
            code: "bd_unavailable",
            message: `bd could not run. Check the configured executable or download bd from ${BD_INSTALL_URL}`,
            helpUrl: BD_INSTALL_URL,
          }, bd);
    }
    const detectedBd = parseBdVersionBanner(bd.value)?.version;
    if (!detectedBd) {
      return this.failure(workspaceId, checkedAt(), {
        code: "bd_version_unsupported",
        message: unsupportedBdVersionMessage(),
        requiredVersion: FACTORY_MINIMUM_BD_VERSION,
        helpUrl: BD_PINNED_INSTALL_URL,
      });
    }
    if (!isBdVersionSupported(detectedBd)) {
      return this.failure(workspaceId, checkedAt(), {
        code: "bd_version_unsupported",
        message: unsupportedBdVersionMessage(detectedBd),
        detectedVersion: detectedBd,
        requiredVersion: FACTORY_MINIMUM_BD_VERSION,
        helpUrl: BD_PINNED_INSTALL_URL,
      });
    }

    const root = this.options.registry.resolve(workspaceId).root;
    const dolt = await this.runner.run(this.options.doltExecutable, ["version"], {
      cwd: root,
      timeoutMs: 5_000,
      maxOutputBytes: 64 * 1024,
      env: buildChildEnvironment(this.options.environment ?? process.env),
    });
    if (dolt.spawnError || dolt.exitCode !== 0) {
      return this.failure(workspaceId, checkedAt(), {
        code: "dolt_missing",
        message: `Dolt is not installed. Please download it from ${DOLT_INSTALL_URL}`,
        helpUrl: DOLT_INSTALL_URL,
      }, dolt.spawnError ?? dolt.stderr ?? dolt.stdout);
    }
    const detectedDolt = parseDoltVersion(dolt.stdout) ?? parseDoltVersion(dolt.stderr);
    if (!detectedDolt || compareVersions(detectedDolt, DOLT_PINNED_VERSION) < 0) {
      return this.failure(workspaceId, checkedAt(), {
        code: "dolt_version_unsupported",
        message: detectedDolt
          ? `Dolt ${detectedDolt} is not supported. Factory requires Dolt ${DOLT_PINNED_VERSION} or newer.`
          : `Dolt reported an unsupported version. Factory requires Dolt ${DOLT_PINNED_VERSION} or newer.`,
        ...(detectedDolt ? { detectedVersion: detectedDolt } : {}),
        requiredVersion: DOLT_PINNED_VERSION,
        helpUrl: DOLT_INSTALL_URL,
      });
    }

    if (this.options.checkDoltReachable) {
      let reachable = false;
      try {
        reachable = await this.options.checkDoltReachable(workspaceId);
      } catch (error) {
        return this.failure(workspaceId, checkedAt(), {
          code: "dolt_unreachable",
          message: "The Dolt server is not reachable. Start or repair the server, then retry.",
        }, error);
      }
      if (!reachable) {
        return this.failure(workspaceId, checkedAt(), {
          code: "dolt_unreachable",
          message: "The Dolt server is not reachable. Start or repair the server, then retry.",
        });
      }
    }

    try {
      await this.options.registry.verify(workspaceId, this.options.reader);
    } catch (error) {
      return this.failure(workspaceId, checkedAt(), {
        code: "store_invalid",
        message: "The Factory store could not be verified. Check the configured store, then retry.",
      }, error);
    }

    return {
      ok: true,
      workspaceId,
      checkedAt: checkedAt(),
      cached: false,
      bdVersion: detectedBd,
      doltVersion: detectedDolt,
    };
  }

  private failure(
    workspaceId: string,
    checkedAt: string,
    error: Extract<FactoryStartupPreflightResult, { ok: false }>["error"],
    diagnostic?: FactoryReadResult<unknown> | unknown,
  ): Extract<FactoryStartupPreflightResult, { ok: false }> {
    const detail = diagnostic instanceof Error
      ? diagnostic.message
      : typeof diagnostic === "object" && diagnostic !== null && "error" in diagnostic
        ? String((diagnostic as { error: unknown }).error)
        : typeof diagnostic === "string"
          ? diagnostic
          : "";
    this.options.log?.(
      `factory: startup preflight failed workspace=${workspaceId} code=${error.code}` +
        (detail ? ` detail=${detail}` : ""),
    );
    return { ok: false, workspaceId, checkedAt, error };
  }
}
