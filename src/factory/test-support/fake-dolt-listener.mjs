#!/usr/bin/env node
// Minimal TCP listener used as a stand-in Dolt server process.
import { createServer } from "node:net";

const port = Number(process.argv[2]);
const server = createServer((socket) => socket.end());
server.listen(port, "127.0.0.1");
const stop = () => {
  server.close();
  process.exit(0);
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
setInterval(() => undefined, 60_000);
