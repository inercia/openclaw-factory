#!/usr/bin/env node
// Fake bd binary exposing only the delegated dolt lifecycle commands.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const [command, sub, ...rest] = process.argv.slice(2);
const beads = process.env.FAKE_BEADS_DIR;

if (command !== "dolt") {
  process.stderr.write("fake bd: unsupported command " + command + "\n");
  process.exit(2);
}

const state = (name) => join(beads, name);

if (sub === "status") {
  const port = process.env.FAKE_BD_PORT ? Number(process.env.FAKE_BD_PORT) : undefined;
  if (process.env.FAKE_BD_EMBEDDED === "1") {
    process.stdout.write(JSON.stringify({ mode: "embedded", server_running: false }) + "\n");
    process.exit(0);
  }
  process.stdout.write(
    JSON.stringify({
      mode: "server",
      server_running: false,
      ...(port ? { port } : {}),
    }) + "\n",
  );
  process.exit(0);
}

if (sub === "start") {
  if (process.env.FAKE_BD_EMBEDDED === "1") {
    process.stderr.write("bd dolt start is not supported in embedded mode (no Dolt server)\n");
    process.exit(1);
  }
  const port = Number(process.env.FAKE_BD_PORT);
  const child = spawn(process.execPath, [join(here, "fake-dolt-listener.mjs"), String(port)], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  writeFileSync(state("dolt-server.pid"), String(child.pid));
  writeFileSync(state("dolt-server.port"), String(port));
  process.stdout.write(JSON.stringify({ pid: child.pid, port }) + "\n");
  process.exit(0);
}

if (sub === "stop") {
  const pidFile = state("dolt-server.pid");
  if (existsSync(pidFile)) {
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Already gone.
    }
  }
  rmSync(state("dolt-server.pid"), { force: true });
  rmSync(state("dolt-server.port"), { force: true });
  process.stdout.write(JSON.stringify({ stopped: true }) + "\n");
  process.exit(0);
}

process.stderr.write("fake bd: unsupported dolt subcommand " + sub + "\n");
process.exit(2);
