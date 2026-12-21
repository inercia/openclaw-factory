import { spawn } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  closeSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { join, resolve } from "node:path";
import {
  FACTORY_DEFAULT_WORKSPACE_ID,
  type FactoryStoreBootstrapErrorCode,
  type FactoryStoreBootstrapResult,
} from "../../shared/store-bootstrap.ts";
import {
  BD_INSTALL_URL,
  BD_PINNED_INSTALL_URL,
  DOLT_INSTALL_URL,
} from "../../shared/startup-preflight.ts";
import {
  FACTORY_PINNED_VERSION,
  parseBdVersionBanner,
  unsupportedBdVersionMessage,
} from "./bd-version.ts";
import { compareVersions, DOLT_PINNED_VERSION, parseDoltVersion } from "./dolt-server.ts";
import { buildChildEnvironment, createCliStoreClient } from "./store-client.ts";
import { WorkspaceRegistry } from "./workspaces.ts";

interface CommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly spawnError?: string;
}

export interface FactoryBootstrapCommandRunner {
  run(
    executable: string,
    args: readonly string[],
    options: { readonly cwd: string; readonly timeoutMs: number; readonly environment: NodeJS.ProcessEnv },
  ): Promise<CommandResult>;
}

export interface FactoryStoreBootstrapOptions {
  readonly stateRoot: string;
  readonly executable: string;
  readonly doltExecutable: string;
  readonly defaultRoot?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly configuredWorkspaceIds: () => readonly string[];
  readonly verifyConfigured: (workspaceId: string) => Promise<void>;
  readonly mutateConfig: (input: {
    readonly workspaceId: string;
    readonly root: string;
  }) => Promise<void>;
  readonly runner?: FactoryBootstrapCommandRunner;
  readonly verifyTarget?: (input: {
    readonly workspaceId: string;
    readonly root: string;
  }) => Promise<void>;
}

const COMMAND_TIMEOUT_MS = 20_000;

export class FactoryStoreBootstrapError extends Error {
  constructor(
    readonly code: FactoryStoreBootstrapErrorCode,
    message: string,
    readonly helpUrl?: string,
  ) {
    super(message);
    this.name = "FactoryStoreBootstrapError";
  }
}

/** One bounded, operator-owned route from no workspace to a verified store. */
export class FactoryStoreBootstrap {
  private readonly runner: FactoryBootstrapCommandRunner;
  private inFlight: Promise<FactoryStoreBootstrapResult> | undefined;

  constructor(private readonly options: FactoryStoreBootstrapOptions) {
    this.runner = options.runner ?? spawnCommandRunner;
  }

  bootstrap(): Promise<FactoryStoreBootstrapResult> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.run().catch((error): FactoryStoreBootstrapResult => {
      if (error instanceof FactoryStoreBootstrapError) {
        return {
          ok: false,
          error: {
            code: error.code,
            message: error.message,
            ...(error.helpUrl ? { helpUrl: error.helpUrl } : {}),
          },
        };
      }
      return {
        ok: false,
        error: {
          code: "bootstrap_failed",
          message: "Factory could not create the default store. Retry after checking the Gateway logs.",
        },
      };
    }).finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  private async run(): Promise<FactoryStoreBootstrapResult> {
    const configured = this.options.configuredWorkspaceIds();
    if (configured.length) {
      for (const workspaceId of configured) await this.options.verifyConfigured(workspaceId);
      return {
        ok: true,
        state: "configured",
        workspaceId: configured[0]!,
        boardReadable: true,
      };
    }

    await this.verifyPrerequisites();
    const root = resolveDefaultStoreRoot(this.options.stateRoot, this.options.defaultRoot);
    const parent = resolve(root, "..");
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    assertSafeDestination(root);

    const lockPath = `${root}.factory-bootstrap.lock`;
    let lock: number | undefined;
    try {
      lock = openSync(lockPath, "wx", 0o600);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") {
        throw new FactoryStoreBootstrapError(
          "bootstrap_failed",
          "Another default-store setup is already in progress. Retry when it finishes.",
        );
      }
      throw new FactoryStoreBootstrapError(
        "invalid_destination",
        "The default store destination cannot be locked safely.",
      );
    }

