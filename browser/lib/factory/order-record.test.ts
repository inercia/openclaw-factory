import { describe, expect, it } from "vitest";

import {
  episodeOf,
  formatOrderIntent,
  formatOrderOutcome,
  formatPromptComment,
  parsePromptCommentLine,
  parsePromptComments,
  parseDispatchLedger,
  updateDispatchLedger,
  summarizePromptComments,
  isOrderOnlyComment,
  latestPending,
  latestReceipt,
  parseOrderComments,
  parseOrderCommentLine,
  isPromptDescriptor,
  promptDisplay,
  summarizePrompts,
  PROMPT_CLASSES,
  type PromptClass,
  type OrderIntent,
} from "./order-record.ts";
import { parseProgressEntries } from "./progress.ts";

const INTENT_ID = "8dd7f0a2-0bf0-4b22-9ad3-ae7d3f95f001";
const NEWER_ID = "ffbc52c3-8ca8-4d7c-9a09-7c7c8449c002";
const TRUSTED_ACTOR = "factory";
const INTENT: OrderIntent = {
  id: INTENT_ID,
  kind: "start",
  phase: "open",
  episode: "open@592818812655222178",
  sessionKey: "agent:programador:main",
  from: "open",
  at: "2026-11-24T10:00:00.000Z",
};

function comment(text: string, overrides: Record<string, unknown> = {}) {
  return {
    id: "comment-1",
    text,
    author: TRUSTED_ACTOR,
    createdAt: INTENT.at,
    ...overrides,
  };
}

function parsed(lines: readonly string[], overrides: Record<string, unknown> = {}) {
  return parseOrderComments([comment(lines.join("\n"), overrides)], TRUSTED_ACTOR);
}

describe("order record grammar", () => {
  it("round-trips pending intent and a sent outcome", () => {
    const intent = formatOrderIntent(INTENT);
    const outcome = formatOrderOutcome({ id: INTENT_ID, state: "sent" });
    const records = parsed([intent, outcome]);

    expect(intent).toBe(
      "PROGRESS: CONTROL: ORDER: id=8dd7f0a2-0bf0-4b22-9ad3-ae7d3f95f001 kind=start phase=open episode=open@592818812655222178 session=agent:programador:main from=open at=2026-11-24T10:00:00.000Z state=pending",
    );
    expect(records).toEqual([
      {
        ...INTENT,
        state: "sent",
        trusted: true,
        author: TRUSTED_ACTOR,
        commentAt: INTENT.at,
      },
    ]);
  });

  it("tolerates extra whitespace and unknown keys", () => {
    const line =
      "  progress : control : order :  id=8dd7f0a2-0bf0-4b22-9ad3-ae7d3f95f001   kind=start phase=open episode=open@r1 session=s1 from=open at=2026-11-24T10:00:00Z future=value state=pending ";
    const [record] = parsed([line]);
    expect(record).toMatchObject({ id: INTENT_ID, state: "pending", episode: "open@r1" });
  });

  it("tolerates leading non-prose noise on order and prompt records", () => {
    expect(parsed([`$${formatOrderIntent(INTENT)}`])).toHaveLength(1);
    expect(parsePromptCommentLine("$PROGRESS: PROMPT: START: user: Start")).toEqual({
      promptClass: "START",
      initiator: "user",
      name: "Start",
    });
  });

  it.each([
    formatOrderIntent(INTENT).replace(" phase=open", ""),
    formatOrderIntent(INTENT).replace(" from=open", ""),
    formatOrderIntent(INTENT).replace(" at=2026-11-24T10:00:00.000Z", ""),
    formatOrderIntent(INTENT).replace("state=pending", "state=queued"),
    `PROGRESS: CONTROL: ORDER: id=${INTENT_ID} state=failed`,
  ])("rejects a malformed line without throwing: %s", (line) => {
    expect(() => parseOrderComments([comment(line)], TRUSTED_ACTOR)).not.toThrow();
    expect(parsed([line])).toEqual([]);
  });

  it("ignores unknown comment prefixes", () => {
    expect(parsed([`PROGRESS: ${formatOrderIntent(INTENT)}`])).toEqual([]);
    expect(parsed([formatOrderIntent(INTENT).replace("CONTROL:", "TRACE:")])).toEqual([]);
  });

  it("keeps the CONTROL namespace out of agent progress", () => {
    const line = formatOrderIntent(INTENT);
    expect(parseProgressEntries(line)).toEqual([]);
    expect(isOrderOnlyComment(`${line}\n  ${formatOrderOutcome({ id: INTENT_ID, state: "sent" })}`)).toBe(
      true,
    );
    expect(isOrderOnlyComment(`${line}\nA human follow-up`)).toBe(false);
  });
});

