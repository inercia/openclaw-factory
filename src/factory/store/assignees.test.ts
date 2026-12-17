import { describe, expect, it } from "vitest";
import { classifyAssignee } from "../../shared/assignees.ts";

describe("free-form assignees", () => {
  it("preserves raw values and classifies only proven run actors for attention", () => {
    for (const raw of ["programador", "Jane Doe", "external-agent-id", "writer-20260101"]) {
      expect(classifyAssignee(raw, ["programador"]).kind).not.toBe("run-actor");
      expect(classifyAssignee(raw, ["programador"]).raw).toBe(raw);
    }
    expect(classifyAssignee("", []).kind).toBe("unassigned");
    expect(classifyAssignee("programador", ["programador"]).kind).toBe("agent");
    expect(classifyAssignee("programador-status-actions-20261118", ["programador"]))
      .toMatchObject({ kind: "run-actor", matches: ["programador"] });
    expect(classifyAssignee("programador-status-actions-20261118", null).kind).toBe("unknown");
  });
  it("reports overlapping prefixes instead of choosing a repair target", () => {
    expect(classifyAssignee("writer-tools-task-20261118", ["writer", "writer-tools"]).matches)
      .toEqual(["writer", "writer-tools"]);
  });
  it("does not reclassify a configured agent whose id resembles a run actor", () => {
    const raw = "writer-task-20261118";
    expect(classifyAssignee(raw, ["writer", raw]).kind).toBe("agent");
  });
});
