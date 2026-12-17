import { describe, expect, it } from "vitest";

import {
  FACTORY_WORKFLOW_GUIDANCE,
  isFactoryWorkspace,
  registerFactoryWorkflowGuidance,
  workflowGuidanceFor,
  type FactoryPromptHookHandler,
} from "./workflow-guidance.ts";

const ROOT = "/srv/factory-store";

describe("workflow guidance scope", () => {
  it("covers the store itself and paths inside it", () => {
    expect(isFactoryWorkspace(ROOT, [ROOT])).toBe(true);
    expect(isFactoryWorkspace(`${ROOT}/worktree`, [ROOT])).toBe(true);
    expect(isFactoryWorkspace(`${ROOT}/worktree/`, [ROOT])).toBe(true);
  });

  it("covers an agent workspace that contains the store", () => {
    expect(isFactoryWorkspace("/srv/code/agents/programador", [ROOT])).toBe(false);
    expect(
      isFactoryWorkspace("/srv/code/agents/programador", [
        "/srv/code/agents/programador/openclaw-factory",
      ]),
    ).toBe(true);
  });

  it("leaves unrelated or unknown workspaces alone", () => {
    expect(isFactoryWorkspace("/srv/code/agents/escritor", [ROOT])).toBe(false);
    expect(isFactoryWorkspace("/srv/factory-store-old", [ROOT])).toBe(false);
    expect(isFactoryWorkspace(undefined, [ROOT])).toBe(false);
    expect(isFactoryWorkspace("   ", [ROOT])).toBe(false);
  });
});

describe("workflow guidance content", () => {
  it("points to the skill and repeats only global safety invariants", () => {
    expect(FACTORY_WORKFLOW_GUIDANCE).toContain("`factory` skill");
    expect(FACTORY_WORKFLOW_GUIDANCE).toContain("exact role actor");
    expect(FACTORY_WORKFLOW_GUIDANCE).toContain("server-owned policy");
    expect(FACTORY_WORKFLOW_GUIDANCE).toContain("Preserve assignee and status guards");
    expect(FACTORY_WORKFLOW_GUIDANCE).toContain("never use `--claim`, `--force`");
    expect(FACTORY_WORKFLOW_GUIDANCE).toContain("retained session/worktree");
    expect(FACTORY_WORKFLOW_GUIDANCE).toContain("role separation");
    expect(FACTORY_WORKFLOW_GUIDANCE).toContain("openclawDelivery");
    expect(FACTORY_WORKFLOW_GUIDANCE).not.toContain("PROGRESS: BLOCKED:");
    expect(FACTORY_WORKFLOW_GUIDANCE).not.toContain("PROGRESS: CHECK:");
    expect(FACTORY_WORKFLOW_GUIDANCE).not.toContain("--append-notes");
  });

  it("reminds agents never to adopt another ticket's worktree", () => {
    expect(FACTORY_WORKFLOW_GUIDANCE).toContain("retained session/worktree");
    expect(FACTORY_WORKFLOW_GUIDANCE).toMatch(/never create, replace or adopt/i);
    expect(FACTORY_WORKFLOW_GUIDANCE).toMatch(/another ticket/i);
  });

  it("stays short enough to keep in the cached system prompt", () => {
    expect(FACTORY_WORKFLOW_GUIDANCE.length).toBeLessThan(1000);
  });

  it("returns context only for a relevant turn", () => {
    expect(workflowGuidanceFor({ workspaceDir: "/srv/factory-store/tree" }, [ROOT])).toEqual({
      appendSystemContext: FACTORY_WORKFLOW_GUIDANCE,
    });
    expect(workflowGuidanceFor({ workspaceDir: "/tmp/elsewhere" }, [ROOT])).toBeUndefined();
  });
});

describe("workflow guidance registration", () => {
  it("registers one typed prompt hook and answers per turn", () => {
    const handlers: { hook: string; handler: FactoryPromptHookHandler }[] = [];
    const registered = registerFactoryWorkflowGuidance(
      {
        on: (hook, handler) => {
          handlers.push({ hook, handler });
        },
      },
      [ROOT],
    );

    expect(registered).toBe(true);
    expect(handlers).toHaveLength(1);
    expect(handlers[0]!.hook).toBe("before_prompt_build");
    expect(handlers[0]!.handler({ prompt: "anything" }, { workspaceDir: "/srv/factory-store" })).toEqual({
      appendSystemContext: FACTORY_WORKFLOW_GUIDANCE,
    });
    expect(handlers[0]!.handler({ prompt: "anything" }, { workspaceDir: "/tmp/elsewhere" })).toBeUndefined();
  });

  it("puts a stale-artifact warning ahead of the cached guidance", () => {
    const handlers: FactoryPromptHookHandler[] = [];
    registerFactoryWorkflowGuidance(
      { on: (_hook, handler) => handlers.push(handler) },
      [ROOT],
      () => "FACTORY PLUGIN ARTIFACT IS STALE",
    );

    const result = handlers[0]!({ prompt: "anything" }, { workspaceDir: ROOT });
    expect(result?.appendSystemContext).toMatch(/^FACTORY PLUGIN ARTIFACT IS STALE/);
    expect(result?.appendSystemContext).toContain(FACTORY_WORKFLOW_GUIDANCE);
  });

  it("adds native auto-fix guidance even outside a generic Factory workspace", async () => {
    const handlers: FactoryPromptHookHandler[] = [];
    registerFactoryWorkflowGuidance(
      { on: (_hook, handler) => handlers.push(handler) },
      [ROOT],
      undefined,
      () => true,
      async (ctx) => ctx.trigger === "cron" ? "NATIVE AUTO-FIX GUIDANCE" : undefined,
    );

    await expect(handlers[0]!({ prompt: "native" }, {
      workspaceDir: "/worktrees/published",
      trigger: "cron",
      jobId: "job-1",
      sessionKey: "agent:primary",
    })).resolves.toEqual({ appendSystemContext: "NATIVE AUTO-FIX GUIDANCE" });
    await expect(handlers[0]!({ prompt: "user" }, {
      workspaceDir: "/worktrees/published",
      trigger: "user",
      sessionKey: "agent:primary",
    })).resolves.toBeUndefined();
  });

  it("degrades quietly without hook support or roots", () => {
    expect(registerFactoryWorkflowGuidance({}, [ROOT])).toBe(false);
    const calls: unknown[] = [];
    expect(
      registerFactoryWorkflowGuidance(
        {
          on: (...args: unknown[]) => {
            calls.push(args);
          },
        },
        [],
      ),
    ).toBe(false);
    expect(calls).toHaveLength(0);
  });
});
