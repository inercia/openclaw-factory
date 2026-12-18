import { expect, it, vi } from "vitest";
import {
  ticketLinkOfRow,
  compatibleTicketLinkOfRow,
  combinedLinkedRunState,
  isInterruptedSession,
  launchLinkedSession,
  linkKey,
  linkedRunState,
  linkedStateOfRow,
  readLinkedSessionScan,
  readLinkedSessions,
  type TicketSessionLink,
} from "./session-link.ts";

function row(overrides: Record<string, unknown> = {}) {
  return {
    key: "agent:writer:one",
    agentId: "writer",
    ...overrides,
  };
}

function extension(value: unknown) {
  return {
    pluginExtensions: [{ pluginId: "factory", namespace: "ticket", value }],
  };
}

const link: TicketSessionLink = {
  schemaVersion: 1,
  workspaceId: "alpha",
  ticketId: "ob-1",
  launchSource: "manual",
  startedAt: "2026-11-18T10:00:00Z",
};

it("reads the ticket link out of the row projection", () => {
  expect(ticketLinkOfRow(row(extension(link)))).toEqual(link);
  // A different namespace or plugin is not ours.
  expect(
    ticketLinkOfRow(row({ pluginExtensions: [{ pluginId: "other", namespace: "ticket", value: link }] })),
  ).toBeNull();
  expect(
    ticketLinkOfRow(row({ pluginExtensions: [{ pluginId: "factory", namespace: "notes", value: link }] })),
  ).toBeNull();
});

it("preserves bounded primary replacement provenance", () => {
  const replacement = {
    ...link,
    replacesSessionKey: "agent:writer:factory:old",
    replacementReason: "retained session is missing",
  };
  expect(ticketLinkOfRow(row(extension(replacement)))).toEqual(replacement);
  expect(ticketLinkOfRow(row(extension({ ...replacement, role: "reviewer" })))).toBeNull();
  expect(ticketLinkOfRow(row(extension({
    ...link,
    role: "integrator",
    replacementReason: "retained session is missing",
  })))).toBeNull();
  expect(ticketLinkOfRow(row(extension({ ...replacement, replacementReason: "x".repeat(1001) })))).toBeNull();
});

it("normalizes only historical additive-role replacement metadata", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const historical = {
    ...link,
    workspaceId: "compatibility",
    ticketId: "ob-legacy-additive-browser",
    role: "reviewer" as const,
    replacesSessionKey: "agent:writer:factory:old",
    replacementReason: "retained primary is missing",
  };
  expect(compatibleTicketLinkOfRow(row(extension(historical)))).toEqual({
    link: {
      ...link,
      workspaceId: "compatibility",
      ticketId: "ob-legacy-additive-browser",
      role: "reviewer",
    },
    diagnostic: {
      code: "additive_role_replacement_metadata_ignored",
      workspaceId: "compatibility",
      ticketId: "ob-legacy-additive-browser",
      role: "reviewer",
    },
  });
  expect(ticketLinkOfRow(row(extension(historical)))).toBeNull();
  expect(historical.replacesSessionKey).toBe("agent:writer:factory:old");
  expect(warn).toHaveBeenCalledTimes(1);
  warn.mockRestore();
});

it("classifies full, compact and malformed session rows with one rule", () => {
  // Full Gateway rows omit pluginExtensions when no extension was stored.
  expect(linkedStateOfRow(row())).toEqual({ status: "absent" });
  expect(linkedStateOfRow(row({ rowMode: "compact" }))).toEqual({ status: "unknown" });
  expect(linkedStateOfRow(row({ pluginExtensions: [] }))).toEqual({ status: "absent" });
  expect(linkedStateOfRow(row(extension({ ...link, schemaVersion: 99 })))).toEqual({
    status: "unknown",
  });
  expect(linkedStateOfRow(row(extension(link)))).toEqual({ status: "linked", link });
});

