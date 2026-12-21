import { describe, expect, it } from "vitest";

import { DELIVERY_POLICY_KEYS, DELIVERY_POLICY_KEY_LIST } from "../delivery/delivery-keys.ts";
import {
  DASHBOARD_PROMPT_CONFIG_KEYS,
  PROMPT_SETTING_KEYS,
} from "../../shared/dashboard-prompt-keys.ts";
import {
  FORBIDDEN_FLAGS,
  WRITABLE_STATUSES,
  WriteCommandError,
  assertIssueId,
  assertNoCheckoutReclassification,
  assertNoForbiddenFlags,
  assertWritableStatus,
  buildWriteArguments,
  decodeWriteOutcome,
} from "./write-commands.ts";

it("guards active no-checkout metadata upgrades while allowing open unlinked edits", () => {
  const patches = [
    { repository: "/repo" },
    { worktreeMode: "managed" as const },
    { worktree: "/worktrees/ob-none" },
    { worktreeBranch: "ticket/ob-none" },
    { integrationChoice: "merge" as const },
    { integrationChoice: "" as const },
  ];
  for (const patch of patches) {
    expect(() => assertNoCheckoutReclassification(patch, {
      noCheckout: true,
      status: "open",
      hasPrimaryLink: true,
    })).toThrow(/close this non-code ticket and file a code ticket/i);
    expect(() => assertNoCheckoutReclassification(patch, {
      noCheckout: true,
      status: "in_progress",
      hasPrimaryLink: false,
    })).toThrow(/close this non-code ticket and file a code ticket/i);
    expect(() => assertNoCheckoutReclassification(patch, {
      noCheckout: true,
      status: "open",
      hasPrimaryLink: false,
    })).not.toThrow();
  }
  expect(() => buildWriteArguments({
    kind: "update",
    id: "ob-none",
    expectedStatus: "in_progress",
    patch: { repository: "/repo" },
    noCheckoutGuard: { noCheckout: true, status: "in_progress", hasPrimaryLink: false },
  })).toThrowError(WriteCommandError);
});

