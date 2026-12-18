import { execFile as execFileCallback } from "node:child_process";
import { promises as fs } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { connect, createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);
const FIXTURE_PREFIX = "factory-integration-";
const DEFAULT_BD_TIMEOUT_MS = 20_000;
const DEFAULT_PROVIDER_ID = "factory-fixture";
const DEFAULT_MODEL_ID = "deterministic-agent";

export interface SyntheticRepositoryFixture {
  readonly root: string;
  readonly name: string;
  readonly initialCommit: string;
}

export interface SyntheticTicketSpec {
  readonly key: string;
  readonly title: string;
  readonly description?: string;
  readonly acceptance?: string;
  readonly priority?: number;
  readonly status?: string;
  readonly type?: "bug" | "feature" | "task" | "epic" | "chore" | "decision" | "spike" | "story" | "milestone";
  readonly assignee?: string;
  readonly dependsOn?: readonly string[];
  readonly createdAt?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface SyntheticBoardSpec {
  readonly key: string;
  readonly title: string;
  readonly icon?: string;
  readonly color?: string;
}

export interface SyntheticScenarioSpec {
  readonly board: SyntheticBoardSpec;
  readonly tickets: readonly SyntheticTicketSpec[];
  readonly schedulerAlternatives?: readonly (readonly string[])[];
}

export interface SyntheticIssueRow {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly priority: number;
  readonly created_at: string;
  readonly updated_at: string;
  readonly parent?: string;
  readonly assignee?: string;
  readonly metadata?: Record<string, unknown>;
  readonly dependencies?: readonly unknown[];
}

export interface SyntheticSessionTarget {
  readonly workspaceId: string;
  readonly ticketId: string;
  readonly agentId: string;
  readonly role: "primary" | "reviewer" | "integrator";
  readonly sessionKey: string;
  readonly actor: string;
}

export interface DeterministicAgentAction {
  readonly name: string;
  readonly command?: string;
  readonly arguments?:
    | Readonly<Record<string, unknown>>
    | ((context: {
        readonly ordinal: number;
        readonly body: unknown;
        readonly ticketId?: string;
      }) => Readonly<Record<string, unknown>>);
  readonly callId?: string;
}

export interface DeterministicAgentStep {
  readonly text?: string;
  readonly action?: DeterministicAgentAction;
  readonly failure?: {
    readonly code: string;
    readonly message: string;
  };
}

export interface DeterministicProviderRequest {
  readonly ordinal: number;
  readonly path: string;
  readonly method: string;
  readonly body: unknown;
}

export interface DeterministicAgentProvider {
  readonly baseUrl: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly model: string;
  readonly port: number;
  readonly config: {
    readonly models: {
      readonly providers: Record<string, {
        readonly baseUrl: string;
        readonly api: "openai-completions";
        readonly auth: "none";
        readonly models: readonly [{
          readonly id: string;
          readonly name: string;
          readonly contextWindow: number;
          readonly maxTokens: number;
        }];
      }>;
    };
    readonly agents: {
      readonly defaults: { readonly model: { readonly primary: string } };
    };
  };
  readonly requests: readonly DeterministicProviderRequest[];
  readonly remaining: number;
  close(): Promise<void>;
}

export interface SyntheticBeadsFixture {
  readonly root: string;
  readonly storeRoot: string;
  readonly repository: SyntheticRepositoryFixture;
  readonly boardId: string;
  readonly scenario: SyntheticScenarioSpec;
  readonly ticketIds: Readonly<Record<string, string>>;
  runBd(args: readonly string[]): Promise<string>;
  runBdAs(actor: string, args: readonly string[]): Promise<string>;
  list(): Promise<readonly SyntheticIssueRow[]>;
  show(key: string): Promise<SyntheticIssueRow>;
  ready(): Promise<readonly SyntheticIssueRow[]>;
  update(key: string, input: {
    readonly status?: string;
    readonly priority?: number;
    readonly assignee?: string;
  }): Promise<SyntheticIssueRow>;
  addDependency(key: string, dependsOn: string): Promise<void>;
  removeDependency(key: string, dependsOn: string): Promise<void>;
  cleanup(): Promise<void>;
}

function commandError(command: string, args: readonly string[], cause: unknown): Error {
  const rendered = [command, ...args].join(" ");
  if (cause instanceof Error) {
    return Object.assign(new Error(`Fixture command failed: ${rendered}\n${cause.message}`), { cause });
  }
  return new Error(`Fixture command failed: ${rendered}`);
}

function freshEnvironment(root: string, sharedHomeRoot = root): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key.startsWith("BEADS_") || key === "BD_NON_INTERACTIVE" || key.startsWith("OPENCLAW_")) continue;
    env[key] = value;
  }
  return {
    ...env,
    BD_NON_INTERACTIVE: "1",
    CI: "true",
    NO_COLOR: "1",
    HOME: path.join(sharedHomeRoot, "home"),
    XDG_CONFIG_HOME: path.join(sharedHomeRoot, "xdg"),
    GIT_AUTHOR_NAME: "Factory Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Factory Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
}