describe("order record collapse and identity", () => {
  it("does not promote a foreign pending order or outcome to a receipt", () => {
    const intent = formatOrderIntent(INTENT);
    const outcome = formatOrderOutcome({ id: INTENT_ID, state: "sent" });
    const records = parseOrderComments(
      [comment(intent), comment(outcome, { author: "some-agent" })],
      TRUSTED_ACTOR,
    );

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ state: "pending", trusted: true });
    expect(latestReceipt(records, identity())).toBeUndefined();
    expect(latestPending(records, identity())).toBeDefined();
  });

  it("retains foreign-only records as audit data", () => {
    const records = parseOrderComments(
      [comment(formatOrderIntent(INTENT), { author: "other" })],
      TRUSTED_ACTOR,
    );
    expect(records[0]).toMatchObject({ trusted: false, author: "other", state: "pending" });
    expect(latestPending(records, identity())).toBeUndefined();
  });

  it("collapses duplicate ids and makes a sent transition monotonic", () => {
    const intent = formatOrderIntent(INTENT);
    const records = parsed([
      intent,
      intent,
      formatOrderOutcome({ id: INTENT_ID, state: "sent" }),
      formatOrderOutcome({ id: INTENT_ID, state: "sent" }),
    ]);
    expect(records).toHaveLength(1);
    expect(records[0]?.state).toBe("sent");
  });

  it("resolves contradictory outcomes to unknown", () => {
    const [record] = parsed([
      formatOrderIntent(INTENT),
      formatOrderOutcome({ id: INTENT_ID, state: "sent" }),
      formatOrderOutcome({ id: INTENT_ID, state: "failed", reason: "send_failed" }),
    ]);
    expect(record?.state).toBe("unknown");
    expect(latestReceipt([record!], identity())).toBeUndefined();
  });

  it("does not guess between contradictory intents with the same id", () => {
    const [record] = parsed([
      formatOrderIntent(INTENT),
      formatOrderIntent({ ...INTENT, sessionKey: "agent:other:main" }),
    ]);
    expect(record).toMatchObject({ state: "unknown", sessionKey: INTENT.sessionKey });
  });

  it("chooses the newest confirmed receipt by source time and exact identity", () => {
    const older = { ...INTENT, id: INTENT_ID };
    const newer = {
      ...INTENT,
      id: NEWER_ID,
      at: "2026-11-24T11:00:00.000Z",
    };
    const records = parseOrderComments(
      [
        comment(
          [formatOrderIntent(older), formatOrderOutcome({ id: older.id, state: "sent" })].join(
            "\n",
          ),
          { createdAt: older.at },
        ),
        comment(
          [formatOrderIntent(newer), formatOrderOutcome({ id: newer.id, state: "sent" })].join(
            "\n",
          ),
          { id: "newer", createdAt: newer.at },
        ),
      ],
      TRUSTED_ACTOR,
    );
    expect(latestReceipt(records, identity())?.id).toBe(NEWER_ID);
    expect(latestReceipt(records, { ...identity(), sessionKey: "other" })).toBeUndefined();
    expect(latestReceipt(records, { ...identity(), kind: "nudge" })).toBeUndefined();
  });

  it("defines episode identity in one place", () => {
    expect(episodeOf("in_progress", "abc123")).toBe("in_progress@abc123");
    expect(episodeOf("blocked", "abc123")).not.toBe(episodeOf("in_progress", "abc123"));
  });
});