it("rejects a link that this build cannot act on", () => {
  expect(ticketLinkOfRow(row(extension({ ...link, schemaVersion: 99 })))).toBeNull();
  expect(ticketLinkOfRow(row(extension({ ...link, ticketId: "" })))).toBeNull();
  expect(ticketLinkOfRow(row(extension({ ...link, launchSource: "guess" })))).toBeNull();
});

it("round-trips no-checkout links and rejects a repository on that mode", () => {
  const noCheckout = { ...link, schedulerMode: "no-checkout" as const };
  expect(ticketLinkOfRow(row(extension(noCheckout)))).toEqual(noCheckout);
  expect(ticketLinkOfRow(row(extension({ ...noCheckout, repository: "/srv/repo" })))).toBeNull();
});

it("indexes links by workspace and ticket, across pages", async () => {
  const request = vi.fn(async (method: string, params?: unknown) => {
    expect(method).toBe("sessions.list");
    const offset = (params as { offset?: number }).offset ?? 0;
    if (offset === 0) {
      return {
        sessions: [row({ key: "s1", ...extension(link) }), row({ key: "compact" })],
        hasMore: true,
        nextOffset: 2,
      };
    }
    return {
      sessions: [
        row({ key: "s2", ...extension({ ...link, workspaceId: "beta", ticketId: "ob-1" }) }),
        row({ key: "s3", ...extension({ ...link, ticketId: "ob-2" }) }),
      ],
      hasMore: false,
    };
  });
  const links = await readLinkedSessions({ request });
  expect([...links.keys()].sort()).toEqual(
    [linkKey("alpha", "ob-1"), linkKey("alpha", "ob-2"), linkKey("beta", "ob-1")].sort(),
  );
  // The same ticket id in two stores stays two links.
  expect(links.get(linkKey("beta", "ob-1"))?.link.workspaceId).toBe("beta");
});

it("keeps an integrator role link separate from the primary link", async () => {
  const request = vi.fn(async () => ({
    sessions: [
      row({ key: "primary", ...extension({ ...link, role: "primary" }) }),
      row({ key: "integrator", ...extension({ ...link, role: "integrator" }) }),
    ],
  }));
  const links = await readLinkedSessions({ request });
  expect(links.get(linkKey("alpha", "ob-1"))?.key).toBe("primary");
  expect(links.get(linkKey("alpha", "ob-1", "integrator"))?.key).toBe("integrator");
  expect(ticketLinkOfRow(row(extension({ ...link, role: "integrator" })))?.role).toBe("integrator");
  expect(ticketLinkOfRow(row(extension({ ...link, role: "bystander" })))).toBeNull();
});

it("stops on a listing that never advances", async () => {
  const request = vi.fn(async () => ({ sessions: [row()], hasMore: true, nextOffset: 0 }));
  await expect(readLinkedSessions({ request })).rejects.toThrow("Incomplete session listing");
  expect(request).toHaveBeenCalledOnce();
});

it("scans every page and reports rows whose link state is unknown", async () => {
  const request = vi.fn(async (_method: string, params?: unknown) => {
    const offset = (params as { offset?: number }).offset ?? 0;
    if (offset === 0) {
      return {
        sessions: [
          row({ key: "s1", lifecycleRevision: "rev-1", ...extension(link) }),
          // A compact row omits pluginExtensions by contract.
          row({ key: "compact", rowMode: "compact" }),
          // A full row without the extension carries no link.
          row({ key: "unlinked" }),
          row({ key: "invalid", ...extension({ ...link, ticketId: "" }) }),
        ],
        hasMore: true,
        nextOffset: 4,
      };
    }
    return {
      sessions: [row({ key: "s2", ...extension({ ...link, ticketId: "ob-2" }) })],
      hasMore: false,
    };
  });

  const scan = await readLinkedSessionScan({ request });
  expect(scan.linked.map((entry) => entry.key)).toEqual(["s1", "s2"]);
  expect(scan.linked[0]?.lifecycleRevision).toBe("rev-1");
  expect(scan.unknownRows).toEqual([
    { key: "compact", reason: "compact" },
    { key: "invalid", reason: "invalid-link" },
  ]);
});

