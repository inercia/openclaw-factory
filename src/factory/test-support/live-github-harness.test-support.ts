import { execFile as execFileCallback } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import type {
  DeterministicProviderRequest,
  SyntheticBeadsFixture,
} from "./integration-fixtures.test-support.ts";
import {
  nativePrAutomationDeclarationKey,
  nativePrAutomationSessionTarget,
  type NativePrAutomationOption,
  type NativePrAutomationTarget,
} from "../delivery/native-pr-automations.ts";

const execFile = promisify(execFileCallback);
const REPOSITORY_PREFIX = "openclaw-factory-live-pr-";

export interface LiveGitHubHarnessConfig {
  readonly token: string;
  readonly retainRepository: boolean;
}

export interface DisposableGitHubRepository {
  readonly owner: string;
  readonly name: string;
  readonly fullName: string;
  readonly url: string;
  runGh(args: readonly string[], cwd?: string): Promise<string>;
  runGit(args: readonly string[], cwd: string): Promise<string>;
  close(input?: { readonly failure?: unknown }): Promise<{
    readonly state: "deleted" | "retained";
    readonly reason?: string;
  }>;
}

export interface NativeAutomationJobSpec {
  readonly declarationKey: string;
  readonly name: string;
  readonly agentId: string;
  readonly sessionKey: string;
  readonly owner: { readonly agentId: string; readonly sessionKey: string };
  readonly enabled: boolean;
  readonly schedule: { readonly kind: "every"; readonly everyMs: number };
  readonly sessionTarget: string;
  readonly payload: { readonly kind: "agentTurn"; readonly message: string; };
  readonly delivery: { readonly mode: "none" };
  readonly wakeMode: "now";
}

export interface RuntimeMemoryReading {
  readonly processId?: number;
  readonly rssBytes?: number;
  readonly containerCurrentBytes?: number;
  readonly containerMaxBytes?: number;
  readonly hostMemoryAvailableBytes?: number;
  readonly cgroupEvents?: Readonly<Record<string, number>>;
}

export function readLiveGitHubHarnessConfig(): LiveGitHubHarnessConfig | undefined {
  if (process.env.FACTORY_LIVE_GITHUB !== "1") return undefined;
  const token = process.env.GH_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim();
  if (!token) throw new Error(
    "FACTORY_LIVE_GITHUB=1 requires GH_TOKEN or GITHUB_TOKEN for a dedicated disposable GitHub fixture",
  );
  return {
    token,
    retainRepository: process.env.FACTORY_LIVE_GITHUB_RETAIN === "1",
  };
}

