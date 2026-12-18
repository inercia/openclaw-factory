import { describe, expect, it } from "vitest";

import {
  parseLegacyDeliveryProgress,
  parseProgressComment,
  parseProgressEntries,
} from "./progress.ts";

describe("progress comments", () => {
  it("strips the plain marker", () => {
    expect(parseProgressComment("PROGRESS: started the migration")).toEqual({
      kind: "progress",
      body: "started the migration",
    });
  });

  it("strips the TEXT variant, which is the documented form", () => {
    expect(parseProgressComment("PROGRESS: TEXT: tests are green")).toEqual({
      kind: "progress",
      body: "tests are green",
    });
  });

  it("accepts any case and leading whitespace", () => {
    expect(parseProgressComment("   progress:    done reviewing  ")).toEqual({
      kind: "progress",
      body: "done reviewing",
    });
  });

  it("tolerates same-line prefixes without displaying them", () => {
    expect(parseProgressComment("$PROGRESS: BLOCKED: TEXT: still waiting")).toEqual({
      kind: "blocked-text",
      body: "still waiting",
    });
    expect(parseProgressComment("[agent] PROGRESS: TEXT: tests are green")).toEqual({
      kind: "progress",
      body: "tests are green",
    });
    expect(parseProgressComment("output: PROGRESS: BLOCKED: ANSWER: 2: use staging")).toEqual({
      kind: "blocked-answer",
      body: "use staging",
      number: 2,
    });
  });

  it("treats a plain comment as no entry", () => {
    for (const text of [
      "just a note",
      "PROGRESSIVE: not a marker",
      "$PROGRESS: UNKNOWN: not supported",
      "quoted example: no protocol marker here",
      "This prose mentions PROGRESS: TEXT: as an example",
      "",
      "   ",
    ]) {
      expect(parseProgressComment(text)).toBeUndefined();
    }
  });

  it("drops an empty body instead of rendering a blank row", () => {
    expect(parseProgressComment("PROGRESS:   ")).toBeUndefined();
    expect(parseProgressComment("PROGRESS: TEXT:  ")).toBeUndefined();
  });

  it("reads the blocked forms", () => {
    expect(parseProgressComment("PROGRESS: BLOCKED: TEXT: no kubernetes access")).toEqual({
      kind: "blocked-text",
      body: "no kubernetes access",
    });
    expect(parseProgressComment("PROGRESS: BLOCKED: QUESTION: which kubeconfig?")).toEqual({
      kind: "blocked-question",
      body: "which kubeconfig?",
    });
    expect(parseProgressComment("PROGRESS: BLOCKED: ANSWER: 2: use staging")).toEqual({
      kind: "blocked-answer",
      body: "use staging",
      number: 2,
    });
    expect(parseProgressComment("PROGRESS: BLOCKED: ON-TICKETS: ob-z, ob-a, OB-Z")).toEqual({
      kind: "blocked-on-tickets",
      body: "ob-z, ob-a, OB-Z",
      ticketIds: ["ob-a", "ob-z"],
    });
    expect(parseProgressComment("PROGRESS: BLOCKED: RELEASED: 7e01-source")).toEqual({
      kind: "blocked-released",
      body: "7e01-source",
      sourceCommentId: "7e01-source",
    });
  });

  it("keeps malformed ticket blocker records diagnostic instead of generic progress", () => {
    const invalid = [
      "PROGRESS: BLOCKED: ON-TICKETS:",
      "PROGRESS: BLOCKED: ON-TICKETS: ob-1, , ob-2",
      "PROGRESS: BLOCKED: ON-TICKETS: ob-1, $(run)",
      `PROGRESS: BLOCKED: ON-TICKETS: ${Array.from({ length: 65 }, (_, index) => `ob-${index}`).join(", ")}`,
      "PROGRESS: BLOCKED: RELEASED:",
      "PROGRESS: BLOCKED: RELEASED: not a comment id",
    ];
    for (const text of invalid) {
      const entry = parseProgressComment(text);
      expect(entry?.kind).toBe("malformed-record");
      expect(entry?.diagnostic).toMatch(/^blocked_(?:on_tickets|released)_invalid$/);
      expect(entry?.kind).not.toBe("progress");
    }
  });

  it("parses several entries in one comment, in order", () => {
    const entries = parseProgressEntries(
      [
        "PROGRESS: BLOCKED: TEXT: no tengo acceso a Kubernetes",
        "PROGRESS: BLOCKED: QUESTION: archive kubeconfig a usar?",
        "PROGRESS: BLOCKED: QUESTION: que namespace?",
      ].join("\n"),
    );
    expect(entries.map((entry) => entry.kind)).toEqual([
      "blocked-text",
      "blocked-question",
      "blocked-question",
    ]);
    expect(entries[2]?.body).toBe("que namespace?");
  });

  it("parses several blocked entries from one physical line", () => {
    const entries = parseProgressEntries(
      "PROGRESS: BLOCKED: TEXT: no cluster access" +
        " PROGRESS: BLOCKED: QUESTION: which cluster?" +
        " PROGRESS: BLOCKED: QUESTION: which namespace?",
    );
    expect(entries).toEqual([
      { kind: "blocked-text", body: "no cluster access" },
      { kind: "blocked-question", body: "which cluster?" },
      { kind: "blocked-question", body: "which namespace?" },
    ]);
  });

  it("parses mixed line and same-line blocked entries", () => {
    const entries = parseProgressEntries(
      [
        "PROGRESS: BLOCKED: TEXT: no cluster access PROGRESS: BLOCKED: QUESTION: which cluster?",
        "PROGRESS: BLOCKED: QUESTION: which namespace?",
      ].join("\n"),
    );
    expect(entries.map((entry) => entry.body)).toEqual([
      "no cluster access",
      "which cluster?",
      "which namespace?",
    ]);
  });

  it("splits ON-TICKETS and RELEASED from compatible inline blocked forms", () => {
    const entries = parseProgressEntries(
      "PROGRESS: BLOCKED: TEXT: blocked by follow-up" +
        " PROGRESS: BLOCKED: ON-TICKETS: ob-2, ob-1" +
        " PROGRESS: BLOCKED: RELEASED: source-comment",
    );
    expect(entries.map((entry) => entry.kind)).toEqual([
      "blocked-text",
      "blocked-on-tickets",
      "blocked-released",
    ]);
    expect(entries[1]?.ticketIds).toEqual(["ob-1", "ob-2"]);
  });

  it("does not split marker-like prose in an ordinary progress body", () => {
    expect(parseProgressEntries(
      "PROGRESS: TEXT: Explain PROGRESS: BLOCKED: QUESTION: in the docs",
    )).toEqual([{
      kind: "progress",
      body: "Explain PROGRESS: BLOCKED: QUESTION: in the docs",
    }]);
  });

  it("does not create entries for empty same-line question markers", () => {
    expect(parseProgressEntries(
      "PROGRESS: BLOCKED: TEXT: still waiting PROGRESS: BLOCKED: QUESTION:   ",
    )).toEqual([{ kind: "blocked-text", body: "still waiting" }]);
  });

  it("preserves malformed same-line blocked marker variants as text", () => {
    expect(parseProgressEntries(
      "PROGRESS: BLOCKED: TEXT: still waiting PROGRESS: BLOCKED: QUESTION missing body colon",
    )).toEqual([{
      kind: "blocked-text",
      body: "still waiting PROGRESS: BLOCKED: QUESTION missing body colon",
    }]);
  });

  it("keeps a multi-line body together when it is one report", () => {
    const entries = parseProgressEntries("PROGRESS: TEXT: fixed the parser\nand the tests");
    expect(entries).toHaveLength(1);
    expect(entries[0]?.body).toBe("fixed the parser\nand the tests");
  });

  it("never reinterprets the body as another marker", () => {
    const entry = parseProgressComment("PROGRESS: PROGRESS: nested");
    expect(entry?.body).toBe("PROGRESS: nested");
  });

  it("strips only the leading marker of a mixed comment", () => {
    const entry = parseProgressComment(
      "PROGRESS: TEXT: started\nPROGRESS: BLOCKED: QUESTION: which kubeconfig?",
    );
    expect(entry).toEqual({
      kind: "progress",
      body: "started\nPROGRESS: BLOCKED: QUESTION: which kubeconfig?",
    });
  });

  it("keeps hostile text as text", () => {
    const payload = '<img src=x onerror="alert(1)">';
    expect(parseProgressComment(`PROGRESS: ${payload}`)?.body).toBe(payload);
  });

  it("uses the shared CHECK and REVIEW grammar", () => {
    expect(parseProgressEntries("PROGRESS: CHECK: ABCDEF123456: OK: tests passed\nincluding UI")).toEqual([{
      kind: "check",
      body: "tests passed\nincluding UI",
      sha: "abcdef123456",
      result: "OK",
    }]);
    expect(parseProgressEntries("PROGRESS: REVIEW: abcdef1: FAILED: requested fixes")[0]).toMatchObject({
      kind: "review",
      result: "FAILED",
    });
    expect(parseProgressEntries("$PROGRESS: CHECK: ABCDEF123456: OK: tests passed")).toEqual([{
      kind: "check",
      body: "tests passed",
      sha: "abcdef123456",
      result: "OK",
    }]);
  });

  it("retains malformed delivery records for a visible warning", () => {
    expect(parseProgressEntries("$PROGRESS: CHECK: nope: OK: tests")).toEqual([{
      kind: "malformed-record",
      body: "PROGRESS: CHECK: nope: OK: tests",
    }]);
  });

  it("parses canonical final delivery comments", () => {
    const integrated = parseProgressEntries(
      "PROGRESS: DELIVERY: INTEGRATED: source=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa: " +
      "target=main@bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb: checks=npm test: limitations=none",
    );
    expect(integrated[0]).toEqual({
      kind: "delivery",
      body: "npm test",
      deliveryOutcome: "INTEGRATED",
      source: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      targetBranch: "main",
      resultingSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      checks: "npm test",
      limitations: "none",
    });
    expect(parseProgressEntries(
      "PROGRESS: DELIVERY: VERIFIED: result=cluster migration verified: limitations=no live rollback",
    )[0]).toMatchObject({
      kind: "delivery",
      deliveryOutcome: "VERIFIED",
      verificationResult: "cluster migration verified",
      limitations: "no live rollback",
    });
  });

  it("does not turn malformed final delivery comments into verified evidence", () => {
    expect(parseProgressEntries(
      "PROGRESS: DELIVERY: INTEGRATED: source=nope: target=main@also-nope: checks=ok: limitations=none",
    )).toEqual([{
      kind: "malformed-record",
      body: "PROGRESS: DELIVERY: INTEGRATED: source=nope: target=main@also-nope: checks=ok: limitations=none",
    }]);
  });

  it("reads legacy delivery notes only as an explicitly labelled fallback", () => {
    expect(parseLegacyDeliveryProgress("ordinary note\nDELIVERY: Integrated abc into main")).toEqual([
      { kind: "delivery-legacy", body: "Integrated abc into main" },
    ]);
  });
});