async function run(
  command: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv; readonly timeoutMs?: number },
): Promise<string> {
  try {
    const result = await execFile(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      timeout: options.timeoutMs ?? DEFAULT_BD_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
      encoding: "utf8",
    });
    return result.stdout;
  } catch (error) {
    throw commandError(command, args, error);
  }
}

async function parseJson<T>(text: string, command: string): Promise<T> {
  try {
    return JSON.parse(text) as T;
  } catch (error) {
    throw Object.assign(new Error(`${command} did not return valid JSON: ${text}`), { cause: error });
  }
}

function assertInsideTemporaryRoot(root: string): void {
  const resolved = path.resolve(root);
  const temporary = safeTemporaryRoot();
  const relative = path.relative(temporary, resolved);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Refusing to reuse a non-temporary integration fixture root: ${resolved}`);
  }
  if (!path.basename(resolved).startsWith(FIXTURE_PREFIX)) {
    throw new Error(`Refusing an integration fixture root without the ${FIXTURE_PREFIX} safety prefix`);
  }
}

async function assertFreshRoot(root: string): Promise<void> {
  assertInsideTemporaryRoot(root);
  try {
    const entries = await fs.readdir(root);
    if (entries.length > 0) throw new Error(`Integration fixture root is not fresh: ${root}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

export async function createSyntheticFixtureRoot(): Promise<string> {
  return fs.mkdtemp(path.join(safeTemporaryRoot(), FIXTURE_PREFIX));
}

function safeTemporaryRoot(): string {
  const prohibited = [
    process.env.OPENCLAW_STATE_DIR,
    process.env.OPENCLAW_HOME,
    process.env.HOME ? path.join(process.env.HOME, ".openclaw") : undefined,
  ].filter((value): value is string => Boolean(value)).map((value) => path.resolve(value));
  for (const candidate of [os.tmpdir(), "/tmp", "/var/tmp"]) {
    const resolved = path.resolve(candidate);
    if (prohibited.some((root) => isInside(root, resolved))) continue;
    return resolved;
  }
  throw new Error("No temporary directory independent of production OpenClaw state is available");
}

async function allocateLoopbackPort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("Could not allocate a loopback port for the synthetic Beads server"));
        return;
      }
      server.close((error) => error ? reject(error) : resolve(address.port));
    });
  });
}