export async function provisionDisposableGitHubRepository(input: {
  readonly fixture: SyntheticBeadsFixture;
  readonly config: LiveGitHubHarnessConfig;
}): Promise<DisposableGitHubRepository> {
  const environment = githubEnvironment(input.fixture.root, input.config.token);
  const owner = (await command("gh", ["api", "user", "--jq", ".login"], input.fixture.root, environment)).trim();
  if (!/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/iu.test(owner)) {
    throw new Error(`GitHub returned an invalid disposable repository owner: ${JSON.stringify(owner)}`);
  }
  const name = `${REPOSITORY_PREFIX}${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
  const fullName = `${owner}/${name}`;
  const url = `https://github.com/${fullName}`;
  let created = false;
  let closed = false;
  const runGh = (args: readonly string[], cwd = input.fixture.root): Promise<string> =>
    command("gh", args, cwd, environment);
  const runGit = (args: readonly string[], cwd: string): Promise<string> =>
    command("git", args, cwd, environment);

  try {
    await fs.writeFile(
      path.join(input.fixture.repository.root, ".gitignore"),
      ".beads/\n.factory-integration-artifacts/\n",
      "utf8",
    );
    await fs.mkdir(path.join(input.fixture.repository.root, ".github", "workflows"), { recursive: true });
    await fs.writeFile(
      path.join(input.fixture.repository.root, ".github", "workflows", "fixture.yml"),
      [
        "name: disposable-fixture",
        "on:",
        "  pull_request:",
        "jobs:",
        "  verify:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - uses: actions/checkout@v4",
        "      - run: test \"$(cat status.txt)\" = ready",
        "",
      ].join("\n"),
      "utf8",
    );
    await fs.writeFile(path.join(input.fixture.repository.root, "status.txt"), "ready\n", "utf8");
    await runGit(["add", ".gitignore", ".github/workflows/fixture.yml", "status.txt"], input.fixture.repository.root);
    await runGit(["commit", "-m", "Add disposable GitHub fixture"], input.fixture.repository.root);
    await runGh([
      "repo", "create", name, "--private", "--source", input.fixture.repository.root,
      "--remote", "origin", "--push",
    ]);
    created = true;
    await runGh(["repo", "view", fullName, "--json", "name,owner,isPrivate"], input.fixture.root);
    return {
      owner,
      name,
      fullName,
      url,
      runGh,
      runGit,
      async close({ failure } = {}) {
        if (closed) return { state: "retained" as const, reason: "already closed" };
        closed = true;
        if (!created || !fullName.startsWith(`${owner}/${REPOSITORY_PREFIX}`)) {
          return { state: "deleted" as const };
        }
        if (!input.config.retainRepository && !failure) {
          try {
            await runGh(["repo", "delete", fullName, "--yes"], input.fixture.root);
            return { state: "deleted" as const };
          } catch (error) {
            return {
              state: "retained" as const,
              reason: `Automatic deletion was unavailable: ${errorText(error)}`,
            };
          }
        }
        return {
          state: "retained" as const,
          reason: input.config.retainRepository
            ? "FACTORY_LIVE_GITHUB_RETAIN=1"
            : "Failure evidence retained; delete the private disposable repository manually",
        };
      },
    };
  } catch (error) {
    if (created) {
      try {
        if (!input.config.retainRepository) await runGh(["repo", "delete", fullName, "--yes"]);
      } catch {
        // The original provisioning error remains authoritative. The caller's
        // failure evidence records the retained disposable repository name.
      }
    }
    throw Object.assign(new Error(`Disposable GitHub provisioning failed: ${errorText(error)}`), {
      disposableRepository: url,
    });
  }
}

export function buildNativeAutomationJob(
  target: NativePrAutomationTarget,
  option: NativePrAutomationOption,
): NativeAutomationJobSpec {
  const declarationKey = nativePrAutomationDeclarationKey(target, option);
  if (!declarationKey || !target.owner || !target.repo || !target.number) {
    throw new Error("Native automation target is incomplete");
  }
  const label = {
    autoFix: "Auto-fix CI and address comments",
    autoMerge: "Auto-merge when ready",
    autoArchive: "Auto-archive on merge or close",
  }[option];
  const identity = JSON.stringify({
    sessionKey: target.sessionKey,
    agentId: target.agentId,
    owner: target.owner.toLowerCase(),
    repo: target.repo.toLowerCase(),
    number: target.number,
    ...(option === "autoArchive" ? { sessionId: target.sessionId } : {}),
    declarationKey,
    sessionTarget: nativePrAutomationSessionTarget(target, option),
  });
  return {
    declarationKey,
    name: `${label}: ${target.owner}/${target.repo}#${target.number}`,
    agentId: target.agentId,
    sessionKey: target.sessionKey,
    owner: { agentId: target.agentId, sessionKey: target.sessionKey },
    enabled: true,
    schedule: { kind: "every", everyMs: 300_000 },
    sessionTarget: nativePrAutomationSessionTarget(target, option),
    payload: {
      kind: "agentTurn",
      message: `Run one bounded ${label} check for this exact target: ${identity}`,
    },
    delivery: { mode: "none" },
    wakeMode: "now",
  };
}

