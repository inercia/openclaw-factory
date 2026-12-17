import { describe, expect, it, vi } from "vitest";

import {
  fetchTicketBody,
  fetchTicketChildren,
  fetchTicketComments,
  fetchTicketRow,
  keepKnownChildren,
  readTicketComments,
  sameTicketBody,
  sameTicketChildren,
  sameTicketComments,
  ticketCommentsReadKey,
  ticketCommentsVersion,
} from "./body.ts";

function client(issue: unknown) {
  return { request: vi.fn(async () => issue) };
}

describe("ticket body", () => {
  it("reads the description, acceptance criteria and relations", async () => {
    const request = client({
      issue: {
        id: "ob-1",
        description: "Body text",
        acceptanceCriteria: "Acceptance text",
        notes: "Stored notes",
        related: [
          { id: "ob-0", title: "Parent", dependencyType: "parent-child" },
          { id: "ob-2", title: "Blocker", dependencyType: "blocks" },
          { id: "ob-3", title: "Legacy" },
          { id: "ob-4", title: "Odd kind", dependencyType: 7 },
          { id: "bad" },
          { id: 7, title: "nope" },
        ],
      },
    });
    const body = await fetchTicketBody(request, "ob-1");
    expect(request.request).toHaveBeenCalledWith("factory.cards.get", { issueId: "ob-1" });
    expect(body).toMatchObject({
      description: "Body text",
      acceptanceCriteria: "Acceptance text",
      notes: "Stored notes",
      related: [
        { id: "ob-0", title: "Parent", dependencyType: "parent-child" },
        { id: "ob-2", title: "Blocker", dependencyType: "blocks" },
        { id: "ob-3", title: "Legacy" },
        { id: "ob-4", title: "Odd kind" },
      ],
    });
  });

  it("omits empty fields instead of inventing them", async () => {
    const body = await fetchTicketBody(client({ issue: { id: "ob-1" } }), "ob-1");
    expect(body).toEqual({ related: [] });
  });

  it("reads an epic's children and keeps malformed rows out", async () => {
    const body = await fetchTicketChildren(
      client({
        children: [
            { id: "ob-1.1", title: "Child", status: "in_progress", issueType: "bug", priority: 1 },
            // The data layer keeps the raw state: naming it is the adapter's job.
            { id: "ob-1.2", title: "Unknown state", status: "weird", issueType: "task", priority: 2 },
            { id: "ob-1.3", title: "Bad priority", status: "open", issueType: "task", priority: 9 },
          { id: 7, title: "nope", status: "open", issueType: "task", priority: 2 },
        ],
      }),
      "ob-1",
    );
    expect(body.children).toEqual([
      { id: "ob-1.1", title: "Child", status: "in_progress", issueType: "bug", priority: 1 },
      { id: "ob-1.2", title: "Unknown state", status: "weird", issueType: "task", priority: 2 },
    ]);
  });

  it("reads comments separately and keeps a failed read visible", async () => {
    const request = client({
      comments: [
        { id: "c1", text: "hello", createdAt: "2026-01-01T00:00:00Z", author: "ana" },
        { id: "bad" },
      ],
    });
    const comments = await fetchTicketComments(request, "ob-1");
    expect(request.request).toHaveBeenCalledWith("factory.cards.comments", { issueId: "ob-1" });
    expect(comments.comments).toEqual([
      { id: "c1", text: "hello", createdAt: "2026-01-01T00:00:00Z", author: "ana" },
    ]);

    const failed = await fetchTicketComments(
      client({ comments: [], commentsError: { code: "command_failed" } }),
      "ob-1",
    );
    expect(failed.comments).toEqual([]);
    expect(failed.commentsError).toEqual({ code: "command_failed" });
  });

  it("rejects a payload that is not an issue envelope", async () => {
    await expect(fetchTicketBody(client(undefined), "ob-1")).rejects.toMatchObject({
      code: "INVALID_OUTPUT",
    });
    await expect(fetchTicketBody(client({}), "ob-1")).rejects.toMatchObject({
      code: "INVALID_OUTPUT",
    });
  });

  it("keeps hostile text as text", async () => {
    const payload = '<img src=x onerror="alert(1)">';
    const body = await fetchTicketBody(
      client({ issue: { description: payload, acceptanceCriteria: payload, related: [] } }),
      "ob-1",
    );
    expect(body.description).toBe(payload);
    expect(body.acceptanceCriteria).toBe(payload);
  });
});