function isInside(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

export async function createSyntheticRepository(
  root: string,
  name: string,
  files: Readonly<Record<string, string>> = {},
): Promise<SyntheticRepositoryFixture> {
  assertInsideTemporaryRoot(root);
  if (!/^[a-z0-9][a-z0-9-]*$/i.test(name)) throw new Error(`Invalid synthetic repository name: ${name}`);
  const repositoryRoot = path.join(root, name);
  await fs.mkdir(repositoryRoot, { recursive: false });
  const env = freshEnvironment(root);
  await run("git", ["init", "--initial-branch=main"], { cwd: repositoryRoot, env });
  const content = Object.keys(files).length > 0 ? files : { "README.md": `# ${name}\n\nSynthetic integration repository.\n` };
  for (const [relativePath, value] of Object.entries(content)) {
    const target = path.resolve(repositoryRoot, relativePath);
    if (!target.startsWith(`${repositoryRoot}${path.sep}`)) throw new Error(`Repository fixture path escapes its root: ${relativePath}`);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, value, "utf8");
  }
  await run("git", ["add", "."], { cwd: repositoryRoot, env });
  await run("git", ["commit", "-m", "Initial synthetic repository"], { cwd: repositoryRoot, env });
  const initialCommit = (await run("git", ["rev-parse", "HEAD"], { cwd: repositoryRoot, env })).trim();
  return { root: repositoryRoot, name, initialCommit };
}

function scenarioKey(value: string): string {
  if (!/^[a-z0-9][a-z0-9-]*$/i.test(value)) throw new Error(`Invalid fixture key: ${value}`);
  return value.toLowerCase();
}

function issueId(prefix: string, key: string): string {
  return `${prefix}-${scenarioKey(key)}`;
}

function validateScenario(scenario: SyntheticScenarioSpec): void {
  scenarioKey(scenario.board.key);
  const keys = new Set<string>();
  for (const ticket of scenario.tickets) {
    const key = scenarioKey(ticket.key);
    if (keys.has(key)) throw new Error(`Duplicate synthetic ticket key: ${key}`);
    keys.add(key);
    if (ticket.priority !== undefined && (!Number.isInteger(ticket.priority) || ticket.priority < 0 || ticket.priority > 4)) {
      throw new Error(`Synthetic ticket ${key} has invalid priority`);
    }
    if (ticket.createdAt !== undefined && !Number.isFinite(Date.parse(ticket.createdAt))) {
      throw new Error(`Synthetic ticket ${key} has invalid createdAt`);
    }
  }
  for (const ticket of scenario.tickets) {
    for (const dependency of ticket.dependsOn ?? []) {
      if (!keys.has(scenarioKey(dependency))) throw new Error(`Synthetic ticket ${ticket.key} depends on unknown key ${dependency}`);
    }
  }
  for (const alternative of scenario.schedulerAlternatives ?? []) {
    if (alternative.length === 0) throw new Error("Scheduler alternatives must not be empty");
    for (const key of alternative) {
      if (!keys.has(scenarioKey(key))) throw new Error(`Scheduler alternative references unknown key ${key}`);
    }
  }
}

export function defineSyntheticScenario(spec: SyntheticScenarioSpec): SyntheticScenarioSpec {
  validateScenario(spec);
  return Object.freeze({
    board: Object.freeze({ ...spec.board }),
    tickets: Object.freeze(spec.tickets.map((ticket) => Object.freeze({
      ...ticket,
      dependsOn: ticket.dependsOn ? Object.freeze([...ticket.dependsOn]) : undefined,
      metadata: ticket.metadata ? Object.freeze({ ...ticket.metadata }) : undefined,
    }))),
    schedulerAlternatives: spec.schedulerAlternatives
      ? Object.freeze(spec.schedulerAlternatives.map((alternative) => Object.freeze([...alternative])))
      : undefined,
  });
}

function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

