import { describe, expect, it, vi } from "vitest";
import {
  NativePrAutomationObserver,
  nativePrAutomationDeclarationKey,
  nativePrAutomationJobMatches,
  type NativePrAutomationCronJob,
  type NativePrAutomationOption,
  type NativePrAutomationTarget,
  type NativePrAutomationTicket,
} from "./native-pr-automations.ts";

const TARGET: NativePrAutomationTarget = {
  agentId: "programador",
  sessionKey: "agent:programador:factory:primary",
  sessionId: "session-123",
  owner: "InerCia",
  repo: "OpenClaw-Factory",
  number: 42,
};

const TICKET: NativePrAutomationTicket = {
  id: "ob-42",
  delivery: {
    primarySession: {
      agentId: TARGET.agentId,
      sessionKey: TARGET.sessionKey,
      sessionId: TARGET.sessionId,
    },
    publication: {
      publishingSessionKey: TARGET.sessionKey,
      pullRequestUrl: "https://github.com/InerCia/OpenClaw-Factory/pull/42",
    },
  },
};

function job(
  option: NativePrAutomationOption,
  input: Partial<NativePrAutomationCronJob> = {},
): NativePrAutomationCronJob {
  return {
    id: option,
    declarationKey: nativePrAutomationDeclarationKey(TARGET, option),
    agentId: TARGET.agentId,
    sessionKey: TARGET.sessionKey,
    owner: { agentId: TARGET.agentId, sessionKey: TARGET.sessionKey },
    sessionTarget: option === "autoArchive" ? "isolated" : `session:${TARGET.sessionKey}`,
    payload: { kind: "agentTurn" },
    name: `native: ${TARGET.owner}/${TARGET.repo}#${TARGET.number}`,
    enabled: true,
    updatedAtMs: 100,
    ...input,
  };
}

function observerWith(jobs: readonly NativePrAutomationCronJob[]) {
  const observer = new NativePrAutomationObserver();
  const list = vi.fn(async () => [...jobs]);
  observer.configure(() => ({ list }));
  return { observer, list };
}

describe("native PR automation declaration identity", () => {
  it("matches the core golden declaration keys", () => {
    expect(nativePrAutomationDeclarationKey(TARGET, "autoFix")).toBe(
      "session-pr:v1:9c0ff030881520b09e4467d7f7cc870525bc334379327335896aeba283ad0824:autoFix",
    );
    expect(nativePrAutomationDeclarationKey(TARGET, "autoMerge")).toBe(
      "session-pr:v1:9c0ff030881520b09e4467d7f7cc870525bc334379327335896aeba283ad0824:autoMerge",
    );
    expect(nativePrAutomationDeclarationKey(TARGET, "autoArchive")).toBe(
      "session-pr:v1:8120f9c93fcd3ec265408cc6c6ee03ffc844adbc7687366c0c63f6341fa148f3:autoArchive",
    );
  });
});