describe("single ticket read", () => {
  const issue = {
    id: "ob-9",
    title: "Linked ticket",
    issueType: "bug",
    status: "in_progress",
    priority: 1,
    labels: ["area:ui", 7],
    assignee: "programador",
    parentId: "ob-0",
    dependencyCount: 2,
    dependentCount: 1,
    commentCount: 3,
    createdAt: "2026-11-16T10:00:00Z",
    updatedAt: "2026-11-17T10:00:00Z",
  };

  it("reads a ticket by id with the fields the board read guarantees", async () => {
    const request = client({ issue });
    const row = await fetchTicketRow(request, "ob-9");
    expect(request.request).toHaveBeenCalledWith("factory.cards.get", { issueId: "ob-9" });
    expect(row).toEqual({
      id: "ob-9",
      title: "Linked ticket",
      issueType: "bug",
      status: "in_progress",
      priority: 1,
      labels: ["area:ui"],
      assignee: "programador",
      parentId: "ob-0",
      dependencyCount: 2,
      dependentCount: 1,
      commentCount: 3,
      createdAt: "2026-11-16T10:00:00Z",
      updatedAt: "2026-11-17T10:00:00Z",
    });
  });

  it("retains the primary repository and both supported checkout modes", async () => {
    const managed = await fetchTicketRow(client({ issue: {
      ...issue,
      repository: "/srv/project",
      worktreeMode: "managed",
    } }), "ob-9");
    expect(managed).toMatchObject({ repository: "/srv/project", worktreeMode: "managed" });

    const direct = await fetchTicketRow(client({ issue: {
      ...issue,
      repository: "/srv/project",
      worktreeMode: "none",
    } }), "ob-9");
    expect(direct).toMatchObject({ repository: "/srv/project", worktreeMode: "none" });
  });

  it("refuses a row it cannot place instead of filling in the gaps", async () => {
    // Every one of these would otherwise reach the board with an invented status,
    // priority or title.
    const broken = [
      undefined,
      {},
      { ...issue, id: "" },
      { ...issue, title: "   " },
      { ...issue, status: 42 },
      { ...issue, priority: 9 },
      { ...issue, priority: "1" },
      { ...issue, priority: 1.5 },
      { ...issue, id: 7 },
    ];
    for (const candidate of broken) {
      await expect(fetchTicketRow(client({ issue: candidate }), "ob-9")).rejects.toMatchObject({
        code: "INVALID_OUTPUT",
      });
    }
  });

  it("keeps a failed breakdown distinguishable from an epic without children", async () => {
    const failed = await fetchTicketChildren(
      client({ childrenError: { code: "command_failed", message: "refused" } }),
      "ob-1",
    );
    expect(failed.children).toEqual([]);
    expect(failed.childrenError).toEqual({ code: "command_failed", message: "refused" });

    const empty = await fetchTicketChildren(client({ children: [] }), "ob-1");
    expect(empty.childrenError).toBeUndefined();

    // A marker without a code cannot say anything, so it is dropped.
    const junk = await fetchTicketChildren(
      client({ childrenError: { message: "no code" } }),
      "ob-1",
    );
    expect(junk.childrenError).toBeUndefined();
  });
});

describe("ticket body equality", () => {
  const body = {
    description: "text",
    acceptanceCriteria: "done when",
    notes: "stored note",
    related: [{ id: "ob-0", title: "Parent" }],
  };

  it("treats a re-read of the same content as the same body", () => {
    // Two reads produce different objects; the drawer must not re-render for it.
    expect(sameTicketBody(body, JSON.parse(JSON.stringify(body)))).toBe(true);
    expect(sameTicketBody(undefined, undefined)).toBe(true);
  });

  it("notices every field a reader could see change", () => {
    const variant = (patch: Record<string, unknown>) => ({ ...body, ...patch });
    expect(sameTicketBody(body, variant({ description: "other" }))).toBe(false);
    expect(sameTicketBody(body, variant({ acceptanceCriteria: "other" }))).toBe(false);
    expect(sameTicketBody(body, variant({ notes: "other" }))).toBe(false);
    expect(sameTicketBody(body, variant({ related: [] }))).toBe(false);
    // A kind change alters the icon and tooltip, so it is a visible change.
    expect(
      sameTicketBody(
        body,
        variant({ related: [{ id: "ob-0", title: "Parent", dependencyType: "blocks" }] }),
      ),
    ).toBe(false);
  });

  it("compares comments and children as their own parts", () => {
    const comments = {
      comments: [{ id: "c1", text: "hi", createdAt: "2026-01-01T00:00:00Z", author: "ana" }],
    };
    expect(sameTicketComments(comments, JSON.parse(JSON.stringify(comments)))).toBe(true);
    expect(sameTicketComments(comments, { comments: [] })).toBe(false);
    expect(sameTicketComments(comments, { ...comments, commentsError: { code: "x" } })).toBe(false);

    const children = {
      children: [
        { id: "ob-1", title: "Child", status: "open" as const, issueType: "task", priority: 2 },
      ],
    };
    expect(sameTicketChildren(children, JSON.parse(JSON.stringify(children)))).toBe(true);
    expect(
      sameTicketChildren(children, { children: [{ ...children.children[0], status: "closed" }] }),
    ).toBe(false);
    expect(sameTicketChildren(children, { ...children, childrenError: { code: "x" } })).toBe(false);
  });

  it("is false when only one side exists", () => {
    expect(sameTicketBody(body, undefined)).toBe(false);
    expect(sameTicketBody(undefined, body)).toBe(false);
  });
});