async function createBeadsFixture(
  requestedRoot: string | undefined,
  spec: SyntheticScenarioSpec,
  options: {
    readonly prefix?: string;
    readonly sharedHomeRoot?: string;
    readonly manageSharedServer?: boolean;
    readonly externalServer?: { readonly port: number; readonly database: string };
  } = {},
): Promise<SyntheticBeadsFixture> {
  validateScenario(spec);
  const root = requestedRoot ? path.resolve(requestedRoot) : await createSyntheticFixtureRoot();
  await assertFreshRoot(root);
  await fs.mkdir(path.join(root, "home"), { recursive: true });
  await fs.mkdir(path.join(root, "xdg"), { recursive: true });
  const sharedHomeRoot = options.sharedHomeRoot ? path.resolve(options.sharedHomeRoot) : root;
  await fs.mkdir(path.join(sharedHomeRoot, "home"), { recursive: true });
  await fs.mkdir(path.join(sharedHomeRoot, "xdg"), { recursive: true });
  const env = freshEnvironment(root, sharedHomeRoot);
  const repository = await createSyntheticRepository(root, "repository");
  const storeRoot = repository.root;
  const actor = "factory-integration-fixture";
  const prefix = options.prefix ?? "fx";
  const manageSharedServer = options.manageSharedServer !== false;

  const runBd = async (args: readonly string[]): Promise<string> =>
    run("bd", ["--actor", actor, ...args], { cwd: storeRoot, env });
  const runBdAs = async (writeActor: string, args: readonly string[]): Promise<string> =>
    run("bd", ["--actor", writeActor, ...args], { cwd: storeRoot, env });

  let cleaned = false;
  let initialized = false;
  let ownedServerPort: number | undefined;
  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    const errors: unknown[] = [];
    let ownedDoltPid: number | undefined;
    if (initialized && manageSharedServer) {
      try {
        const status = JSON.parse(await run("bd", ["--actor", actor, "dolt", "status", "--json"], {
          cwd: storeRoot,
          env,
          timeoutMs: 5_000,
        })) as { running?: boolean; pid?: number };
        if (status.running && Number.isInteger(status.pid)) ownedDoltPid = status.pid;
      } catch (error) {
        errors.push(error);
      }
    }
    if (manageSharedServer) {
      try {
        await run("bd", ["--actor", actor, "dolt", "stop"], { cwd: storeRoot, env, timeoutMs: 5_000 });
      } catch (error) {
        if (initialized) errors.push(error);
      }
    }
    if (ownedDoltPid && await processExists(ownedDoltPid)) {
      try {
        await stopOwnedDoltProcess(ownedDoltPid, root);
      } catch (error) {
        errors.push(error);
      }
    }
    if (manageSharedServer) {
      const deadline = Date.now() + 5_000;
      if (ownedDoltPid && await processExists(ownedDoltPid)) {
        try { await stopOwnedDoltProcess(ownedDoltPid, root); } catch (error) { errors.push(error); }
      }
      if (ownedServerPort !== undefined) {
        let released = false;
        while (Date.now() < deadline) {
          try {
            await assertListenerReleased(ownedServerPort);
            released = true;
            break;
          } catch {
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
        }
        if (!released) errors.push(new Error(`Fixture Dolt port ${ownedServerPort} is still accepting connections`));
      }
    }
    try {
      await fs.rm(root, { recursive: true, force: true });
    } catch (error) {
      errors.push(error);
    }
    if (await fs.stat(root).then(() => true, () => false)) {
      errors.push(new Error(`Temporary integration fixture root was not removed: ${root}`));
    }
    if (errors.length > 0) {
      const detail = errors.map((error) => error instanceof Error ? error.message : String(error)).join("; ");
      throw new AggregateError(errors, `Synthetic fixture cleanup failed for ${root}: ${detail}`);
    }
  };

  try {
    const serverPort = options.externalServer?.port ?? await allocateLoopbackPort();
    if (!options.externalServer) ownedServerPort = serverPort;
    await runBd([
      "init", "--prefix", prefix,
      ...(options.externalServer
        ? [
            "--server", "--external",
            "--server-port", String(options.externalServer.port),
            "--database", options.externalServer.database,
          ]
        : ["--shared-server", "--server-port", String(serverPort)]),
      "--skip-hooks", "--skip-agents", "--non-interactive", "--quiet",
    ]);
    initialized = true;
    const boardId = issueId(prefix, spec.board.key);
    const boardMetadata = JSON.stringify({
      openclawFactory: {
        kind: "board",
        schemaVersion: 1,
        board: {
          key: spec.board.key,
          ...(spec.board.icon ? { icon: spec.board.icon } : {}),
          ...(spec.board.color ? { color: spec.board.color } : {}),
        },
      },
    });
    await runBd([
      "create", "--id", boardId, "--title", spec.board.title, "--type", "epic",
      "--description", "Synthetic fixture board.", "--metadata", boardMetadata,
      "--labels", "openclaw:board,openclaw:integration-fixture", "--json",
    ]);

    const ticketIds: Record<string, string> = {};
    for (const ticket of spec.tickets) {
      const key = scenarioKey(ticket.key);
      const metadata = {
        "factory.repo": storeRoot,
        worktreeMode: "managed",
        ...(ticket.createdAt ? { "fixture.createdAt": ticket.createdAt } : {}),
        ...(ticket.metadata ?? {}),
      };
      const output = await runBd([
        "create", "--title", ticket.title,
        "--type", ticket.type ?? "task",
        "--description", ticket.description ?? `Synthetic task ${key}.`,
        "--acceptance", ticket.acceptance ?? "Synthetic fixture state is observable.",
        "--priority", String(ticket.priority ?? 2),
        "--status", ticket.status ?? "open",
        ...(ticket.assignee ? ["--assignee", ticket.assignee] : []),
        "--parent", boardId,
        "--metadata", JSON.stringify(metadata),
        "--labels", "openclaw:integration-fixture",
        "--json",
      ]);
      const created = await parseJson<readonly SyntheticIssueRow[] | SyntheticIssueRow>(output, "bd create");
      const row = Array.isArray(created) ? created[0] : created;
      if (!row?.id) throw new Error(`Synthetic ticket creation returned no ID for ${key}`);
      ticketIds[key] = row.id;
    }

    for (const ticket of spec.tickets) {
      const id = ticketIds[scenarioKey(ticket.key)]!;
      for (const dependency of ticket.dependsOn ?? []) {
        await runBd(["dep", "add", id, ticketIds[scenarioKey(dependency)]!, "--type", "blocks", "--json"]);
      }
      if (ticket.createdAt) {
        const timestamp = sqlString(new Date(ticket.createdAt).toISOString());
        await runBd(["sql", `UPDATE issues SET created_at = ${timestamp}, updated_at = ${timestamp} WHERE id = ${sqlString(id)}`]);
      }
    }

    const list = async (args: readonly string[]): Promise<readonly SyntheticIssueRow[]> =>
      parseJson<readonly SyntheticIssueRow[]>(await runBd([...args, "--json"]), `bd ${args.join(" ")}`);
    const resolve = (key: string): string => {
      const id = ticketIds[scenarioKey(key)];
      if (!id) throw new Error(`Unknown synthetic ticket key: ${key}`);
      return id;
    };

    return {
      root,
      storeRoot,
      repository,
      boardId,
      scenario: defineSyntheticScenario(spec),
      ticketIds: Object.freeze({ ...ticketIds }),
      runBd,
      runBdAs,
      list: () => list(["list", "--all", "--limit", "0"]),
      async show(key) {
        const rows = await list(["show", resolve(key)]);
        const row = rows[0];
        if (!row) throw new Error(`Synthetic ticket disappeared: ${key}`);
        return row;
      },
      ready: () => list(["ready", "--parent", boardId, "--limit", "0"]),
      async update(key, input) {
        const args = ["update", resolve(key)];
        if (input.status !== undefined) args.push("--status", input.status);
        if (input.priority !== undefined) args.push("--priority", String(input.priority));
        if (input.assignee !== undefined) args.push("--assignee", input.assignee);
        const rows = await list(args);
        const row = rows[0];
        if (!row) throw new Error(`Synthetic update returned no row for ${key}`);
        return row;
      },
      async addDependency(key, dependsOn) {
        await runBd(["dep", "add", resolve(key), resolve(dependsOn), "--type", "blocks", "--json"]);
      },
      async removeDependency(key, dependsOn) {
        await runBd(["dep", "remove", resolve(key), resolve(dependsOn), "--json"]);
      },
      cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

export function buildSyntheticSessionTarget(input: {
  readonly workspaceId: string;
  readonly ticketId: string;
  readonly agentId: string;
  readonly role?: SyntheticSessionTarget["role"];
}): SyntheticSessionTarget {
  const role = input.role ?? "primary";
  // Match the production scheduler key so this fixture can be used by real
  // Gateway session and worktree integration without a translation layer.
  const identity = Buffer.from(`${input.workspaceId}:${input.ticketId}`).toString("base64url").slice(0, 80);
  const sessionKey = `agent:${input.agentId}:factory:${identity}${role === "primary" ? "" : `:${role}`}`.toLowerCase();
  return {
    workspaceId: input.workspaceId,
    ticketId: input.ticketId,
    agentId: input.agentId,
    role,
    sessionKey,
    actor: `openclaw-${role}:${input.agentId}:${sessionKey}`,
  };
}

async function bodyOf(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  const text = Buffer.concat(chunks).toString("utf8");
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return text;
  }
}

export async function startDeterministicAgentProvider(options: {
  readonly steps: readonly DeterministicAgentStep[];
  readonly providerId?: string;
  readonly modelId?: string;
  readonly maxRequests?: number;
}): Promise<DeterministicAgentProvider> {
  const steps = [...options.steps];
  if (steps.length === 0) throw new Error("Deterministic agent provider requires at least one step");
  const maxRequests = options.maxRequests ?? steps.length;
  if (maxRequests < steps.length) throw new Error("maxRequests cannot be smaller than the deterministic step count");
  const providerId = options.providerId ?? DEFAULT_PROVIDER_ID;
  const modelId = options.modelId ?? DEFAULT_MODEL_ID;
  const requests: DeterministicProviderRequest[] = [];
  let stepIndex = 0;
  let closed = false;

  const respond = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (request.method === "GET" && request.url === "/v1/chat/completions") {
      response.writeHead(426).end();
      return;
    }
    const body = await bodyOf(request);
    const ordinal = requests.length + 1;
    requests.push({ ordinal, path: request.url ?? "", method: request.method ?? "", body });
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "Unknown fixture endpoint" }));
      return;
    }
    const utilityOnly = typeof body === "object" && body !== null && !("input" in body) &&
      (!("tools" in body) || !Array.isArray((body as { tools?: unknown }).tools) ||
        (body as { tools?: unknown[] }).tools!.length === 0);
    if (!utilityOnly && ordinal > maxRequests) {
      response.writeHead(429, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "Deterministic request budget exhausted" }));
      return;
    }
    const step = utilityOnly
      ? {
          text: [
            "## Decisions",
            "Disposable integration fixture state remains unchanged.",
            "## Open TODOs",
            "None.",
            "## Constraints/Rules",
            "Use only the isolated fixture and its exact target.",
            "## Pending user asks",
            "None.",
            "## Exact identifiers",
            "None captured.",
          ].join("\n"),
        }
      : steps[stepIndex] ?? { text: "The deterministic action completed." };
    if (!utilityOnly) stepIndex += 1;
    if (step.failure) {
      const id = `fixture-response-${ordinal}`;
      response.writeHead(500, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: step.failure }));
      return;
    }
    const id = `fixture-response-${ordinal}`;
    const requestText = JSON.stringify(body);
    const ticketIds = [...requestText.matchAll(/\bfx-[a-z0-9-]+\.\d+\b/gi)].map((match) => match[0]);
    const ticketId = ticketIds[0];
    const commandTemplate = step.action?.command;
    if (commandTemplate?.includes("{{ticketId}}") && !ticketId) {
      throw new Error("Deterministic action request did not name a synthetic ticket");
    }
    const command = commandTemplate?.replaceAll("{{ticketId}}", ticketId ?? "");
    const actionArguments = typeof step.action?.arguments === "function"
      ? step.action.arguments({ ordinal, body, ...(ticketId ? { ticketId } : {}) })
      : step.action?.arguments ?? {
      command,
      yieldMs: 10_000,
      maxOutputTokens: 1_000,
    };
    const chunk = step.action
      ? {
          id,
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model: modelId,
          choices: [{
            index: 0,
            delta: {
              role: "assistant",
              tool_calls: [{
                index: 0,
                id: step.action.callId ?? `fixture-action-${ordinal}`,
                type: "function",
                function: {
                  name: step.action.name,
                  arguments: JSON.stringify(actionArguments),
                },
              }],
            },
            finish_reason: null,
          }],
        }
      : {
          id,
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model: modelId,
          choices: [{
            index: 0,
            delta: { role: "assistant", content: step.text ?? "Deterministic fixture response." },
            finish_reason: null,
          }],
        };
    const finishReason = step.action ? "tool_calls" : "stop";
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(
      `data: ${JSON.stringify(chunk)}\n\n` +
      `data: ${JSON.stringify({
        id,
        object: "chat.completion.chunk",
        created: chunk.created,
        model: modelId,
        choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
      })}\n\n` +
      "data: [DONE]\n\n",
    );
  };

  const server = http.createServer((request, response) => {
    void respond(request, response).catch((error) => {
      response.writeHead(500, { "Content-Type": "application/json" }).end(JSON.stringify({ error: String(error) }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Deterministic provider did not bind to a loopback TCP port");
  }
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  const model = `${providerId}/${modelId}`;
  return {
    baseUrl,
    providerId,
    modelId,
    model,
    port: address.port,
    config: {
      models: {
        providers: {
          [providerId]: {
            baseUrl,
            api: "openai-completions",
            auth: "none",
            // The production scheduler prompt and injected runtime context are
            // larger than 16 KiB. A small synthetic window triggered real
            // post-turn compaction and fed its summary requests through the
            // bounded action script, so convergence depended on request order.
            models: [{ id: modelId, name: "Deterministic Factory fixture", contextWindow: 131_072, maxTokens: 2_048 }],
          },
        },
      },
      agents: { defaults: { model: { primary: model } } },
    },
    requests,
    get remaining() {
      return Math.max(0, maxRequests - requests.length);
    },
    async close() {
      if (closed) return;
      closed = true;
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      await assertListenerReleased(address.port);
    },
  };
}

async function assertListenerReleased(port: number): Promise<void> {
  const listening = await new Promise<boolean>((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const finish = (value: boolean): void => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(250, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
  if (listening) throw new Error(`Provider port ${port} is still accepting connections after cleanup`);
}

async function processExists(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

async function stopOwnedDoltProcess(pid: number, fixtureRoot: string): Promise<void> {
  const [commandLine, cwd] = await Promise.all([
    fs.readFile(`/proc/${pid}/cmdline`, "utf8").then((value) => value.replaceAll("\0", " ")),
    fs.readlink(`/proc/${pid}/cwd`),
  ]);
  const canonicalRoot = await fs.realpath(fixtureRoot);
  const canonicalCwd = await fs.realpath(cwd);
  const insideRoot = path.relative(canonicalRoot, canonicalCwd) === "" ||
    (!path.relative(canonicalRoot, canonicalCwd).startsWith("..") &&
      !path.isAbsolute(path.relative(canonicalRoot, canonicalCwd)));
  if (!insideRoot || !commandLine.includes(`${fixtureRoot}${path.sep}`) || !commandLine.includes("dolt sql-server")) {
    throw new Error(`Refusing to stop PID ${pid}; it is not owned by fixture root ${fixtureRoot}`);
  }
  process.kill(pid, "SIGTERM");
  if (await waitForProcessExit(pid, 5_000)) return;
  process.kill(pid, "SIGKILL");
  if (!(await waitForProcessExit(pid, 5_000))) {
    throw new Error(`Owned Dolt process ${pid} retained after SIGKILL`);
  }
}

async function waitForProcessExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await processExists(pid))) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

export async function createSyntheticBeadsFixture(options: {
  readonly scenario: SyntheticScenarioSpec;
  readonly root?: string;
  readonly prefix?: string;
  readonly sharedHomeRoot?: string;
  readonly manageSharedServer?: boolean;
  readonly externalServer?: { readonly port: number; readonly database: string };
}): Promise<SyntheticBeadsFixture> {
  return createBeadsFixture(options.root, defineSyntheticScenario(options.scenario), options);
}