it("indexes a historical malformed additive-role link after strict normalization", async () => {
  const request = vi.fn(async () => ({
    sessions: [row({
      key: "integrator",
      ...extension({
        ...link,
        workspaceId: "compatibility-scan",
        ticketId: "ob-legacy-additive-scan",
        role: "integrator",
        replacesSessionKey: "agent:writer:factory:old",
        replacementReason: "retained primary is missing",
      }),
    })],
  }));
  const scan = await readLinkedSessionScan({ request });
  expect(scan.unknownRows).toEqual([]);
  expect(scan.linked).toEqual([
    expect.objectContaining({
      key: "integrator",
      link: expect.objectContaining({ role: "integrator" }),
    }),
  ]);
  expect(scan.linked[0]?.link).not.toHaveProperty("replacesSessionKey");
  expect(scan.linked[0]?.link).not.toHaveProperty("replacementReason");
});

it("reports a link without a key instead of dropping it", async () => {
  const request = vi.fn(async () => ({
    sessions: [{ ...extension(link) }],
    hasMore: false,
  }));
  const scan = await readLinkedSessionScan({ request });
  expect(scan.linked).toEqual([]);
  expect(scan.unknownRows).toEqual([{ reason: "missing-key" }]);
});

it("creates idle, links, then prompts", async () => {
  const calls: { method: string; params: unknown }[] = [];
  const request = vi.fn(async (method: string, params?: unknown) => {
    calls.push({ method, params });
    if (method === "sessions.create") return { sessionKey: "agent:writer:new" };
    return { ok: true };
  });
  const result = await launchLinkedSession(
    { request },
    { agentId: "writer", label: "ob-1 · Ticket", message: "work", link },
  );
  expect(result.sessionKey).toBe("agent:writer:new");
  expect(calls.map((entry) => entry.method)).toEqual([
    "sessions.create",
    "sessions.pluginPatch",
    "chat.send",
  ]);
  expect(calls[0].params as Record<string, unknown>).not.toHaveProperty("message");
  expect(calls[1].params).toMatchObject({ key: "agent:writer:new", value: link });
  expect(calls[2].params).toMatchObject({ sessionKey: "agent:writer:new", deliver: false });
});

it("creates a child session with the exact selected implementation parent", async () => {
  const request = vi.fn(async (method: string, params?: unknown) => {
    if (method === "sessions.create") return { sessionKey: "agent:writer:integrator" };
    return { ok: true };
  });
  await launchLinkedSession({ request }, {
    agentId: "writer",
    label: "ob-1 · Ticket · integrate",
    message: "integrate",
    link: { ...link, role: "integrator" },
    parentSessionKey: "agent:implementer:primary",
  });
  expect(request).toHaveBeenCalledWith("sessions.create", expect.objectContaining({
    agentId: "writer",
    parentSessionKey: "agent:implementer:primary",
  }));
});

it("creates managed worktrees from the resolved source repository", async () => {
  const request = vi.fn(async () => ({ sessionKey: "agent:writer:new" }));
  await launchLinkedSession(
    { request },
    {
      agentId: "writer",
      label: "ob-1 · Ticket",
      message: "work",
      link,
      workdir: "/srv/project",
      worktree: { name: "ticket-ob-1", baseRef: "main" },
    },
  );
  expect(request.mock.calls[0]).toEqual([
    "sessions.create",
    {
      agentId: "writer",
      label: "ob-1 · Ticket",
      cwd: "/srv/project",
      worktree: true,
      worktreeName: "ticket-ob-1",
      worktreeBaseRef: "main",
    },
  ]);
});

