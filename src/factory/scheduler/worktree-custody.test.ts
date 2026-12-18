import { describe, expect, it, vi } from "vitest";
import { readDeliveryEvidenceMetadata } from "../delivery/delivery-evidence.ts";
import {
  custodyEvidenceFor,
  planCustody,
  reconcileTicketCustody,
  type CustodyFacts,
  type CustodyPorts,
} from "./worktree-custody.ts";

const root = "/disposable/repo";
const key = "agent:programador:factory:fixture";
const session = { sessionKey: key, agentId: "programador", linkedAt: "2026-01-01T00:00:00Z" };
const live = {
  id: "fixture", name: "ob-1", repoRoot: root, path: "/disposable/ob-1",
  branch: "openclaw/ob-1", ownerKind: "session", ownerId: key,
};
const removed = { ...live, removedAt: 1, snapshotRef: "refs/openclaw/snapshots/fixture" };
const facts: CustodyFacts = {
  ticketId: "ob-1", status: "in_progress", repositoryRoot: root,
  session, metadata: { worktreeMode: "managed" }, inventory: [live],
};

describe("primary worktree custody", () => {
  it("skips custody for repository-less no-checkout work without adopting a checkout", () => {
    expect(planCustody({
      ...facts,
      repositoryRoot: undefined,
      metadata: { "factory.integration": "none" },
    })).toMatchObject({ action: "skip", reason: expect.stringContaining("no code custody") });
  });

  it("records retained implementation worktree facts with a first primary binding", () => {
    const result = custodyEvidenceFor({
      current: { status: "absent" },
      repositoryRoot: root,
      repositoryId: "github.com/inercia/openclaw-factory",
      targetBranch: "main",
      session,
      linkedAt: session.linkedAt,
      worktree: { path: live.path, branch: live.branch },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const parsed = readDeliveryEvidenceMetadata({ openclawDelivery: result.evidence });
    expect(parsed.status).toBe("valid");
    if (parsed.status !== "valid") return;
    expect(parsed.evidence.worktree).toEqual({
      path: live.path,
      branch: live.branch,
      verifiedAt: session.linkedAt,
    });
  });

  it("refuses missing snapshots, foreign owners, mismatched branches and ambiguous registrations", () => {
    for (const inventory of [
      [{ ...removed, snapshotRef: undefined }],
      [{ ...removed, ownerId: "agent:other:factory:foreign" }],
      [{ ...removed, branch: "openclaw/other" }],
      [live, { ...removed, id: "duplicate" }],
    ]) {
      expect(planCustody({ ...facts, inventory }).action).toBe("unverified");
    }
    expect(planCustody({ ...facts, status: "closed", inventory: [removed] }).action).toBe("skip");
  });

  it("restores an archived primary and persists custody that no longer needs its session row", async () => {
    const verifyWorktree = vi.fn(async () => {});
    const restoreWorktree = vi.fn(async () => ({ restored: true }));
    const writeCustody = vi.fn<CustodyPorts["writeCustody"]>(async () => ({ ok: true }));
    const ports: CustodyPorts = {
      restoreWorktree, verifyWorktree, writeCustody,
      readInventory: async () => [live],
      repositoryIdentity: async () => "github.com/inercia/openclaw-factory",
      resolveTargetBranch: () => "main",
    };
    const ticket = { id: "ob-1", status: "in_progress", assignee: "programador", metadata: facts.metadata };
    const first = await reconcileTicketCustody({
      ticket, repositoryRoot: root, session: { ...session, archived: true }, inventory: [removed], ports,
    });
    expect(first).toMatchObject({ state: "verified", restored: true, record: { verifiedWorktree: live.path } });
    expect(restoreWorktree).toHaveBeenCalledExactlyOnceWith(removed);
    expect(verifyWorktree).toHaveBeenCalledExactlyOnceWith(live);
    const write = writeCustody.mock.calls[0]![0];
    expect(write).toMatchObject({ expectedStatus: "in_progress", expectedAssignee: "programador" });
    const metadata = { openclawDelivery: write.evidence };
    const second = await reconcileTicketCustody({ ticket: { ...ticket, metadata }, repositoryRoot: root, ports });
    expect(second).toMatchObject({ state: "verified", restored: false, record: { session: { sessionKey: key } } });
    expect(writeCustody).toHaveBeenCalledTimes(1);
    expect(planCustody({ ...facts, metadata, inventory: [{ ...removed, ownerId: "other" }] }).action)
      .toBe("unverified");
  });
});