export async function readRuntimeMemory(processId: number | undefined): Promise<RuntimeMemoryReading> {
  const reading: {
    processId?: number;
    rssBytes?: number;
    containerCurrentBytes?: number;
    containerMaxBytes?: number;
    hostMemoryAvailableBytes?: number;
    cgroupEvents?: Record<string, number>;
  } = processId ? { processId } : {};
  if (processId) {
    const status = await readOptionalFile(`/proc/${processId}/status`);
    const rssKiB = status?.match(/^VmRSS:\s+(\d+)\s+kB$/mu)?.[1];
    if (rssKiB) reading.rssBytes = Number(rssKiB) * 1024;
  }
  const cgroup = await readEffectiveCgroupV2();
  if (cgroup) {
    reading.containerCurrentBytes = await readOptionalNumber(path.join(cgroup, "memory.current"));
    reading.containerMaxBytes = await readOptionalNumber(path.join(cgroup, "memory.max"));
    const events = await readOptionalFile(path.join(cgroup, "memory.events"));
    if (events) {
      reading.cgroupEvents = Object.fromEntries(events.trim().split("\n").flatMap((line) => {
        const [name, value] = line.split(/\s+/u);
        return name && /^\d+$/u.test(value ?? "") ? [[name, Number(value)]] : [];
      }));
    }
  }
  const memoryInfo = await readOptionalFile("/proc/meminfo");
  const availableKiB = memoryInfo?.match(/^MemAvailable:\s+(\d+)\s+kB$/mu)?.[1];
  if (availableKiB) reading.hostMemoryAvailableBytes = Number(availableKiB) * 1024;
  return reading;
}

export function toolReceipt(
  requests: readonly DeterministicProviderRequest[],
  expectedTool: string,
): Record<string, unknown> | undefined {
  for (const request of [...requests].reverse()) {
    const matches = collectObjects(request.body).filter((value) =>
      value.name === expectedTool ||
      (value.kind === "tool" && value.toolName === expectedTool) ||
      (typeof value.content === "string" && value.content.includes("requestId")),
    );
    for (const match of matches) {
      if (match.requestId) return match;
      if (typeof match.content === "string") {
        try {
          const parsed = JSON.parse(match.content) as unknown;
          if (isRecord(parsed) && typeof parsed.requestId === "string") return parsed;
        } catch {
          // Continue looking through the authoritative provider transcript.
        }
      }
    }
  }
  return undefined;
}

export function sha256Text(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function githubEnvironment(root: string, token: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: path.join(root, "home"),
    XDG_CONFIG_HOME: path.join(root, "xdg", "config"),
    XDG_CACHE_HOME: path.join(root, "xdg", "cache"),
    GH_TOKEN: token,
    GITHUB_TOKEN: token,
    CI: "true",
    NO_COLOR: "1",
  };
}

async function command(
  commandName: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  try {
    const result = await execFile(commandName, [...args], {
      cwd,
      env,
      encoding: "utf8",
      timeout: 120_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    return result.stdout;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${commandName} ${redactCommandArgs(args).join(" ")} failed: ${detail}`);
  }
}

function redactCommandArgs(args: readonly string[]): readonly string[] {
  return args.map((value) => /^gh[opsu]_/iu.test(value) ? "[REDACTED]" : value);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readEffectiveCgroupV2(): Promise<string | undefined> {
  const cgroup = await readOptionalFile("/proc/self/cgroup");
  const line = cgroup?.split("\n").find((entry) => entry.startsWith("0::"));
  if (!line) return undefined;
  const mount = await readOptionalFile("/proc/self/mountinfo");
  const mountPoint = mount?.split("\n").find((entry) => / - cgroup2 /u.test(entry))?.split(" ")[4];
  if (!mountPoint) return undefined;
  const relative = line.slice("0::".length).replace(/^\/+/, "");
  const candidate = path.join(mountPoint, relative);
  return await fs.stat(path.join(candidate, "memory.current")).then(() => candidate, () => undefined);
}

async function readOptionalFile(file: string): Promise<string | undefined> {
  try {
    return await fs.readFile(file, "utf8");
  } catch {
    return undefined;
  }
}

async function readOptionalNumber(file: string): Promise<number | undefined> {
  const text = await readOptionalFile(file);
  return text?.trim() && /^\d+$/u.test(text.trim()) ? Number(text.trim()) : undefined;
}

function collectObjects(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value.flatMap(collectObjects);
  if (!isRecord(value)) return [];
  return [value, ...Object.values(value).flatMap(collectObjects)];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