describe("native PR automation matching", () => {
  it("matches only the complete exact identity and ignores editable names", () => {
    const exact = job("autoFix", { name: "Renamed by an operator" });
    expect(nativePrAutomationJobMatches(exact, TARGET, "autoFix")).toBe(true);
    expect(nativePrAutomationJobMatches(job("autoFix", {
      sessionTarget: "isolated",
    }), TARGET, "autoFix")).toBe(false);
    expect(nativePrAutomationJobMatches(job("autoFix", {
      owner: { agentId: "other", sessionKey: TARGET.sessionKey },
    }), TARGET, "autoFix")).toBe(false);
    expect(nativePrAutomationJobMatches(job("autoFix", {
      declarationKey: nativePrAutomationDeclarationKey({
        ...TARGET,
        number: 99,
      }, "autoFix"),
    }), TARGET, "autoFix")).toBe(false);
  });

  it("reports exact enabled and disabled jobs", async () => {
    const { observer } = observerWith([
      job("autoFix"),
      job("autoMerge", { enabled: false }),
    ]);
    const state = await observer.fresh(TICKET);
    expect(state.autoFix).toMatchObject({ state: "enabled", jobId: "autoFix" });
    expect(state.autoMerge).toMatchObject({ state: "disabled", jobId: "autoMerge" });
    expect(state.autoArchive.state).toBe("absent");
  });

  it("reports wrong identity, ambiguous identity, and fallback candidates as unknown", async () => {
    const wrongTarget = job("autoFix", { sessionTarget: "isolated" });
    const duplicate = [job("autoMerge"), job("autoMerge", { id: "autoMerge-2" })];
    const fallback = job("autoArchive", {
      declarationKey: "session-pr:v1:old-key:autoArchive",
    });
    const { observer } = observerWith([wrongTarget, ...duplicate, fallback]);
    const state = await observer.fresh(TICKET);
    expect(state.autoFix.state).toBe("unknown");
    expect(state.autoMerge.state).toBe("unknown");
    expect(state.autoArchive.state).toBe("unknown");
  });

  it("does not match a job for another PR without a related fallback signal", async () => {
    const other = job("autoFix", {
      declarationKey: nativePrAutomationDeclarationKey({ ...TARGET, number: 99 }, "autoFix"),
      sessionKey: "agent:programador:other",
      sessionTarget: "session:agent:programador:other",
      name: "OpenClaw job: other/repository#99",
    });
    const { observer } = observerWith([other]);
    expect((await observer.fresh(TICKET)).autoFix.state).toBe("absent");
  });

  it("turns every failed read into unknown rather than stale absence", async () => {
    let fail = false;
    const observer = new NativePrAutomationObserver();
    observer.configure(() => ({
      list: async () => {
        if (fail) throw new Error("cron unavailable");
        return [];
      },
    }));
    expect((await observer.fresh(TICKET)).autoFix.state).toBe("absent");
    fail = true;
    const failed = await observer.fresh(TICKET);
    expect(failed.autoFix.state).toBe("unknown");
    expect(failed.autoMerge.state).toBe("unknown");
    expect(failed.autoArchive.state).toBe("unknown");

    observer.configure(() => null);
    expect((await observer.fresh(TICKET)).autoFix.state).toBe("unknown");
  });

  it("treats a malformed inventory as unknown", async () => {
    const observer = new NativePrAutomationObserver();
    observer.configure(() => ({
      list: async () => [null] as never[],
    }));
    const state = await observer.fresh(TICKET);
    expect(state.autoFix.state).toBe("unknown");
    expect(state.autoMerge.state).toBe("unknown");
    expect(state.autoArchive.state).toBe("unknown");
  });
});

describe("native PR automation freshness", () => {
  it("reads one cron inventory for all bound tickets on a scheduler pass", async () => {
    const { observer, list } = observerWith([job("autoFix")]);
    const second = { ...TICKET, id: "ob-43" };
    const result = await observer.freshMany([TICKET, second]);
    expect(list).toHaveBeenCalledTimes(1);
    expect(result.get(TICKET.id)?.autoFix.state).toBe("enabled");
    expect(result.get(second.id)?.autoFix.state).toBe("enabled");
  });

  it("refreshes cached tickets after a relevant cron change", async () => {
    let jobs: NativePrAutomationCronJob[] = [];
    const observer = new NativePrAutomationObserver();
    const list = vi.fn(async () => jobs);
    observer.configure(() => ({ list }));
    await observer.fresh(TICKET);
    jobs = [job("autoFix")];
    await observer.refreshCronChange({
      action: "added",
      jobId: "autoFix",
      job: { name: "Auto-fix CI and address comments: InerCia/OpenClaw-Factory#42" },
    });
    expect(observer.read(TICKET).autoFix.state).toBe("enabled");
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("starts unknown after reload and does not reuse stale cached state", async () => {
    const { observer } = observerWith([job("autoFix")]);
    await observer.fresh(TICKET);
    observer.reset();
    expect(observer.read(TICKET).autoFix.state).toBe("unknown");
  });

  it("reports incomplete primary-session identity as unknown", async () => {
    const { observer } = observerWith([]);
    const incomplete = {
      ...TICKET,
      delivery: {
        ...TICKET.delivery,
        primarySession: {
          agentId: TARGET.agentId,
          sessionKey: TARGET.sessionKey,
        },
      },
    };
    expect((await observer.fresh(incomplete)).autoArchive.state).toBe("unknown");
  });
});

import {
  NativePrAutomationCoordinator,
  nativeAutoFixGuidance,
  type NativePrAutomationJob,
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

function coordinatorJob(option: "autoFix" | "autoMerge" = "autoFix"): NativePrAutomationJob {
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
    expect(nativePrAutomationJobMatches(coordinatorJob(), ticket, "autoFix")).toBe(true);
    expect(nativePrAutomationJobMatches({ ...coordinatorJob(), sessionTarget: "isolated" }, ticket, "autoFix")).toBe(false);
    expect(nativePrAutomationJobMatches({ ...coordinatorJob(), owner: { agentId: "other", sessionKey: ticket.sessionKey } }, ticket, "autoFix")).toBe(false);
    expect(nativePrAutomationJobMatches({ ...coordinatorJob(), declarationKey: "session-pr:v1:guess:autoFix" }, ticket, "autoFix")).toBe(false);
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
    const jobs = [coordinatorJob(), coordinatorJob("autoMerge")];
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