    let createdRoot = false;
    let adopted = false;
    let verified = false;
    const before = new Set<string>();
    try {
      if (existsSync(root)) {
        const stats = lstatSync(root);
        if (!stats.isDirectory() || stats.isSymbolicLink()) {
          throw new FactoryStoreBootstrapError(
            "invalid_destination",
            "The default store destination is not a regular directory.",
          );
        }
        for (const entry of readdirSync(root)) before.add(entry);
      } else {
        mkdirSync(root, { mode: 0o700 });
        createdRoot = true;
      }

      const beadsDir = join(root, ".beads");
      if (existsSync(beadsDir)) {
        adopted = true;
        await this.verifyTarget(root);
        verified = true;
      } else {
        if (before.size) {
          throw new FactoryStoreBootstrapError(
            "invalid_destination",
            "The default store destination is not empty and does not contain a Factory store.",
          );
        }
        await this.initialize(root);
        await this.verifyTarget(root);
        verified = true;
      }

      await this.options.mutateConfig({
        workspaceId: FACTORY_DEFAULT_WORKSPACE_ID,
        root,
      });

      return {
        ok: true,
        state: adopted ? "adopted" : "created",
        workspaceId: FACTORY_DEFAULT_WORKSPACE_ID,
        boardReadable: true,
      };
    } catch (error) {
      if (!verified && !adopted && existsSync(join(root, ".beads"))) {
        await this.stopFailedTarget(root);
      }
      if (!verified && !adopted && !before.has(".beads") && createdRoot) {
        rmSync(root, { recursive: true, force: true });
      } else if (!verified && !adopted && !before.has(".beads")) {
        for (const entry of readdirSync(root)) {
          if (!before.has(entry)) rmSync(join(root, entry), { recursive: true, force: true });
        }
      }
      throw error;
    } finally {
      if (lock !== undefined) closeSync(lock);
      try {
        unlinkSync(lockPath);
      } catch {
        // The operation result already carries the meaningful failure.
      }
    }
  }

  private async verifyPrerequisites(): Promise<void> {
    const cwd = this.options.stateRoot;
    mkdirSync(cwd, { recursive: true, mode: 0o700 });
    const environment = buildChildEnvironment(this.options.environment ?? process.env);
    const bd = await this.runner.run(this.options.executable, ["--version"], {
      cwd,
      timeoutMs: 5_000,
      environment,
    });
    if (bd.spawnError || bd.exitCode !== 0) {
      throw new FactoryStoreBootstrapError(
        "bd_missing",
        `bd is not installed. Please download it from ${BD_INSTALL_URL}`,
        BD_INSTALL_URL,
      );
    }
    const detectedBd = parseBdVersionBanner(bd.stdout)?.version;
    if (!detectedBd || detectedBd !== FACTORY_PINNED_VERSION) {
      throw new FactoryStoreBootstrapError(
        "bd_version_unsupported",
        unsupportedBdVersionMessage(detectedBd),
        BD_PINNED_INSTALL_URL,
      );
    }

    const dolt = await this.runner.run(this.options.doltExecutable, ["version"], {
      cwd,
      timeoutMs: 5_000,
      environment,
    });
    if (dolt.spawnError || dolt.exitCode !== 0) {
      throw new FactoryStoreBootstrapError(
        "dolt_missing",
        `Dolt is not installed. Please download it from ${DOLT_INSTALL_URL}`,
        DOLT_INSTALL_URL,
      );
    }
    const detectedDolt = parseDoltVersion(dolt.stdout) ?? parseDoltVersion(dolt.stderr);
    if (!detectedDolt || compareVersions(detectedDolt, DOLT_PINNED_VERSION) < 0) {
      throw new FactoryStoreBootstrapError(
        "dolt_version_unsupported",
        `Factory requires Dolt ${DOLT_PINNED_VERSION} or newer.`,
        DOLT_INSTALL_URL,
      );
    }
  }

  private async initialize(root: string): Promise<void> {
    const result = await this.runner.run(
      this.options.executable,
      [
        "init",
        "--prefix",
        FACTORY_DEFAULT_WORKSPACE_ID,
        "--server",
        "--non-interactive",
        "--skip-agents",
        "--skip-hooks",
      ],
      {
        cwd: root,
        timeoutMs: COMMAND_TIMEOUT_MS,
        environment: buildChildEnvironment(this.options.environment ?? process.env),
      },
    );
    if (result.spawnError || result.exitCode !== 0) {
      throw new FactoryStoreBootstrapError(
        "bootstrap_failed",
        "Factory could not initialize the default store. Check that Dolt can create a local server, then retry.",
      );
    }
  }

  private async stopFailedTarget(root: string): Promise<void> {
    try {
      await this.runner.run(this.options.executable, ["-C", root, "dolt", "stop"], {
        cwd: root,
        timeoutMs: 5_000,
        environment: buildChildEnvironment(this.options.environment ?? process.env),
      });
    } catch {
      // Cleanup below is best effort; the original failure remains authoritative.
    }
  }

  private async verifyTarget(root: string): Promise<void> {
    try {
      if (this.options.verifyTarget) {
        await this.options.verifyTarget({ workspaceId: FACTORY_DEFAULT_WORKSPACE_ID, root });
        return;
      }
      const registry = WorkspaceRegistry.create({
        executable: this.options.executable,
        workspaces: { [FACTORY_DEFAULT_WORKSPACE_ID]: root },
      });
      const reader = createCliStoreClient({
        executable: this.options.executable,
        workspaces: registry.roots(),
        ...(this.options.environment ? { environment: this.options.environment } : {}),
      });
      try {
        await registry.verify(FACTORY_DEFAULT_WORKSPACE_ID, reader);
        const board = await reader.read<unknown>(FACTORY_DEFAULT_WORKSPACE_ID, { command: "list" });
        if (!board.ok || !Array.isArray(board.value)) {
          throw new FactoryStoreBootstrapError(
            "store_invalid",
            "The default store could not be read after initialization.",
          );
        }
      } finally {
        await reader.close();
      }
    } catch (error) {
      if (error instanceof FactoryStoreBootstrapError) throw error;
      throw new FactoryStoreBootstrapError(
        "store_invalid",
        "The default store did not verify as a server-mode Factory store.",
      );
    }
  }
}