function identity() {
  return { episode: INTENT.episode, kind: INTENT.kind, sessionKey: INTENT.sessionKey };
}

describe("prompt descriptors", () => {
  const prompt = (promptClass: PromptClass, name = "Check in", hash?: string) => ({
    promptClass,
    initiator: "user" as const,
    name,
    ...(hash ? { hash } : {}),
  });
  const intent = (id: string, p?: ReturnType<typeof prompt>): OrderIntent => ({
    ...INTENT,
    id,
    kind: "nudge",
    ...(p ? { prompt: p } : {}),
  });
  const uuid = (n: number) => `8dd7f0a2-0bf0-4b22-9ad3-ae7d3f95f${String(n).padStart(3, "0")}`;

  it.each(PROMPT_CLASSES)("round-trips %s", (cls) => {
    const original = intent(uuid(1), prompt(cls, "Revisión ñ 日本", "abcdef0123456789"));
    const line = formatOrderIntent(original);
    expect(line).not.toContain("Revisión");
    const result = parseOrderCommentLine(line);
    expect(result).toEqual({ kind: "intent", intent: original });
  });

  it.each(PROMPT_CLASSES.flatMap((promptClass) => [
    [promptClass, "user" as const],
    [promptClass, "system" as const],
  ] as const))("formats and parses public %s from %s", (promptClass, initiator) => {
    const descriptor = { ...prompt(promptClass, "Revisión ñ 日本"), initiator };
    const line = formatPromptComment(descriptor);
    expect(line).toBe(`PROGRESS: PROMPT: ${promptClass}: ${initiator}: Revisión ñ 日本`);
    expect(parsePromptCommentLine(line!)).toEqual({
      promptClass,
      initiator,
      name: "Revisión ñ 日本",
    });
  });

  it.each(["missing", "agent", "User", "SYSTEM"])("rejects invalid public initiator %s", (initiator) => {
    expect(formatPromptComment({ promptClass: "START", initiator, name: "Start" })).toBeUndefined();
    expect(parsePromptCommentLine(`PROGRESS: PROMPT: START: ${initiator}: Start`)).toBeUndefined();
  });

  it("rejects malformed public fields and counts only trusted prompt records", () => {
    for (const line of [
      "PROGRESS: PROMPT: START: user",
      "PROGRESS: PROMPT: UNKNOWN: user: Start",
      "PROGRESS: PROMPT: START: user: ",
      `PROGRESS: PROMPT: START: user: ${"x".repeat(49)}`,
      "PROGRESS: PROMPT: START: user: Start: hash=abcdef",
    ]) expect(parsePromptCommentLine(line)).toBeUndefined();
    const records = parsePromptComments([
      comment("PROGRESS: PROMPT: START: user: Start"),
      comment("PROGRESS: PROMPT: NUDGE: system: Continue", { author: "other" }),
      comment("PROGRESS: PROMPT: VERIFY: system: Verify\nextra"),
    ], TRUSTED_ACTOR);
    expect(records.map(({ trusted, initiator }) => ({ trusted, initiator }))).toEqual([
      { trusted: true, initiator: "user" },
      { trusted: false, initiator: "system" },
    ]);
    expect(summarizePromptComments(records).sent).toBe(1);
    expect(summarizePromptComments(records).byInitiator.get("user")).toBe(1);
  });

  it("preserves private identity and ignores invalid ledger data", () => {
    const entry = {
      id: INTENT_ID,
      kind: "start" as const,
      phase: "open",
      episode: "open@r1",
      sessionKey: "agent:main:card-1",
      at: INTENT.at,
      state: "pending" as const,
      prompt: prompt("START"),
    };
    const pending = updateDispatchLedger(undefined, entry);
    expect(parseDispatchLedger(pending)).toEqual([entry]);
    expect(parseDispatchLedger(JSON.stringify(entry))).toEqual([entry]);
    const sent = updateDispatchLedger(pending, { ...entry, state: "sent", acceptedAt: INTENT.at });
    expect(parseDispatchLedger(sent)[0]).toMatchObject({ state: "sent", retries: 0 });
    expect(parseDispatchLedger("{broken")).toEqual([]);
  });

  it("rejects invalid or oversized fields without throwing", () => {
    expect(() => formatOrderIntent(intent(uuid(1), prompt("NUDGE", "x".repeat(49))))).toThrow(TypeError);
    const base = formatOrderIntent(intent(uuid(1), prompt("NUDGE")));
    for (const bad of [
      base.replace("class=NUDGE", "class=BOGUS"),
      base.replace("class=NUDGE ", ""),
      base.replace("name=Check%20in", "name=%E0%A4%A"),
      base.replace("name=Check%20in", `name=${"a".repeat(1000)}`),
      `${base} hash=zz`,
    ]) {
      expect(parseOrderCommentLine(bad)).toBeUndefined();
    }
    expect(isPromptDescriptor({ promptClass: "NUDGE", name: "" })).toBe(false);
  });

  it("keeps legacy records readable with a marked display", () => {
    const records = parsed([formatOrderIntent(intent(uuid(1))), formatOrderOutcome({ id: uuid(1), state: "sent" })]);
    expect(records[0]!.prompt).toBeUndefined();
    expect(records[0]!.state).toBe("sent");
    expect(promptDisplay(records[0]!)).toEqual({ promptClass: "NUDGE", name: "nudge", source: "legacy" });
    expect(summarizePrompts(records).legacy.sent).toBe(1);
    expect(summarizePrompts(records, { promptClass: "NUDGE" }).totals.sent).toBe(0);
  });

  it("counts only trusted accepted sends independently", () => {
    const n = prompt("NUDGE");
    const lines = [
      formatOrderIntent(intent(uuid(1), n)), formatOrderOutcome({ id: uuid(1), state: "sent" }),
      formatOrderOutcome({ id: uuid(1), state: "sent" }), // duplicate outcome
      formatOrderIntent(intent(uuid(2), n)), // pending
      formatOrderIntent(intent(uuid(3), n)), formatOrderOutcome({ id: uuid(3), state: "failed", reason: "x" }),
      formatOrderIntent(intent(uuid(4), n)), formatOrderOutcome({ id: uuid(4), state: "sent" }),
      formatOrderOutcome({ id: uuid(4), state: "failed", reason: "x" }), // contradictory
      formatOrderIntent(intent(uuid(5), prompt("VERIFY"))), formatOrderOutcome({ id: uuid(5), state: "sent" }),
    ];
    const foreign = comment(
      [formatOrderIntent(intent(uuid(6), n)), formatOrderOutcome({ id: uuid(6), state: "sent" })].join("\n"),
      { author: "mallory" },
    );
    const records = parseOrderComments([comment(lines.join("\n")), foreign], TRUSTED_ACTOR);
    const all = summarizePrompts(records);
    expect(all.totals).toEqual({ sent: 2, pending: 1, failed: 1, uncertain: 1 });
    expect(all.ignoredUntrusted).toBe(1);
    expect(all.byClass.get("NUDGE")).toEqual({ sent: 1, pending: 1, failed: 1, uncertain: 1 });
    expect(all.byInitiator.get("user")).toEqual({ sent: 2, pending: 1, failed: 1, uncertain: 1 });
    expect(all.byClass.get("VERIFY")?.sent).toBe(1);
    expect(summarizePrompts(records, { promptClass: "NUDGE" }).totals.sent).toBe(1);
    expect(summarizePrompts(records, { since: "2027-01-01T00:00:00Z" }).totals.sent).toBe(0);
    expect(summarizePrompts(records, { since: "bogus" }).totals.sent).toBe(0);
    expect(summarizePrompts(records, { name: "Check in", sessionKey: INTENT.sessionKey }).totals.sent).toBe(2);
  });
});
