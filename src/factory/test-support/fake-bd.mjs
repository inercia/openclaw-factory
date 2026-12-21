#!/usr/bin/env node
// Deterministic stand-in for `bd` in runner tests.
//
// The scenario is the basename of the directory the runner uses as cwd (the
// configured workspace root), so no environment override is needed and the
// child environment policy can be asserted without a back channel.

import { appendFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";

const scenario = basename(process.cwd());
const argv = process.argv.slice(2);

const args = {
  directory: argv[argv.indexOf("-C") + 1],
  command: argv.includes("--version")
    ? "version"
    : argv.find((value) =>
        ["version", "where", "context", "config", "statuses", "list", "show", "ready", "blocked", "comments", "children", "close", "update"].includes(
          value,
        ),
      ),
  readonly: argv.includes("--readonly"),
  sandbox: argv.includes("--sandbox"),
  maxRows: argv.includes("--max-rows") ? Number(argv[argv.indexOf("--max-rows") + 1]) : undefined,
};

const issue = (id) => ({
  id,
  title: `Fixture ${id}`,
  status: "open",
  priority: 0,
  issue_type: "task",
  owner: "fixture-user",
  created_at: "2026-01-01T00:00:00Z",
  created_by: "fixture-user",
  updated_at: "2026-01-01T00:00:00Z",
  labels: [],
  dependencies: [],
  dependency_count: 0,
  dependent_count: 0,
  comment_count: 0,
  description: "Fixture text",
  acceptance_criteria: "Fixture text",
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function finish(text, code = 0, stream = "stdout") {
  process[stream].write(text);
  process.exitCode = code;
}

switch (scenario) {
  case "ok":
  case "record": {
    if (scenario === "record") {
      writeFileSync("argv.json", JSON.stringify(args));
    }
    if (args.command === "version") finish("bd version 1.3.4 (7ef2fd05e)\n");
    else if (args.command === "where") finish(JSON.stringify({ path: "/srv/example/.beads", prefix: "fx", schema_version: 1 }));
    else if (args.command === "context") finish(JSON.stringify({ bd_version: "1.3.4", dolt_mode: "embedded" }));
    else if (args.command === "config") {
      finish(JSON.stringify({
        "custom.delivery.schema_version": "1",
        "custom.delivery.integration_mode": "direct_merge",
        "custom.delivery.target_branch": "main",
        "custom.delivery.review.required": "false",
        "custom.delivery.review.reviewer": "either",
        "custom.delivery.review.independent": "false",
        "custom.delivery.cleanup.after_integration": "manual",
        "custom.openclaw.store.name": "Main",
      }));
    }
    else if (args.command === "statuses") {
      finish(JSON.stringify({
        built_in_statuses: [{ name: "open" }, { name: "closed" }],
        schema_version: 1,
      }));
    }
    else finish(JSON.stringify([issue("fx-1")]));
    break;
  }
  case "wrongversion": {
    finish("bd version 1.3.3 (abcdef0)\n");
    break;
  }
  case "homebrewversion": {
    finish("bd version 1.4.0 (Homebrew)\n");
    break;
  }
  case "futureversion": {
    finish("bd version 2.1.0 (abcdef0)\n");
    break;
  }
  case "malformedversion": {
    finish("bd version 1.4.0\n");
    break;
  }
  case "slow": {
    await sleep(5000);
    finish("[]");
    break;
  }
  case "priority": {
    // One slow command at a time, logging which verb ran so a test can prove a
    // user write overtakes reads that were queued before it.
    const rootIndex = argv.indexOf("-C");
    const verb = argv.slice(rootIndex + 2).find((value) => !value.startsWith("-"));
    appendFileSync("timeline.log", `start ${verb}\n`);
    await sleep(200);
    appendFileSync("timeline.log", `end ${verb}\n`);
    if (verb === "update") finish(JSON.stringify(issue("fx-1")));
    else finish(JSON.stringify([]));
    break;
  }
  case "series": {
    appendFileSync("timeline.log", `start ${process.pid}\n`);
    await sleep(150);
    appendFileSync("timeline.log", `end ${process.pid}\n`);
    finish(JSON.stringify([issue("fx-1")]));
    break;
  }
  case "big": {
    finish("x".repeat(200_000));
    break;
  }
  case "badjson": {
    finish("not json");
    break;
  }
  case "exit1": {
    finish(JSON.stringify({ error: "no issues found matching the provided IDs", schema_version: 1 }), 1);
    break;
  }
  case "exit2": {
    finish("Error: too many rows: 99 found, --max-rows=3 exceeded.\n", 2, "stderr");
    break;
  }
  case "exit13": {
    finish("Error: database is locked\n", 13, "stderr");
    break;
  }
  case "rows": {
    finish(JSON.stringify(["fx-1", "fx-2", "fx-3", "fx-4", "fx-5"].map(issue)));
    break;
  }
  case "env": {
    const keys = Object.keys(process.env).sort();
    finish(JSON.stringify({
      keys,
      actor: process.env.BEADS_ACTOR,
      hasFactoryDir: "BEADS_DIR" in process.env,
      hasToken: "OPENAI_API_KEY" in process.env,
      hasMaxRows: "FACTORY_MAX_ROWS" in process.env,
    }));
    break;
  }
  default: {
    finish(`unknown scenario ${scenario}\n`, 64, "stderr");
  }
}