export function resolveDefaultStoreRoot(stateRoot: string, configuredRoot?: string): string {
  const parent = configuredRoot ?? join(stateRoot, "plugins", "factory", "stores");
  return join(resolve(parent), FACTORY_DEFAULT_WORKSPACE_ID);
}

function assertSafeDestination(root: string): void {
  if (!root.startsWith("/") || root === "/" || root.endsWith("/.")) {
    throw new FactoryStoreBootstrapError(
      "invalid_destination",
      "The default store destination is not a bounded absolute root.",
    );
  }
  const beadsParent = join(root, "..", ".beads");
  try {
    if (existsSync(beadsParent) && statSync(beadsParent).isDirectory()) {
      throw new FactoryStoreBootstrapError(
        "invalid_destination",
        "The default store destination overlaps another Beads store.",
      );
    }
  } catch (error) {
    if (error instanceof FactoryStoreBootstrapError) throw error;
    throw new FactoryStoreBootstrapError(
      "invalid_destination",
      "The default store destination could not be inspected safely.",
    );
  }
}

const spawnCommandRunner: FactoryBootstrapCommandRunner = {
  run(executable, args, options) {
    return new Promise((resolvePromise) => {
      let stdout = "";
      let stderr = "";
      let outputBytes = 0;
      let overflow = false;
      let settled = false;
      const finish = (result: CommandResult) => {
        if (settled) return;
        settled = true;
        resolvePromise(result);
      };
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(executable, [...args], {
          cwd: options.cwd,
          env: options.environment,
          shell: false,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (error) {
        finish({ stdout: "", stderr: "", exitCode: null, spawnError: String(error) });
        return;
      }
      const timeout = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs);
      timeout.unref?.();
      const capture = (chunk: Buffer, target: "stdout" | "stderr") => {
        outputBytes += chunk.length;
        if (outputBytes > 64 * 1024) {
          overflow = true;
          child.kill("SIGKILL");
          return;
        }
        if (target === "stdout") stdout += chunk.toString("utf8");
        else stderr += chunk.toString("utf8");
      };
      child.stdout?.on("data", (chunk: Buffer) => capture(chunk, "stdout"));
      child.stderr?.on("data", (chunk: Buffer) => capture(chunk, "stderr"));
      child.on("error", (error: NodeJS.ErrnoException) => {
        clearTimeout(timeout);
        finish({ stdout, stderr, exitCode: null, spawnError: error.code ?? error.message });
      });
      child.on("close", (code) => {
        clearTimeout(timeout);
        finish({
          stdout,
          stderr,
          exitCode: code,
          ...(overflow ? { spawnError: "output budget exceeded" } : {}),
        });
      });
    });
  },
};
