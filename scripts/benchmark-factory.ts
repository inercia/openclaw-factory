/**
 * Repeatable Factory read benchmark.
 *
 * Copies an existing store (never the live one), imports a representative
 * synthetic board set, then measures CLI startup, snapshot read, decode and
 * projection time, overflow behaviour and concurrent writer contention.
 *
 *   npx tsx scripts/benchmark-factory.ts [--rows 5000] [--store <path>] [--json <out>]
 *
 * Writes only inside a temporary directory and the requested JSON report.
 */

import { execFileSync, spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import { decodeListPayload } from "../src/factory/store/decode.ts";
import { projectBoards } from "../src/factory/store/project.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(): { rows: number; store: string; json?: string } {
  const argv = process.argv.slice(2);
  const read = (name: string, fallback: string): string => {
    const index = argv.indexOf(name);
    return index >= 0 ? argv[index + 1]! : fallback;
  };
  return {
    rows: Number(read("--rows", "5000")),
    store: read("--store", join(ROOT, ".beads")),
    json: argv.includes("--json") ? read("--json", "") : undefined,
  };
}

const options = parseArgs();
const bd = process.env.FACTORY_BIN ?? "bd";
const work = mkdtempSync(join(tmpdir(), "factory-benchmark-"));
const store = join(work, "store");
mkdirSync(store, { recursive: true });

function run(args: string[], timeout = 120_000): { code: number; stdout: string; stderr: string; ms: number } {
  const started = performance.now();
  try {
    const stdout = execFileSync(bd, ["-C", store, ...args], {
      encoding: "utf8",
      timeout,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { code: 0, stdout, stderr: "", ms: performance.now() - started };
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string };
    return {
      code: failure.status ?? -1,
      stdout: String(failure.stdout ?? ""),
      stderr: String(failure.stderr ?? ""),
      ms: performance.now() - started,
    };
  }
}

function percentile(values: number[], fraction: number): number {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))]!;
}

function generateJsonl(rows: number): string {
  const lines: string[] = [];
  const board = (id: string, key: string) => ({
    id,
    title: `Benchmark board ${key}`,
    description: "Synthetic benchmark board",
    status: "open",
    priority: 0,
    issue_type: "epic",
    labels: ["openclaw:board", `openclaw:board:${key}`],
    metadata: { openclawFactory: { kind: "board", schemaVersion: 1, board: { key, icon: "kanban" } } },
  });
  lines.push(JSON.stringify(board("ob-bench-a", "bench-a")));
  lines.push(JSON.stringify(board("ob-bench-b", "bench-b")));

  let created = 2;
  let previous = "";
  for (let index = 0; created < rows; index += 1) {
    const id = `ob-bench-t${index}`;
    const child = previous && index % 10 === 9;
    const parent = child ? previous : index % 2 === 0 ? "ob-bench-a" : "ob-bench-b";
    const row: Record<string, unknown> = {
      id,
      title: `Benchmark task ${index}`,
      description: `Synthetic issue ${index} `.repeat(8).trim(),
      status: index % 17 === 0 ? "closed" : "open",
      priority: index % 5,
      issue_type: "task",
      labels: ["bench"],
      parent,
      dependencies: [
        { issue_id: id, depends_on_id: parent, type: "parent-child" },
      ],
    };
    if (index % 50 === 0 && previous) {
      (row.dependencies as unknown[]).push({
        issue_id: id,
        depends_on_id: previous,
        type: "blocks",
      });
    }
    lines.push(JSON.stringify(row));
    created += 1;
    if (!child) previous = id;
  }
  return `${lines.join("\n")}\n`;
}

