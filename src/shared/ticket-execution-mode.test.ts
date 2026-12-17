import { describe, expect, it } from "vitest";

import {
  classifyTicketExecution,
  type TicketExecutionClassification,
  type TicketExecutionRow,
} from "./ticket-execution-mode.ts";

const repositories = [undefined, "/repo"] as const;
const worktreeModes = [undefined, "managed", "none"] as const;
const integrations = [undefined, "none", "merge", "pull_request", "invalid"] as const;
const policies = ["off", "auto", "required"] as const;
const legacyCheckouts = [undefined, "/old/worktree"] as const;
const codeEvidenceValues = [false, true] as const;
const workdirs = [undefined, "/ticket-workdir"] as const;

function expected(
  row: TicketExecutionRow,
  policy: (typeof policies)[number],
): TicketExecutionClassification {
  if (!row.repository && row.integrationOverride === "none") {
    if (row.worktreeMode === "managed") {
      return { ok: false, reason: "managed_without_repository", detail: "expected" };
    }
    if (row.worktree) {
      return { ok: false, reason: "legacy_checkout_metadata", detail: "expected" };
    }
    if (row.hasCodeEvidence) {
      return { ok: false, reason: "code_evidence_present", detail: "expected" };
    }
    return { ok: true, mode: "no-checkout" };
  }
  if (!row.repository) {
    return { ok: false, reason: "repository_missing", detail: "expected" };
  }
  const managed = row.worktreeMode === "managed" ||
    (row.worktreeMode !== "none" && (policy === "auto" || policy === "required"));
  return { ok: true, mode: managed ? "managed" : "direct" };
}

describe("classifyTicketExecution", () => {
  it("classifies the complete repository, intent, integration and policy matrix", () => {
    for (const repository of repositories) {
      for (const worktreeMode of worktreeModes) {
        for (const integrationOverride of integrations) {
          for (const worktreePolicy of policies) {
            for (const worktree of legacyCheckouts) {
              for (const hasCodeEvidence of codeEvidenceValues) {
                for (const workdir of workdirs) {
                  const row: TicketExecutionRow = {
                    ...(repository ? { repository } : {}),
                    ...(worktreeMode ? { worktreeMode } : {}),
                    ...(integrationOverride ? { integrationOverride } : {}),
                    ...(worktree ? { worktree } : {}),
                    hasCodeEvidence,
                    ...(workdir ? { workdir } : {}),
                  };
                  const label = JSON.stringify({ row, worktreePolicy });
                  const actual = classifyTicketExecution(row, { worktreePolicy });
                  const wanted = expected(row, worktreePolicy);
                  if (wanted.ok) {
                    expect(actual, label).toEqual(wanted);
                  } else {
                    expect(actual, label).toMatchObject({
                      ok: false,
                      reason: wanted.reason,
                      detail: expect.any(String),
                    });
                  }
                }
              }
            }
          }
        }
      }
    }
  });

  it.each([
    ["merge", "direct"],
    ["pull_request", "direct"],
    ["invalid", "direct"],
    ["none", "direct"],
  ] as const)("keeps repository-backed %s execution direct under off policy", (integrationOverride, mode) => {
    expect(classifyTicketExecution({ repository: "/repo", integrationOverride }, { worktreePolicy: "off" }))
      .toEqual({ ok: true, mode });
  });

  it("keeps integration none with a repository managed under auto policy", () => {
    expect(classifyTicketExecution(
      { repository: "/repo", integrationOverride: "none" },
      { worktreePolicy: "auto" },
    )).toEqual({ ok: true, mode: "managed" });
  });

  it.each([
    { integrationChoiceError: "invalid integration choice" },
    { requirementError: "invalid requirement override" },
    { integrationChoiceError: "invalid", requirementError: "invalid" },
  ])("rejects no-checkout delivery diagnostics", (diagnostic) => {
    expect(classifyTicketExecution(
      { integrationOverride: "none", ...diagnostic },
      { worktreePolicy: "off" },
    )).toMatchObject({
      ok: false,
      reason: "integration_requirement_conflict",
    });
  });

  it.each([
    ["worktree", { worktree: "/old/worktree" }],
    ["worktreeBranch", { worktreeBranch: "openclaw/old" }],
  ] as const)("rejects legacy %s metadata for no-checkout", (_field, metadata) => {
    expect(classifyTicketExecution(
      { integrationOverride: "none", ...metadata },
      { worktreePolicy: "required" },
    )).toMatchObject({
      ok: false,
      reason: "legacy_checkout_metadata",
    });
  });

  it("treats defined legacy and diagnostic fields as present", () => {
    expect(classifyTicketExecution(
      { integrationOverride: "none", worktreeBranch: "" },
      { worktreePolicy: "off" },
    )).toMatchObject({ ok: false, reason: "legacy_checkout_metadata" });
    expect(classifyTicketExecution(
      { integrationOverride: "none", requirementError: "" },
      { worktreePolicy: "off" },
    )).toMatchObject({ ok: false, reason: "integration_requirement_conflict" });
  });

  it("applies repository-less integration none rejection precedence in rule order", () => {
    const conflicting: TicketExecutionRow = {
      integrationOverride: "none",
      worktreeMode: "managed",
      worktree: "/old/worktree",
      requirementError: "invalid requirement",
      hasCodeEvidence: true,
    };
    expect(classifyTicketExecution(conflicting, { worktreePolicy: "off" }))
      .toMatchObject({ ok: false, reason: "managed_without_repository" });

    const legacy: TicketExecutionRow = { ...conflicting, worktreeMode: "none" };
    expect(classifyTicketExecution(legacy, { worktreePolicy: "off" }))
      .toMatchObject({ ok: false, reason: "legacy_checkout_metadata" });

    const diagnostics: TicketExecutionRow = { ...legacy, worktree: undefined };
    expect(classifyTicketExecution(diagnostics, { worktreePolicy: "off" }))
      .toMatchObject({ ok: false, reason: "integration_requirement_conflict" });

    const evidence: TicketExecutionRow = { ...diagnostics, requirementError: undefined };
    expect(classifyTicketExecution(evidence, { worktreePolicy: "off" }))
      .toMatchObject({ ok: false, reason: "code_evidence_present" });
  });

  it.each(policies)("makes valid repository-less integration none policy-independent under %s", (worktreePolicy) => {
    expect(classifyTicketExecution(
      { integrationOverride: "none", workdir: "/ticket-workdir" },
      { worktreePolicy },
    )).toEqual({ ok: true, mode: "no-checkout" });
  });

  it("never treats an invalid integration value as none", () => {
    expect(classifyTicketExecution(
      { integrationOverride: "NONE", workdir: "/ticket-workdir" },
      { worktreePolicy: "off" },
    )).toMatchObject({ ok: false, reason: "repository_missing" });
  });

  it("rejects a missing repository even when workdir is present", () => {
    expect(classifyTicketExecution(
      { workdir: "/ticket-workdir" },
      { worktreePolicy: "required" },
    )).toMatchObject({ ok: false, reason: "repository_missing" });
  });
});