describe("shared comments read", () => {
  it("shares one store read per ticket version", async () => {
    const request = client({ comments: [{ id: "c1", text: "hi", createdAt: "2026-01-01T00:00:00Z" }] });
    const first = readTicketComments(request, "ob-1", "5:1#0");
    const second = readTicketComments(request, "ob-1", "5:1#0");
    expect(second).toBe(first);
    await first;
    expect(request.request).toHaveBeenCalledTimes(1);

    await readTicketComments(request, "ob-1", "6:2#0");
    expect(request.request).toHaveBeenCalledTimes(2);
    // The new version is now the cached one.
    await readTicketComments(request, "ob-1", "6:2#0");
    expect(request.request).toHaveBeenCalledTimes(2);
  });

  it("does not cache a failed read", async () => {
    let attempts = 0;
    const request = {
      request: vi.fn(async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("busy");
        return { comments: [] };
      }),
    };
    await expect(readTicketComments(request, "ob-1", "5:1#0")).rejects.toThrow("busy");
    await readTicketComments(request, "ob-1", "5:1#0");
    expect(attempts).toBe(2);
  });

  it("isolates colliding ticket ids and versions by active store", async () => {
    let workspaceId = "alpha";
    const request = {
      workspaceId: () => workspaceId,
      request: vi.fn(async () => ({
        comments: [{
          id: "same-comment-id",
          text: `${workspaceId} comment`,
          createdAt: "2026-01-01T00:00:00Z",
        }],
      })),
    };

    const alpha = await readTicketComments(request, "shared-1", "5:1#0");
    workspaceId = "beta";
    const beta = await readTicketComments(request, "shared-1", "5:1#0");
    workspaceId = "alpha";
    const alphaAgain = await readTicketComments(request, "shared-1", "5:1#0");

    expect(alpha.comments[0]?.text).toBe("alpha comment");
    expect(beta.comments[0]?.text).toBe("beta comment");
    expect(alphaAgain).toBe(alpha);
    expect(request.request).toHaveBeenCalledTimes(2);
  });

  it("derives the version and reload key from the snapshot card", () => {
    expect(ticketCommentsVersion({ updatedAt: 5 })).toBe("5:");
    expect(ticketCommentsVersion({ updatedAt: 5, metadata: { tickets: { commentCount: 3 } } })).toBe("5:3");
    expect(
      ticketCommentsReadKey({ updatedAt: 5, metadata: { tickets: { commentCount: 3 } } }, 2),
    ).toBe("5:3#2");
  });
});

describe("children kept across a failed re-read", () => {
  const child = { id: "ob-1.1", title: "Child", status: "open", issueType: "task", priority: 2 };
  const withRows = { children: [child] };
  const failed = { children: [], childrenError: { code: "command_failed" } };

  it("keeps the rows a failed read could not return", () => {
    const merged = keepKnownChildren(withRows, failed);
    expect(merged.children).toEqual([child]);
    // The error still reaches the drawer, so the failure is visible.
    expect(merged.childrenError).toEqual({ code: "command_failed" });
  });

  it("takes a successful read as it comes", () => {
    expect(keepKnownChildren(withRows, { children: [] }).children).toEqual([]);
    expect(keepKnownChildren(undefined, failed).children).toEqual([]);
    // A read that answers with rows and a marker is the server's word: keep both.
    const both = keepKnownChildren(withRows, { ...failed, children: [child] });
    expect(both.children).toEqual([child]);
  });
});
