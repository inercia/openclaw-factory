#!/usr/bin/env node
// Fake dolt binary for the managed-server lifecycle tests.
import { createServer } from "node:net";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const [command, ...args] = process.argv.slice(2);

if (command === "version") {
  process.stdout.write("dolt version " + (process.env.FAKE_DOLT_VERSION ?? "2.6.0") + "\n");
  process.exit(0);
}

if (command === "sql-server") {
  const portIndex = args.indexOf("--port");
  const port = Number(args[portIndex + 1]);
  const counter = process.env.FAKE_DOLT_COUNTER;
  let runs = 1;
  if (counter) {
    const previous = existsSync(counter) ? readFileSync(counter, "utf8").trim() : "";
    runs = (previous ? Number(previous) : 0) + 1;
    writeFileSync(counter, String(runs));
  }
  const failFirst = Number(process.env.FAKE_DOLT_FAIL_FIRST ?? "0");
  if (runs <= failFirst) {
    process.stderr.write("fake dolt: crash " + runs + "\n");
    process.exit(1);
  }
  const exitAfterMs = Number(process.env.FAKE_DOLT_EXIT_AFTER_MS ?? "0");
  const server = createServer((socket) => socket.end());
  server.listen(port, "127.0.0.1", () => {
    process.stdout.write("fake dolt listening on " + port + "\n");
    if (exitAfterMs > 0) {
      setTimeout(() => process.exit(9), exitAfterMs);
    }
  });
  const stop = () => {
    server.close();
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  await new Promise(() => undefined);
}

process.stderr.write("fake dolt: unsupported command " + command + "\n");
process.exit(2);
