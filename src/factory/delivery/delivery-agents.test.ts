import { describe, expect, it } from "vitest";

import {
  formatDeliveryAgentProblems,
  normalizeDeliveryAgentId,
  preflightPhaseAgent,
  preflightResolvedPhaseAgent,
  readDeliveryAgentAccess,
  resolvePhaseAgent,
  type DeliveryAgentAccess,
} from "./delivery-agents.ts";
import type { DeliveryPolicy } from "../../shared/delivery-policy.ts";

const PATH = "/tmp/worktrees/ob-1";

function policy(overrides: {
  reviewAgent?: string;
  integrationAgent?: string;
} = {}): Pick<DeliveryPolicy, "review" | "integration"> {
  return {
    review: {
      required: true,
      reviewer: "agent",
      independent: false,
      ...(overrides.reviewAgent !== undefined ? { agent: overrides.reviewAgent } : {}),
    },
    integration: {
      execution: "linked_session_prompt",
      trigger: "automatic",
      handoff: "staged",
      recovery: "agent",
      ...(overrides.integrationAgent !== undefined ? { agent: overrides.integrationAgent } : {}),
    },
  };
}

const FULL_ACCESS: DeliveryAgentAccess = { filesystem: "write", exec: true };
const READ_ONLY: DeliveryAgentAccess = { filesystem: "read", exec: true };
const NO_FILESYSTEM: DeliveryAgentAccess = { filesystem: "none", exec: false };

describe("normalizeDeliveryAgentId", () => {
  it("treats absent, empty and inherit as the ticket assignee", () => {
    expect(normalizeDeliveryAgentId(undefined)).toBeUndefined();
    expect(normalizeDeliveryAgentId("")).toBeUndefined();
    expect(normalizeDeliveryAgentId("   ")).toBeUndefined();
    expect(normalizeDeliveryAgentId(" inherit ")).toBeUndefined();
    expect(normalizeDeliveryAgentId("Inherit")).toBe("Inherit");
    expect(normalizeDeliveryAgentId(42)).toBeUndefined();
  });

  it("trims an explicit agent id", () => {
    expect(normalizeDeliveryAgentId("  reviewer  ")).toBe("reviewer");
  });
});

describe("resolvePhaseAgent", () => {
  it("defaults both phases to the ticket assignee", () => {
    expect(resolvePhaseAgent({ policy: policy(), phase: "review", assignee: "programador", roster: ["programador"] }))
      .toEqual({ ok: true, agentId: "programador", source: "ticket" });
    expect(resolvePhaseAgent({ policy: policy(), phase: "integration", assignee: "programador", roster: ["programador"] }))
      .toEqual({ ok: true, agentId: "programador", source: "ticket" });
  });

  it("uses a configured store agent", () => {
    expect(resolvePhaseAgent({
      policy: policy({ reviewAgent: "reviewer", integrationAgent: "integrator" }),
      phase: "review",
      assignee: "programador",
      roster: ["programador", "reviewer", "integrator"],
    })).toEqual({ ok: true, agentId: "reviewer", source: "store" });
    expect(resolvePhaseAgent({
      policy: policy({ reviewAgent: "reviewer", integrationAgent: "integrator" }),
      phase: "integration",
      assignee: "programador",
      roster: ["programador", "reviewer", "integrator"],
    })).toEqual({ ok: true, agentId: "integrator", source: "store" });
  });

  it("treats empty and inherit as the assignee without a diagnostic", () => {
    for (const value of ["", "inherit", "  "]) {
      expect(resolvePhaseAgent({
        policy: policy({ reviewAgent: value }),
        phase: "review",
        assignee: "programador",
        roster: ["programador"],
      })).toEqual({ ok: true, agentId: "programador", source: "ticket" });
    }
  });

  it("reports an unknown or removed agent instead of falling back", () => {
    const result = resolvePhaseAgent({
      policy: policy({ reviewAgent: "removed" }),
      phase: "review",
      assignee: "programador",
      roster: ["programador"],
    });
    expect(result).toMatchObject({
      ok: false,
      problem: { code: "agent_unknown", agentId: "removed", phase: "review" },
    });
  });

  it("accepts any non-empty id when the roster is unavailable", () => {
    expect(resolvePhaseAgent({
      policy: policy({ integrationAgent: "integrator" }),
      phase: "integration",
      assignee: "programador",
      roster: null,
    })).toEqual({ ok: true, agentId: "integrator", source: "store" });
  });

  it("reports a missing assignee and no configured agent", () => {
    expect(resolvePhaseAgent({ policy: policy(), phase: "review", assignee: "" }))
      .toMatchObject({ ok: false, problem: { code: "agent_unknown", agentId: "" } });
  });
});

