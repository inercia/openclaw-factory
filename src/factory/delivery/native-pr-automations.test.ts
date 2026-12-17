import { describe, expect, it, vi } from "vitest";

import {
  NativePrAutomationCoordinator,
  nativeAutoFixGuidance,
  nativePrAutomationDeclarationKey,
  nativePrAutomationJobMatches,
  type NativePrAutomationJob,
  type NativePrAutomationTarget,
} from "./native-pr-automations.ts";

const ticket: NativePrAutomationTarget = {
  workspaceId: "ops",
  ticketId: "ob-1.2",
  status: "in_progress",
  assignee: "programador",
  agentId: "programador",
  sessionKey: "agent:programador:factory:primary",
  pullRequestUrl: "https://github.com/inercia/openclaw-factory/pull/42",
  repositoryId: "github.com/inercia/openclaw-factory",
  workspacePath: "/worktrees/ob-1-2-published",
  branch: "openclaw/ob-1-2",
  evidenceRevision: "evidence-1",
};

function job(option: "autoFix" | "autoMerge" = "autoFix"): NativePrAutomationJob {
  return {
    id: `job-${option}`,
    declarationKey: nativePrAutomationDeclarationKey(ticket, option),
    agentId: ticket.agentId,
    sessionKey: ticket.sessionKey,
    owner: { agentId: ticket.agentId, sessionKey: ticket.sessionKey },
    enabled: true,
    sessionTarget: `session:${ticket.sessionKey}`,
    payload: { kind: "agentTurn" },
    name: `native: inercia/openclaw-factory#42:${option}`,
  };
}

describe("native PR automation matching", () => {
  it("matches only the exact native auto-fix declaration", () => {
    const declaration = nativePrAutomationDeclarationKey(ticket, "autoFix");
    expect(declaration).toMatch(/^session-pr:v1:[0-9a-f]{64}:autoFix$/);
    expect(nativePrAutomationJobMatches(job(), ticket, "autoFix")).toBe(true);
    expect(nativePrAutomationJobMatches({ ...job(), sessionTarget: "isolated" }, ticket, "autoFix")).toBe(false);
    expect(nativePrAutomationJobMatches({ ...job(), owner: { agentId: "other", sessionKey: ticket.sessionKey } }, ticket, "autoFix")).toBe(false);
    expect(nativePrAutomationJobMatches({ ...job(), declarationKey: "session-pr:v1:guess:autoFix" }, ticket, "autoFix")).toBe(false);
  });

  it("builds bounded ticket guidance without using title or comments", () => {
    const text = nativeAutoFixGuidance({
      ...ticket,
      actor: `openclaw-primary:${ticket.agentId}:${ticket.sessionKey}`,
    });
    expect(text).toContain(ticket.ticketId);
    expect(text).toContain(`bd --actor 'openclaw-primary:${ticket.agentId}:${ticket.sessionKey}'`);
    expect(text).toContain("PROGRESS: CHECK: <new-head-sha>: OK:");
    expect(text).toContain("factory.write.delivery.publication");
    expect(text).toContain("prAutoFix");
    expect(text).toContain("record_result");
    expect(text).toContain("Never use `gh`");
    expect(text).not.toContain("openclawDelivery\" directly");
  });
});

describe("NativePrAutomationCoordinator", () => {
  function setup() {
    const jobs = [job(), job("autoMerge")];
    const cron = { list: vi.fn(async () => jobs) };
    const markDue = vi.fn(async () => undefined);
    const requestPass = vi.fn(async () => undefined);
    const coordinator = new NativePrAutomationCoordinator({
      readTickets: async () => [ticket],
      markDue,
      requestPass,
      now: () => 1_000,
    });
    coordinator.setCron(cron);
    return { coordinator, cron, markDue, requestPass };
  }

  it("adds guidance only to the exact cron auto-fix primary turn", async () => {
    const { coordinator } = setup();
    await expect(coordinator.autoFixGuidanceFor({
      trigger: "cron", jobId: "job-autoFix", sessionKey: ticket.sessionKey,
    })).resolves.toContain("Factory native Auto-fix obligations");
    await expect(coordinator.autoFixGuidanceFor({
      trigger: "user", jobId: "job-autoFix", sessionKey: ticket.sessionKey,
    })).resolves.toBeUndefined();
    await expect(coordinator.autoFixGuidanceFor({
      trigger: "cron", jobId: "job-autoFix", sessionKey: "agent:reviewer:1",
    })).resolves.toBeUndefined();
    await expect(coordinator.autoFixGuidanceFor({
      trigger: "cron", jobId: "job-autoMerge", sessionKey: ticket.sessionKey,
    })).resolves.toBeUndefined();
    await expect(coordinator.autoFixGuidanceFor({
      trigger: "cron", jobId: "another-pr-job", sessionKey: ticket.sessionKey,
    })).resolves.toBeUndefined();
  });

  it("marks an observation due and requests one pass for a finished mapped run", async () => {
    const { coordinator, markDue, requestPass } = setup();
    await coordinator.handleCronChanged({ action: "finished", jobId: "job-autoFix" });
    await coordinator.handleCronChanged({ action: "finished", jobId: "job-autoFix" });
    expect(markDue).toHaveBeenCalledTimes(1);
    expect(markDue).toHaveBeenCalledWith({
      workspaceId: ticket.workspaceId,
      ticketId: ticket.ticketId,
      pullRequestUrl: ticket.pullRequestUrl,
      now: 1_000,
    });
    expect(requestPass).toHaveBeenCalledTimes(1);
  });

  it("ignores unrelated and non-finished cron events", async () => {
    const { coordinator, markDue, requestPass } = setup();
    await coordinator.handleCronChanged({ action: "started", jobId: "job-autoFix" });
    await coordinator.handleCronChanged({ action: "finished", jobId: "unrelated" });
    expect(markDue).not.toHaveBeenCalled();
    expect(requestPass).not.toHaveBeenCalled();
  });
});