async function main() {
  const startedAt = new Date().toISOString();
  cpSync(options.store, join(store, ".beads"), { recursive: true });

  const jsonl = join(work, "issues.jsonl");
  writeFileSync(jsonl, generateJsonl(options.rows));
  const importStarted = performance.now();
  const imported = run(["import", jsonl], 600_000);
  const importMs = performance.now() - importStarted;
  if (imported.code !== 0) {
    throw new Error(`import failed (${imported.code}): ${imported.stderr.slice(0, 300)}`);
  }

  const version = run(["--version"]);
  const startup: number[] = [];
  for (let index = 0; index < 5; index += 1) startup.push(run(["--version"]).ms);

  // The copied store already contains real rows; keep the read cap above the
  // synthetic set so the latency measurement is not an overflow test.
  const readArgs = [
    "list",
    "--all",
    "--limit",
    "0",
    "--max-rows",
    String(options.rows * 2 + 1000),
    "--json",
  ];
  const reads: number[] = [];
  let payload = "";
  let bytes = 0;
  for (let index = 0; index < 5; index += 1) {
    const result = run(readArgs, 60_000);
    if (result.code !== 0) throw new Error(`list failed (${result.code}): ${result.stderr.slice(0, 300)}`);
    reads.push(result.ms);
    payload = result.stdout;
    bytes = Buffer.byteLength(result.stdout);
  }

  const decodeStart = performance.now();
  const decoded = decodeListPayload(JSON.parse(payload));
  const decodeMs = performance.now() - decodeStart;
  const projectStart = performance.now();
  const projection = projectBoards(decoded.issues);
  const projectMs = performance.now() - projectStart;
  const heapMb = process.memoryUsage().heapUsed / (1024 * 1024);

  const overflow = run(
    ["list", "--all", "--limit", "0", "--max-rows", String(Math.max(2, options.rows - 10)), "--json"],
    60_000,
  );

  const writerCount = 8;
  const writerTargets = Array.from({ length: writerCount }, (_, index) => `ob-bench-t${index + 1}`);
  const writers: Promise<{ code: number; ms: number; stderr: string }>[] = [];
  const writeStart = performance.now();
  for (const id of writerTargets) {
    writers.push(
      new Promise((resolve) => {
        const started = performance.now();
        const child = spawn(bd, ["-C", store, "update", id, "--priority", "2"], {
          stdio: ["ignore", "ignore", "pipe"],
        });
        let stderr = "";
        child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
        child.on("close", (code) =>
          resolve({ code: code ?? -1, ms: performance.now() - started, stderr: stderr.slice(0, 120) }),
        );
      }),
    );
  }
  const writerResults = await Promise.all(writers);
  const writeMs = performance.now() - writeStart;

  const pollTimings: number[] = [];
  for (let index = 0; index < 5; index += 1) pollTimings.push(run(readArgs, 60_000).ms);

  const report = {
    startedAt,
    node: process.version,
    cpus: cpus().length,
    rowsRequested: options.rows,
    rowsImported: decoded.issues.length + decoded.diagnostics.length,
    boards: projection.boards.length,
    unfiled: projection.unfiled.length,
    quarantined: projection.quarantined.length,
    diagnostics: decoded.diagnostics.length + projection.diagnostics.length,
    importMs: Math.round(importMs),
    bdVersion: version.stdout.trim(),
    startupMs: {
      p50: Math.round(percentile(startup, 0.5)),
      max: Math.round(Math.max(...startup)),
    },
    listMs: {
      p50: Math.round(percentile(reads, 0.5)),
      p95: Math.round(percentile(reads, 0.95)),
      max: Math.round(Math.max(...reads)),
    },
    payloadBytes: bytes,
    payloadMiB: Number((bytes / (1024 * 1024)).toFixed(2)),
    decodeMs: Math.round(decodeMs),
    projectMs: Math.round(projectMs),
    heapMb: Number(heapMb.toFixed(1)),
    overflow: {
      exitCode: overflow.code,
      stdoutBytes: Buffer.byteLength(overflow.stdout),
      stderrSample: overflow.stderr.trim().split("\n").slice(-1)[0]?.slice(0, 120) ?? "",
    },
    concurrentWriters: {
      count: writerCount,
      wallMs: Math.round(writeMs),
      failures: writerResults.filter((entry) => entry.code !== 0).length,
      maxMs: Math.round(Math.max(...writerResults.map((entry) => entry.ms))),
      errorSamples: writerResults.filter((entry) => entry.code !== 0).map((entry) => entry.stderr).slice(0, 3),
    },
    pollMs: {
      p50: Math.round(percentile(pollTimings, 0.5)),
      max: Math.round(Math.max(...pollTimings)),
    },
  };

  const output = options.json ?? join("artifacts", "benchmark-latest.json");
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));
  rmSync(work, { recursive: true, force: true });
}

main().catch((error) => {
  console.error(error);
  rmSync(work, { recursive: true, force: true });
  process.exit(1);
});