it("never sends the prompt when the link fails", async () => {
  const request = vi.fn(async (method: string) => {
    if (method === "sessions.create") return { sessionKey: "agent:writer:new" };
    if (method === "sessions.pluginPatch") throw new Error("unknown plugin session extension");
    return { ok: true };
  });
  await expect(
    launchLinkedSession({ request }, { agentId: "writer", label: "l", message: "m", link }),
  ).rejects.toMatchObject({ code: "LINK_FAILED", stage: "link", sessionKey: "agent:writer:new" });
  expect(request.mock.calls.some(([method]) => method === "chat.send")).toBe(false);
});

it("reuses a provided session instead of creating another", async () => {
  const methods: string[] = [];
  const request = vi.fn(async (method: string) => {
    methods.push(method);
    return { ok: true };
  });
  await launchLinkedSession(
    { request },
    { agentId: "writer", label: "l", message: "m", link, sessionKey: "agent:writer:kept" },
  );
  expect(methods).toEqual(["sessions.pluginPatch", "chat.send"]);
  expect(request.mock.calls[0][1]).toMatchObject({ key: "agent:writer:kept" });
});

it("reports a send failure with the linked session so a retry can finish it", async () => {
  const request = vi.fn(async (method: string) => {
    if (method === "sessions.create") return { sessionKey: "agent:writer:new" };
    if (method === "chat.send") throw new Error("run rejected");
    return { ok: true };
  });
  await expect(
    launchLinkedSession({ request }, { agentId: "writer", label: "l", message: "m", link }),
  ).rejects.toMatchObject({ code: "MESSAGE_FAILED", stage: "send", sessionKey: "agent:writer:new" });
});


it("preserves interruption evidence through the session scan", async () => {
  const links = await readLinkedSessions({ request: async () => ({ sessions: [row({
    ...extension(link), archived: true, status: "killed", abortedLastRun: true,
  })] }) });
  expect(links.get(linkKey("alpha", "ob-1"))).toMatchObject({ archived: true, abortedLastRun: true });
});

it("projects child-agent activity and normalizes it with direct work", async () => {
  const links = await readLinkedSessions({ request: async () => ({ sessions: [row({
    ...extension(link),
    hasActiveRun: false,
    hasActiveSubagentRun: true,
    status: "done",
  })] }) });
  const session = links.get(linkKey("alpha", "ob-1"));
  expect(session).toMatchObject({ hasActiveRun: false, hasActiveSubagentRun: true });
  expect(linkedRunState(session!)).toBe("active");
});

it("combines ticket role activity deterministically with active taking precedence", () => {
  const rows = [
    { hasActiveRun: undefined, status: undefined },
    { hasActiveRun: false, hasActiveSubagentRun: false, status: "done" },
    { hasActiveRun: false, hasActiveSubagentRun: true, status: "idle" },
  ];
  expect(combinedLinkedRunState(rows)).toBe("active");
  expect(combinedLinkedRunState([...rows].reverse())).toBe("active");
  expect(combinedLinkedRunState(rows.slice(0, 2))).toBe("unknown");
  expect(combinedLinkedRunState(rows.slice(1, 2))).toBe("quiet");
});

it("treats an explicitly completed session as resumable without an active-run flag", () => {
  expect(linkedRunState({ status: "done" })).toBe("quiet");
  expect(linkedRunState({ status: "completed" })).toBe("quiet");
});

it.each([
  [{ status: "killed" }, true],
  [{ abortedLastRun: true }, true],
  [{ status: "failed" }, false],
  [{ status: "timeout" }, false],
  [{ status: "done" }, false],
  [{ archived: true }, false],
  [{ hasActiveRun: true, abortedLastRun: true }, false],
  [{ hasActiveSubagentRun: true, abortedLastRun: true }, false],
  [{ status: "queued", abortedLastRun: true }, false],
])("classifies explicit interruption without treating idle or failure as cancellation: %j", (state, expected) => {
  expect(isInterruptedSession({ key: "agent:writer:one", link, ...state })).toBe(expected);
});