describe("allowlisted write commands", () => {
  it("composes first-open delivery setup as fixed-key set-many phases", () => {
    const values = Object.fromEntries(DELIVERY_POLICY_KEY_LIST.map((key) => [key, "fixture"]));
    values[DELIVERY_POLICY_KEYS.initialized] = "false";
    values["status.custom"] = "in_review:wip,ready_to_integrate:wip";
    const args = buildWriteArguments({ kind: "delivery_setup", values });
    expect(args).toEqual(expect.arrayContaining([
      "config",
      "set-many",
      "custom.delivery.initialized=false",
      "status.custom=in_review:wip,ready_to_integrate:wip",
      "--json",
    ]));
    expect(args.slice(2, -1)).toHaveLength(DELIVERY_POLICY_KEY_LIST.length + 1);
    expect(() => buildWriteArguments({
      kind: "delivery_setup",
      values: { "unknown.key": "x" },
    })).toThrow(WriteCommandError);
  });

  it("writes every per-dashboard setting key as a dashboard config entry", () => {
    const keys = [
      ...DASHBOARD_PROMPT_CONFIG_KEYS,
      "custom.openclaw.dashboard.scheduler.cleanupOrphanSessions",
      "custom.openclaw.dashboard.scheduler.autoCloseCompletedEpics",
      "custom.openclaw.dashboard.scheduler.unblockWhenDependenciesClosed",
    ];
    expect(DASHBOARD_PROMPT_CONFIG_KEYS.map((key) => key.split(".").at(-1))).toEqual(PROMPT_SETTING_KEYS);
    for (const key of keys) {
      expect(
        buildWriteArguments({ kind: "config", action: "set", key, value: "true" }),
      ).toEqual(["config", "set", key, "true", "--json"]);
    }
    expect(() =>
      buildWriteArguments({ kind: "config", action: "set", key: "custom.openclaw.dashboard.unknown", value: "true" }),
    ).toThrow(WriteCommandError);
  });

  it("composes a guarded status move", () => {
    expect(
      buildWriteArguments({
        kind: "status",
        id: "ob-1",
        status: "in_progress",
        expectedStatus: "open",
      }),
    ).toEqual(["update", "ob-1", "--status", "in_progress", "--if-status", "open", "--json"]);
  });

  it("can guard a scheduler status move with the observed assignee", () => {
    expect(buildWriteArguments({
      kind: "status",
      id: "ob-1",
      status: "ready_to_integrate",
      expectedStatus: "in_review",
      expectedAssignee: "programador",
    })).toEqual([
      "update", "ob-1", "--status", "ready_to_integrate",
      "--if-status", "in_review", "--if-assignee", "programador", "--json",
    ]);
  });

  it("composes a guarded dated-defer wake without claiming the ticket", () => {
    expect(buildWriteArguments({ kind: "wake", id: "ob-1" })).toEqual([
      "update",
      "ob-1",
      "--status",
      "open",
      "--defer",
      "",
      "--if-status",
      "deferred",
      "--json",
    ]);
  });

  it("uses the dedicated close command while preserving the completion reason", () => {
    const args = buildWriteArguments({
      kind: "status",
      id: "ob-1",
      status: "closed",
      expectedStatus: "in_progress",
      reason: "  done in review  ",
    });
    expect(args).toEqual(["close", "ob-1", "--reason", "done in review", "--json"]);
    expect(args).not.toContain("--force");
    expect(buildWriteArguments({
      kind: "status",
      id: "ob-1",
      status: "closed",
      expectedStatus: "blocked",
    })).toEqual(["close", "ob-1", "--json"]);
  });

  it("records and clears scheduler ownership through metadata", () => {
    const claim = buildWriteArguments({ kind: "scheduler", id: "ob-1", token: "run:1" });
    expect(claim).toEqual(["update", "ob-1", "--set-metadata", "factory.scheduler=run:1", "--json"]);
    const release = buildWriteArguments({ kind: "scheduler", id: "ob-1", token: "" });
    expect(release).toEqual(["update", "ob-1", "--set-metadata", "factory.scheduler=", "--json"]);
    // A token is not free text: it travels in argv.
    expect(() => buildWriteArguments({ kind: "scheduler", id: "ob-1", token: "a b" })).toThrow(
      WriteCommandError,
    );
    expect(() => buildWriteArguments({ kind: "scheduler", id: "--db=/tmp/x", token: "run:1" })).toThrow(
      WriteCommandError,
    );
  });

  it("composes delivery policy config writes inside the fixed namespace", () => {
    expect(
      buildWriteArguments({
        kind: "config",
        action: "set",
        key: DELIVERY_POLICY_KEYS.reviewRequired,
        value: "true",
      }),
    ).toEqual(["config", "set", DELIVERY_POLICY_KEYS.reviewRequired, "true", "--json"]);
    expect(
      buildWriteArguments({
        kind: "config",
        action: "unset",
        key: DELIVERY_POLICY_KEYS.revision,
      }),
    ).toEqual(["config", "unset", DELIVERY_POLICY_KEYS.revision, "--json"]);

    for (const request of [
      { kind: "config", action: "set", key: "custom.other.key", value: "x" },
      { kind: "config", action: "set", key: DELIVERY_POLICY_KEYS.targetBranch, value: "" },
      { kind: "config", action: "set", key: DELIVERY_POLICY_KEYS.targetBranch, value: "two words" },
      { kind: "config", action: "set", key: DELIVERY_POLICY_KEYS.targetBranch, value: "main\n--force" },
      { kind: "config", action: "set", key: DELIVERY_POLICY_KEYS.revision, value: "x".repeat(257) },
    ] as const) {
      expect(() => buildWriteArguments(request as never)).toThrowError(WriteCommandError);
    }
  });

  it("never emits a forbidden flag", () => {
    for (const request of [
      { kind: "status", id: "ob-1", status: "closed", expectedStatus: "open" } as const,
      { kind: "delete", id: "ob-1", confirmation: "ob-1" } as const,
    ]) {
      const args = buildWriteArguments(request);
      for (const flag of FORBIDDEN_FLAGS) expect(args).not.toContain(flag);
      expect(args).not.toContain("--readonly");
    }
    expect(() => assertNoForbiddenFlags(["update", "ob-1", "--cascade"])).toThrowError(
      WriteCommandError,
    );
  });

  it("composes a create with the draft column as the initial status", () => {
    const composed = buildWriteArguments({
      kind: "create",
      title: "  A new ticket  ",
      status: "in_progress",
      priority: 0,
      type: "bug",
      labels: ["area:ui", "urgent"],
      assignee: "programador",
      description: "body text",
      repository: "/srv/project",
      worktreeMode: "none",
      parentId: "ob-1",
      externalRef: "ui:3f2b8c1e-0000-4000-8000-000000000000",
    });
    expect(Array.isArray(composed)).toBe(false);
    if (Array.isArray(composed)) return;
    const args = composed.args;
    expect(args[0]).toBe("create");
    expect(args[args.indexOf("--title") + 1]).toBe("A new ticket");
    expect(args[args.indexOf("--status") + 1]).toBe("in_progress");
    expect(args[args.indexOf("--priority") + 1]).toBe("0");
    expect(args[args.indexOf("--type") + 1]).toBe("bug");
    expect(args[args.indexOf("--labels") + 1]).toBe("area:ui,urgent");
    expect(args[args.indexOf("--assignee") + 1]).toBe("programador");
    expect(args[args.indexOf("--parent") + 1]).toBe("ob-1");
    expect(args[args.indexOf("--external-ref") + 1]).toMatch(/^ui:/);
    expect(args).toContain("--body-file");
    expect(args).toContain('{"factory.repo":"/srv/project","worktreeMode":"none"}');
    expect(composed.stdin).toBe("body text");
    expect(args).not.toContain("--force");
  });

  it("composes board creation and appearance updates as metadata writes", () => {
    const created = buildWriteArguments({
      kind: "boardCreate",
      key: "ops",
      title: "Operations",
      icon: "rocket",
      color: "blue",
    });
    expect(Array.isArray(created) ? created : created.args).toEqual([
      "create",
      "--title",
      "Operations",
      "--type",
      "epic",
      "--metadata",
      JSON.stringify({
        openclawFactory: {
          kind: "board",
          schemaVersion: 1,
          board: { key: "ops", icon: "rocket", color: "blue" },
        },
      }),
      "--labels",
      "openclaw:board",
      "--json",
    ]);

    const updated = buildWriteArguments({
      kind: "boardUpdate",
      id: "ob-board",
      key: "ops",
      marker: "openclawFactory",
      title: "Platform",
      icon: "kanban",
    });
    expect(Array.isArray(updated) ? updated : updated.args).toEqual([
      "update",
      "ob-board",
      "--title",
      "Platform",
      "--set-metadata",
      'openclawFactory={"kind":"board","schemaVersion":1,"board":{"key":"ops","icon":"kanban"}}',
      "--json",
    ]);

    expect(buildWriteArguments({ kind: "boardDelete", id: "ob-board" })).toEqual([
      "delete",
      "ob-board",
      "--force",
      "--json",
    ]);
  });

  it("rejects invalid creates", () => {
    const bad: Array<Record<string, unknown>> = [
      { title: "   ", status: "open" },
      { title: "line\nbreak", status: "open" },
      { title: "x".repeat(201), status: "open" },
      { title: "ok", status: "done" },
      { title: "ok", status: "open", priority: 7 },
      { title: "ok", status: "open", type: "saga" },
      { title: "ok", status: "open", labels: ["a,b"] },
      { title: "ok", status: "open", assignee: "a b" },
      { title: "ok", status: "open", externalRef: "nope" },
    ];
    for (const request of bad) {
      expect(() =>
        buildWriteArguments({ kind: "create", ...(request as never) }),
      ).toThrowError(WriteCommandError);
    }
  });

  it("composes a guarded field update with an allowlist", () => {
    const composed = buildWriteArguments({
      kind: "update",
      id: "ob-1",
      expectedStatus: "open",
      patch: {
        title: "  New title  ",
        priority: 1,
        type: "bug",
        addLabels: ["area:ui"],
        removeLabels: ["stale"],
        notes: "touched by the UI",
      },
    });
    const args = Array.isArray(composed) ? composed : composed.args;
    expect(args).toContain("--if-status");
    expect(args[args.indexOf("--if-status") + 1]).toBe("open");
    expect(args[args.indexOf("--title") + 1]).toBe("New title");
    expect(args[args.indexOf("--priority") + 1]).toBe("1");
    expect(args[args.indexOf("--type") + 1]).toBe("bug");
    expect(args).toContain("--add-label");
    expect(args).toContain("--remove-label");
    expect(args).toContain("--append-notes");
    expect(args).not.toContain("--force");
  });

  it("records and clears a ticket worktree as metadata", () => {
    const composed = buildWriteArguments({
      kind: "update",
      id: "ob-1",
      expectedStatus: "open",
      patch: { worktree: "/srv/worktrees/ob-1", worktreeBranch: "ticket/ob-1" },
    });
    const args = Array.isArray(composed) ? composed : composed.args;
    const sets = args.flatMap((arg, index) =>
      arg === "--set-metadata" ? [args[index + 1]] : [],
    );
    expect(sets).toEqual(["worktree=/srv/worktrees/ob-1", "worktreeBranch=ticket/ob-1"]);
    expect(args).toContain("--if-status");
    expect(args).not.toContain("--force");

    const cleared = buildWriteArguments({
      kind: "update",
      id: "ob-1",
      expectedStatus: "open",
      patch: { worktree: "", worktreeBranch: "ticket/ob-1" },
    });
    const clearedArgs = Array.isArray(cleared) ? cleared : cleared.args;
    const unsets = clearedArgs.flatMap((arg, index) =>
      arg === "--unset-metadata" ? [clearedArgs[index + 1]] : [],
    );
    // An empty path clears both keys, even when a stale branch was sent.
    expect(unsets).toEqual(["worktree", "worktreeBranch"]);
    expect(clearedArgs).not.toContain("--set-metadata");
  });

  it("writes the dispatch order cache through one metadata key", () => {
    const cache = JSON.stringify({ id: "order-1", state: "sent" });
    const composed = buildWriteArguments({
      kind: "update",
      id: "ob-1",
      expectedStatus: "open",
      patch: { deliveryOrder: cache },
    });
    const args = Array.isArray(composed) ? composed : composed.args;
    expect(args).toContain(`beads.delivery.order=${cache}`);
    expect(args.filter((arg) => arg === "--set-metadata")).toHaveLength(1);
  });

  it("sends long text over stdin instead of argv", () => {
    const composed = buildWriteArguments({
      kind: "update",
      id: "ob-1",
      expectedStatus: "open",
      patch: { description: "a long body" },
    });
    expect(Array.isArray(composed)).toBe(false);
    if (Array.isArray(composed)) return;
    expect(composed.args).toContain("--body-file");
    expect(composed.args[composed.args.indexOf("--body-file") + 1]).toBe("-");
    expect(composed.stdin).toBe("a long body");
    expect(composed.args).not.toContain("a long body");
  });

  it("sets and clears advanced ticket metadata without replacing other keys", () => {
    const composed = buildWriteArguments({
      kind: "update",
      id: "ob-1",
      expectedStatus: "open",
      patch: {
        workdir: "/srv/work",
        worktreeBaseRef: "release/2026",
        worktreeName: "ticket",
        manualOnly: true,
      },
    });
    const args = Array.isArray(composed) ? composed : composed.args;
    for (const value of [
      "factory.workdir=/srv/work",
      "worktreeBaseRef=release/2026",
      "worktreeName=ticket",
      "factory.manualOnly=true",
    ]) {
      expect(args).toContain(value);
    }

    const cleared = buildWriteArguments({
      kind: "update",
      id: "ob-1",
      expectedStatus: "open",
      patch: { workdir: "", worktreeBaseRef: "", worktreeName: "", manualOnly: false },
    });
    const clearedArgs = Array.isArray(cleared) ? cleared : cleared.args;
    expect(clearedArgs.filter((arg) => arg === "--unset-metadata")).toHaveLength(4);
    for (const key of [
      "factory.workdir",
      "worktreeBaseRef",
      "worktreeName",
      "factory.manualOnly",
    ]) {
      expect(clearedArgs).toContain(key);
    }
  });

  it("rejects invalid editable values", () => {
    const bad = [
      { title: "  " },
      { title: "two\nlines" },
      { title: "x".repeat(201) },
      { priority: 9 },
      { priority: 1.5 },
      { type: "saga" },
      { addLabels: ["bad,label"] },
      { addLabels: Array.from({ length: 33 }, (_, index) => `l${index}`) },
      { description: "bad\u0007text" },
      { worktree: "relative/path" },
      { worktree: `/srv/${"x".repeat(4100)}` },
      { worktree: "/srv/bad\u0007path" },
      { worktreeBranch: "ticket/ob-1" },
      { worktree: "/srv/wt", worktreeBranch: "bad branch" },
      { worktree: "/srv/wt", worktreeBranch: "ticket/../main" },
      { workdir: "/srv/../etc" },
      { worktreeBaseRef: "two words" },
      { worktreeName: "Not Valid" },
      { manualOnly: "true" as never },
    ];
    for (const patch of bad) {
      expect(() =>
        buildWriteArguments({
          kind: "update",
          id: "ob-1",
          expectedStatus: "open",
          patch: patch as never,
        }),
      ).toThrowError(WriteCommandError);
    }
  });

  it("assigns with an optional guard and never forces a claim", () => {
    expect(buildWriteArguments({ kind: "assign", id: "ob-1", assignee: "programador" })).toEqual([
      "update",
      "ob-1",
      "--assignee",
      "programador",
      "--json",
    ]);
    const guarded = buildWriteArguments({
      kind: "assign",
      id: "ob-1",
      assignee: "writer",
      expectedAssignee: "programador",
    });
    expect(guarded).toEqual([
      "update", "ob-1", "--assignee", "writer", "--if-assignee", "programador", "--json",
    ]);
    expect(guarded).not.toContain("--force");
  });

  it("unassigns with an empty value and guards an unassigned expectation", () => {
    expect(
      buildWriteArguments({ kind: "assign", id: "ob-1", assignee: "", expectedAssignee: "" }),
    ).toEqual(["update", "ob-1", "--assignee", "", "--if-assignee", "", "--json"]);
  });

  it("unassigns without a guard using an explicit empty assignee", () => {
    expect(buildWriteArguments({ kind: "assign", id: "ob-1", assignee: "" })).toEqual([
      "update", "ob-1", "--assignee", "", "--json",
    ]);
  });

  it("rejects assignees that are not agent ids", () => {
    for (const assignee of ["a b", "-x", "a;b", "a".repeat(129)]) {
      expect(() => buildWriteArguments({ kind: "assign", id: "ob-1", assignee })).toThrowError(
        WriteCommandError,
      );
    }
  });

  it("reports a held claim as a conflict, not a retryable failure", () => {
    expect(
      decodeWriteOutcome({
        stdout: "",
        stderr: "refusing to overwrite another actor's live claim; use bd reclaim",
        exitCode: 1,
      }),
    ).toMatchObject({ ok: false, code: "claim_held" });
  });

  it("appends a comment over stdin", () => {
    const composed = buildWriteArguments({
      kind: "comment",
      id: "ob-1",
      text: "  hello  ",
    });
    expect(Array.isArray(composed)).toBe(false);
    if (Array.isArray(composed)) return;
    expect(composed.args).toEqual(["comment", "ob-1", "--stdin", "--json"]);
    expect(composed.stdin).toBe("hello");
  });

  it("composes a validated internal actor before the comment command", () => {
    const composed = buildWriteArguments({
      kind: "comment",
      id: "ob-1",
      actor: "openclaw-reviewer:review-123",
      text: "  reviewed  ",
    });
    expect(Array.isArray(composed)).toBe(false);
    if (Array.isArray(composed)) return;
    expect(composed.args).toEqual([
      "--actor",
      "openclaw-reviewer:review-123",
      "comment",
      "ob-1",
      "--stdin",
      "--json",
    ]);
    expect(composed.stdin).toBe("reviewed");
  });

  it("rejects invalid internal comment actors", () => {
    for (const actor of [
      "programador",
      "openclaw-reviewer:",
      "openclaw-unknown:review-123",
      "openclaw-operator:two words",
    ]) {
      expect(() =>
        buildWriteArguments({ kind: "comment", id: "ob-1", actor, text: "hello" }),
      ).toThrowError(WriteCommandError);
    }
  });

  it("persists delivery evidence with ownership and status guards", () => {
    expect(buildWriteArguments({
      kind: "delivery",
      id: "ob-1",
      evidence: '{"schemaVersion":1}',
      expectedAssignee: "programador",
      expectedStatus: "in_progress",
      status: "in_review",
      auditNote: "replaced raw evidence",
    })).toEqual([
      "update", "ob-1", "--set-metadata", 'openclawDelivery={"schemaVersion":1}',
      "--if-assignee", "programador", "--if-status", "in_progress",
      "--status", "in_review", "--append-notes", "replaced raw evidence", "--json",
    ]);
  });

  it("rejects empty or oversized comments", () => {
    for (const text of ["   ", "x".repeat(70_000)]) {
      expect(() =>
        buildWriteArguments({ kind: "comment", id: "ob-1", text }),
      ).toThrowError(WriteCommandError);
    }
  });

  it("requires the delete confirmation to repeat the id", () => {
    expect(() =>
      buildWriteArguments({ kind: "delete", id: "ob-1", confirmation: "ob-2" }),
    ).toThrowError(/Confirmation/);
    expect(buildWriteArguments({ kind: "delete", id: "ob-1", confirmation: "ob-1" })).toEqual([
      "delete",
      "ob-1",
      "--force",
      "--json",
    ]);
  });

  it("composes reparent and dependency mutations without caller-controlled flags", () => {
    expect(buildWriteArguments({
      kind: "update",
      id: "ob-1",
      expectedStatus: "open",
      patch: { parent: "ob-parent" },
    })).toMatchObject({ args: [
      "update", "ob-1", "--if-status", "open", "--parent", "ob-parent", "--json",
    ] });
    expect(buildWriteArguments({
      kind: "update",
      id: "ob-1",
      expectedStatus: "open",
      patch: { parent: "" },
    })).toMatchObject({ args: [
      "update", "ob-1", "--if-status", "open", "--parent", "", "--json",
    ] });
    expect(buildWriteArguments({
      kind: "dependencyAdd",
      id: "ob-1",
      dependsOnId: "ob-2",
      type: "blocks",
    })).toEqual(["dep", "add", "ob-1", "ob-2", "--type", "blocks", "--json"]);
    expect(buildWriteArguments({
      kind: "dependencyRemove",
      id: "ob-1",
      dependsOnId: "ob-2",
    })).toEqual(["dep", "remove", "ob-1", "ob-2", "--json"]);
  });

  it("rejects invalid parent and dependency identifiers", () => {
    expect(() => buildWriteArguments({
      kind: "update",
      id: "ob-1",
      expectedStatus: "open",
      patch: { parent: "--global" },
    })).toThrowError(WriteCommandError);
    expect(() => buildWriteArguments({
      kind: "dependencyAdd",
      id: "ob-1",
      dependsOnId: "--global",
    })).toThrowError(WriteCommandError);
  });

  it("composes only allowlisted store config mutations", () => {
    expect(buildWriteArguments({
      kind: "config",
      action: "set",
      key: "custom.openclaw.store.name",
      value: "Team",
    })).toEqual(["config", "set", "custom.openclaw.store.name", "Team", "--json"]);
    expect(buildWriteArguments({
      kind: "config",
      action: "unset",
      key: "custom.openclaw.store.icon",
    })).toEqual(["config", "unset", "custom.openclaw.store.icon", "--json"]);
    expect(() => buildWriteArguments({ kind: "config", action: "set", key: "custom.other" as never, value: "x" }))
      .toThrowError(/delivery policy/);
  });

  it("rejects ids and statuses outside the allowlist", () => {
    for (const id of ["", "ob 1", "-ob", "ob;rm -rf /", "a".repeat(129)]) {
      expect(() => assertIssueId(id)).toThrowError(WriteCommandError);
    }
    for (const status of ["", "done", "ready", "OPEN", "open;x"]) {
      expect(() => assertWritableStatus(status)).toThrowError(WriteCommandError);
    }
    expect(WRITABLE_STATUSES).toContain("hooked");
  });

  it("rejects a reason with control characters", () => {
    expect(() =>
      buildWriteArguments({
        kind: "status",
        id: "ob-1",
        status: "closed",
        expectedStatus: "open",
        reason: "bad\u0007reason",
      }),
    ).toThrowError(/control characters/);
  });
});