describe("readDeliveryAgentAccess", () => {
  it("grants full access when no sandbox is configured", () => {
    expect(readDeliveryAgentAccess({}, "writer")).toEqual({ filesystem: "write", exec: true });
  });

  it("reads the default sandbox and honors workspaceAccess", () => {
    const config = {
      agents: {
        defaults: { sandbox: { mode: "all", workspaceAccess: "none" } },
        entries: { reader: { sandbox: { mode: "all", workspaceAccess: "ro" } } },
      },
    };
    expect(readDeliveryAgentAccess(config, "writer")).toEqual({ filesystem: "none", exec: true });
    expect(readDeliveryAgentAccess(config, "reader")).toEqual({ filesystem: "read", exec: true });
  });

  it("applies non-main sandboxing only to non-main agents", () => {
    const config = { agents: { defaults: { sandbox: { mode: "non-main", workspaceAccess: "none" } } } };
    expect(readDeliveryAgentAccess(config, "main")).toEqual({ filesystem: "write", exec: true });
    expect(readDeliveryAgentAccess(config, "writer")).toEqual({ filesystem: "none", exec: true });
  });

  it("reports exec denial from tool policy", () => {
    expect(readDeliveryAgentAccess({ agents: { entries: { reviewer: { tools: { deny: ["exec"] } } } } }, "reviewer"))
      .toEqual({ filesystem: "write", exec: false });
    expect(readDeliveryAgentAccess({ agents: { entries: { reviewer: { tools: { allow: ["read"] } } } } }, "reviewer"))
      .toEqual({ filesystem: "write", exec: false });
  });
});

describe("preflightPhaseAgent", () => {
  it("accepts read access for review and write access for integration", () => {
    expect(preflightPhaseAgent({ phase: "review", agentId: "reviewer", path: PATH, access: READ_ONLY }))
      .toEqual({ ok: true });
    expect(preflightPhaseAgent({ phase: "integration", agentId: "integrator", path: PATH, access: FULL_ACCESS }))
      .toEqual({ ok: true });
  });

  it("rejects an agent with no filesystem access and names the path", () => {
    const result = preflightPhaseAgent({
      phase: "review",
      agentId: "reviewer",
      path: PATH,
      access: { filesystem: "none", exec: true },
    });
    expect(result).toMatchObject({
      ok: false,
      problems: [{ code: "agent_access_denied", agentId: "reviewer", phase: "review", path: PATH }],
    });
  });

  it("rejects a read-only integration agent", () => {
    const result = preflightPhaseAgent({ phase: "integration", agentId: "integrator", path: PATH, access: READ_ONLY });
    expect(result).toMatchObject({
      ok: false,
      problems: [{ code: "agent_not_writable", agentId: "integrator", phase: "integration", path: PATH }],
    });
  });

  it("rejects a phase that cannot run git or tests", () => {
    const result = preflightPhaseAgent({
      phase: "review",
      agentId: "reviewer",
      path: PATH,
      access: { filesystem: "read", exec: false },
    });
    expect(result).toMatchObject({
      ok: false,
      problems: [{ code: "agent_access_denied", agentId: "reviewer", phase: "review", path: PATH }],
    });
  });

  it("reports an unknown agent before capability problems", () => {
    const result = preflightPhaseAgent({
      phase: "review",
      agentId: "removed",
      path: PATH,
      access: NO_FILESYSTEM,
      roster: ["reviewer"],
    });
    expect(result).toMatchObject({
      ok: false,
      problems: [{ code: "agent_unknown", agentId: "removed" }],
    });
  });
});

describe("preflightResolvedPhaseAgent", () => {
  it("resolves the store agent and exposes the source with capability problems", () => {
    const result = preflightResolvedPhaseAgent({
      policy: policy({ integrationAgent: "integrator" }),
      phase: "integration",
      assignee: "programador",
      roster: ["programador", "integrator"],
      path: PATH,
      access: READ_ONLY,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.resolution).toMatchObject({ ok: true, agentId: "integrator", source: "store" });
    expect(result.problems.map((problem) => problem.code)).toEqual(["agent_not_writable"]);
  });

  it("returns the resolution problem as a preflight problem", () => {
    const result = preflightResolvedPhaseAgent({
      policy: policy({ reviewAgent: "removed" }),
      phase: "review",
      assignee: "programador",
      roster: ["programador"],
      path: PATH,
      access: FULL_ACCESS,
    });
    expect(result).toMatchObject({
      ok: false,
      problems: [{ code: "agent_unknown", agentId: "removed" }],
    });
  });

  it("formats problems for a settings-save advisory", () => {
    const access = preflightPhaseAgent({ phase: "review", agentId: "reviewer", path: PATH, access: NO_FILESYSTEM });
    expect(access.ok).toBe(false);
    if (access.ok) return;
    expect(formatDeliveryAgentProblems(access.problems)).toContain(PATH);
  });
});
