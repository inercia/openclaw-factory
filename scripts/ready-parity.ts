#!/usr/bin/env tsx
/**
 * Readiness parity harness (ob-3i5.203.12).
 *
 * Compares `computeReadyWork` against the authoritative oracle, `bd ready`,
 * over the same row set. Two modes:
 *
 *   npm run ready:parity -- --store /path/to/workspace-root
 *     Runs `bd list --all` and `bd ready` read-only against that store. Use a
 *     copy, never the live store, when the store is in use.
 *
 *   npm run ready:parity -- --list list.json --ready ready.json
 *     Compares captured payloads; deterministic in CI and for fixtures.
 *
 * Exit code 0 means set equality. Extra or missing ids print with their
 * per-row explanation and the run fails.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

import { decodeListPayload } from "../src/factory/store/decode.ts";
import { computeReadyWork } from "../src/factory/store/ready.ts";

interface Arguments {
  readonly store?: string;
  readonly list?: string;
  readonly ready?: string;
  readonly executable: string;
}

function parseArguments(argv: readonly string[]): Arguments {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (!token.startsWith("--")) continue;
    const [flag, inline] = token.slice(2).split("=", 2);
    const value = inline ?? argv[index + 1];
    if (value === undefined) throw new Error(`missing value for --${flag}`);
    if (inline === undefined) index += 1;
    values.set(flag!, value);
  }
  const executable = values.get("bd") ?? "bd";
  const store = values.get("store");
  const list = values.get("list");
  const ready = values.get("ready");
  if (!store && !(list && ready)) {
    throw new Error("pass --store <root>, or --list <file> --ready <file>");
  }
  return {
    ...(store ? { store } : {}),
    ...(list ? { list } : {}),
    ...(ready ? { ready } : {}),
    executable,
  };
}

function bdJson(executable: string, root: string, command: readonly string[]): unknown {
  const stdout = execFileSync(
    executable,
    ["-C", root, "--readonly", "--sandbox", ...command, "--json"],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  return JSON.parse(stdout);
}

function loadPayloads(args: Arguments): { list: unknown; ready: unknown } {
  if (args.store) {
    return {
      list: bdJson(args.executable, args.store, ["list", "--all", "--limit", "0"]),
      ready: bdJson(args.executable, args.store, ["ready", "--limit", "0"]),
    };
  }
  return {
    list: JSON.parse(readFileSync(args.list!, "utf8")),
    ready: JSON.parse(readFileSync(args.ready!, "utf8")),
  };
}

function oracleIds(payload: unknown): string[] {
  if (!Array.isArray(payload)) throw new Error("bd ready payload is not an array");
  return payload
    .map((row) =>
      typeof row === "object" && row !== null && typeof (row as { id?: unknown }).id === "string"
        ? (row as { id: string }).id
        : undefined,
    )
    .filter((id): id is string => id !== undefined);
}

function describeRow(
  id: string,
  ready: ReadonlySet<string>,
  explanations: ReadonlyMap<string, { code?: string; detail: string }>,
): string {
  const explanation = explanations.get(id);
  const verdict = ready.has(id) ? "ready" : "not ready";
  return `${id} [${verdict}] ${explanation?.code ?? ""} ${explanation?.detail ?? ""}`.trim();
}

function main(): number {
  const args = parseArguments(process.argv.slice(2));
  const payloads = loadPayloads(args);
  const decoded = decodeListPayload(payloads.list);
  const computation = computeReadyWork(decoded.issues);

  const expected = new Set(oracleIds(payloads.ready));
  const actual = new Set(computation.readyIds);

  const missing = [...expected].filter((id) => !actual.has(id)).sort();
  const extra = [...actual].filter((id) => !expected.has(id)).sort();

  console.log(
    `rows=${decoded.issues.length} oracle=${expected.size} computed=${actual.size} diagnostics=${decoded.diagnostics.length}`,
  );
  if (computation.diagnostics.length > 0) {
    for (const diagnostic of computation.diagnostics) {
      console.log(`  readiness ${diagnostic.code} ${diagnostic.issueId ?? ""}: ${diagnostic.detail}`);
    }
  }
  for (const entry of decoded.diagnostics) {
    console.log(`  decode ${entry.code} ${entry.issueId ?? ""}: ${entry.detail}`);
  }
  if (missing.length === 0 && extra.length === 0) {
    console.log("PARITY OK: the computed ready set equals bd ready");
    return 0;
  }
  for (const id of missing) {
    console.log(`MISSING (bd ready has it, computed does not): ${id}`);
    console.log(`  ${describeRow(id, expected, computation.explanations)}`);
  }
  for (const id of extra) {
    console.log(`EXTRA (computed has it, bd ready does not): ${id}`);
    console.log(`  ${describeRow(id, expected, computation.explanations)}`);
  }
  console.log("PARITY FAILED");
  return 1;
}

process.exitCode = main();