describe("write outcome decoding", () => {
  it("treats exit 13 as a conflict, not a failure to retry blindly", () => {
    expect(
      decodeWriteOutcome({ stdout: "", stderr: 'status mismatch: ob-1 has "open"', exitCode: 13 }),
    ).toEqual({
      ok: false,
      code: "conflict",
      message: 'status mismatch: ob-1 has "open"',
    });
  });

  it("maps any other nonzero exit to a command failure with its stderr", () => {
    expect(decodeWriteOutcome({ stdout: "", stderr: "no such issue", exitCode: 1 })).toEqual({
      ok: false,
      code: "command_failed",
      message: "no such issue",
    });
  });

  it("parses JSON on success and tolerates empty output", () => {
    expect(decodeWriteOutcome({ stdout: '{"ok":true}', stderr: "", exitCode: 0 })).toEqual({
      ok: true,
      value: { ok: true },
    });
    expect(decodeWriteOutcome({ stdout: "  ", stderr: "", exitCode: 0 })).toEqual({ ok: true });
  });

  it("refuses to treat malformed output as success", () => {
    expect(decodeWriteOutcome({ stdout: "not json", stderr: "", exitCode: 0 })).toEqual({
      ok: false,
      code: "invalid_output",
      message: "bd returned malformed JSON",
    });
  });
});
