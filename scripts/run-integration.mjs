import { spawnSync } from "node:child_process";

const scenarios = {
  full: { files: [], pattern: undefined },
  smoke: {
    files: [],
    pattern: /(?:loads the tested backend and serves every tested Control UI asset|offers and creates the default store on a clean Gateway host|advances bounded passes from state and accepts any valid equal-priority winner|converges the real UI, Gateway, bd, scheduler and sessions)$/u.source,
  },
  bootstrap: { files: ["test/integration/openclaw-bootstrap.integration.test.ts"], pattern: undefined },
  scheduler: { files: ["test/integration/scheduler-scenarios.integration.test.ts"], pattern: undefined },
  chromium: { files: ["test/integration/chromium-workboard.integration.test.ts"], pattern: undefined },
  github: { files: ["test/integration/github-native-automations.integration.test.ts"], pattern: undefined },
};

const options = parseArguments(process.argv.slice(2));
if (options.help) {
  process.stdout.write(`Usage: npm run test:integration -- [--scenario <name>] [--debug] [--headed]\n\n` +
    `Scenarios: ${Object.keys(scenarios).join(", ")}\n` +
    `--debug retains sanitized diagnostics for successful runs\n` +
    `--headed also opens Playwright Chromium for local visual debugging\n`);
  process.exit(0);
}

const environment = {
  ...process.env,
  FACTORY_INTEGRATION_SCENARIO: options.scenario,
  ...(options.debug ? { FACTORY_INTEGRATION_DEBUG: "1" } : {}),
  ...(options.headed ? { FACTORY_INTEGRATION_DEBUG: "1", FACTORY_INTEGRATION_HEADED: "1" } : {}),
};
const scenario = scenarios[options.scenario];

run("npm", ["run", "plugin:build"], environment);
run("npx", [
  "vitest",
  "run",
  "--config",
  "./vitest.integration.config.ts",
  ...scenario.files,
  ...(scenario.pattern ? ["--testNamePattern", scenario.pattern] : []),
], environment);

function parseArguments(args) {
  let scenario = "full";
  let debug = false;
  let headed = false;
  let help = false;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--help") {
      help = true;
    } else if (argument === "--debug") {
      debug = true;
    } else if (argument === "--headed") {
      headed = true;
    } else if (argument === "--scenario") {
      scenario = args[index += 1] ?? "";
    } else if (argument.startsWith("--scenario=")) {
      scenario = argument.slice("--scenario=".length);
    } else {
      fail(`Unknown integration option: ${argument}`);
    }
  }
  if (!(scenario in scenarios)) {
    fail(`Unknown integration scenario ${JSON.stringify(scenario)}; expected one of ${Object.keys(scenarios).join(", ")}`);
  }
  return { scenario, debug, headed, help };
}

function run(command, args, env) {
  const result = spawnSync(command, args, { cwd: process.cwd(), env, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function fail(message) {
  process.stderr.write(`${message}\nRun with --help for usage.\n`);
  process.exit(2);
}
