import { readFileSync, readdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const LIB = join(ROOT, "browser", "lib", "factory");
const PORT = join(ROOT, "browser", "pages", "workboard");
const STYLES = join(ROOT, "browser", "styles", "workboard.css");

function readStylesheet(filename = STYLES, ancestors = new Set<string>()): string {
  if (ancestors.has(filename)) {
    throw new Error(`Circular CSS import in ${filename}`);
  }
  const nextAncestors = new Set(ancestors).add(filename);
  return readFileSync(filename, "utf8").replace(
    /@import\s+["']([^"']+)["'];/g,
    (_statement, specifier: string) => readStylesheet(join(dirname(filename), specifier), nextAncestors),
  );
}

function sources(directory: string, extensions: readonly string[]): string[] {
  return readdirSync(directory)
    .filter((name) => extensions.some((extension) => name.endsWith(extension)))
    .filter((name) => !name.endsWith(".test.ts") && !name.endsWith(".test.tsx"))
    .map((name) => join(directory, name));
}

const forbiddenSpecifiers = [
  "workboard",
  "sqlite",
  "dispatch",
  "mutations",
  "session-link",
  "record-fields",
  "persistence-types",
];

const sharedCompatibilityModules = new Set([
  "../../../src/shared/dispatch-decision.ts",
  "../../../src/shared/order-record.ts",
  "../../../src/shared/progress.ts",
  "../../../src/shared/prompts.ts",
  "../../../src/shared/scheduler-discovery.ts",
  "../../../src/shared/scheduler-executor.ts",
  "../../../src/shared/scheduler-lifecycle.ts",
  "../../../src/shared/scheduler-pass.ts",
  "../../../src/shared/session-archive-guard.ts",
  "../../../src/shared/session-launch.ts",
  "../../../src/shared/session-link.ts",
  "../../../src/shared/session-workspace.ts",
  "../../../src/shared/template.ts",
  "../../../src/shared/viewer-types.ts",
  "../../../src/shared/worktree-recovery.ts",
]);

function isForbiddenSpecifier(target: string): boolean {
  if (sharedCompatibilityModules.has(target)) return false;
  return forbiddenSpecifiers.some((token) =>
    target.includes(token)
    // Only the shared, session-owned Factory linkage module is allowed.
    // Retired session-link/session-links modules remain forbidden.
    && !(token === "session-link" && target === "./session-link.ts")
    // The pure order decision is part of the documented Factory data layer;
    // legacy dispatcher/service modules remain forbidden.
    && !(token === "dispatch" && target === "./dispatch-decision.ts"),
  );
}

/**
 * The declarations of the first rule whose selector list contains this exact
 * selector, on one line. Unlike cssRule it understands shared selector lists,
 * which is how the destructive menu treatment covers several surfaces.
 */
function cssDeclarations(styles: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*(?:,|\\{)`).exec(styles);
  if (!match) {
    return "";
  }
  const open = styles.indexOf("{", match.index);
  const close = styles.indexOf("}", open);
  return styles.slice(open + 1, close).replace(/\s+/g, " ").trim();
}

/** The declaration block whose selector list names the selector, or an empty string. */
function cssRule(styles: string, selector: string): string {
  // Selector lists are audited too: a panel shared by two dialogs still has to
  // paint its own surface (ob-3i5.104).
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?:^|\\}|,)\\s*([^{},]*?)${escaped}\\s*(?:,|\\{)([^}]*)\\}`).exec(styles);
  return match?.[2] ?? "";
}

describe("viewer UI source hygiene", () => {
  it.each([
    ["./session-link.ts", false],
    ["./session-links.ts", true],
    ["./dispatch-decision.ts", false],
    ["./session-link-legacy.ts", true],
    ["../workboard/session-link.ts", true],
    ["../workboard/session-links.ts", true],
    ["../session-link.ts", true],
    ["./sqlite.ts", true],
    ["./dispatch.ts", true],
    ["./mutations.ts", true],
    ["./record-fields.ts", true],
    ["./persistence-types.ts", true],
  ])("classifies import %s as forbidden: %s", (target, forbidden) => {
    expect(isForbiddenSpecifier(target)).toBe(forbidden);
  });

  it("keeps the data layer free of the Workboard, SQL and mutation surface", () => {
    // The adapter is the single module allowed to know both vocabularies, and it
    // may only take types from the reused presentation. Everything else in the
    // factory data layer stays free of it, so the seam cannot spread.
    const adapterFile = join(LIB, "adapter.ts");
    const allowedWorkboardImport = "../workboard/types.ts";
    const specifier = /(?:from\s+|import\s*\()\s*["']([^"']+)["']/g;
    const rpcMethod = /["'`](factory\.[a-z.]+)["'`]/g;
    const allowedMethods = new Set([
      "factory.viewer.workspaces.list",
      "factory.viewer.boards.list",
      "factory.viewer.repositories.list",
      "factory.viewer.snapshot.read",
      "factory.viewer.issues.read",
      "factory.viewer.issues.comments",
      "factory.viewer.issues.children",
      "factory.viewer.snapshot.refresh",
      "factory.viewer.worktrees.inspect",
      "factory.viewer.worktrees.source",
      "factory.viewer.worktrees.preflight",
      "factory.viewer.delivery.read",
      "factory.viewer.delivery.status",
      // Editable requirement overrides: ticket override, board default and the
      // resolved lifecycle for the editor and the completion action.
      "factory.viewer.delivery.requirements",
      // The board reads every visible open card's requirements in one call
      // instead of one read per card (ob-3i5.226.3).
      "factory.viewer.delivery.requirements.bulk",
      "factory.viewer.delivery.integration.preview",
      // Recovery candidates for an unlinked worktree (ob-3i5.110.24).
      "factory.viewer.delivery.sourceCandidates",
      "factory.write.delivery.save",
      // Store display metadata (name, icon, description, columns).
      "factory.write.store.update",
      // Mutations are part of the documented surface only when the operator
      // enables them; the adapter maps the ported aliases onto these two.
      "factory.write.issue.create",
      "factory.write.issue.comment",
      "factory.write.issue.session",
      "factory.write.issue.status",
      "factory.write.issue.assign",
      "factory.write.issue.update",
      "factory.write.issue.delete",
      "factory.boards.upsert",
      "factory.boards.delete",
      // Scheduler ownership on the ticket (ob-3i5.26.2): a metadata write.
      "factory.write.issue.scheduler",
      "factory.write.delivery.integration",
      "factory.write.delivery.recovery",
      // Blocker-specific recovery requests.
      "factory.write.delivery.recover",
      "factory.write.delivery.publication",
      // Per-dashboard settings (ob-3i5.192): one read, one guarded write.
      "factory.viewer.dashboard.read",
      "factory.write.dashboard.update",
      "factory.write.session.claim",
      "factory.write.store.update",
      "sessions.github.readiness",
      "sessions.github.publish",
      "sessions.github.action",
      "sessions.describe",
      // Gateway-owned scheduler control (ob-3i5.90.1): status is a shared read,
      // start and pause require operator.write.
      "factory.scheduler.status",
      "factory.scheduler.start",
      "factory.scheduler.pause",
      // Fresh, read-only health for the focus/presentation refresh.
      "factory.scheduler.automation.check",
    ]);
    // Local aliases the ported loader calls; served from the snapshot, never an RPC.
    const transportAliases = new Set([
      "factory.cards.list",
      "factory.cards.get",
      "factory.cards.comments",
      "factory.cards.children",
      "factory.cards.create",
      "factory.cards.start",
      "factory.cards.resume",
      "factory.cards.comment",
      "factory.cards.unblock",
      "factory.cards.move",
      "factory.cards.archive",
      "factory.cards.delete",
      "factory.cards.update",
      "factory.cards.requestReview",
      "factory.cards.reviewDecision",
      "factory.cards.integrate",
      "factory.cards.recordIntegration",
      "factory.cards.rebuildEvidence",
      "factory.cards.integrationPreview",
      "factory.cards.deliverySourceCandidates",
      "factory.cards.land",
      "factory.defaultBoard",
      "factory.cards.diagnostics.refresh",
    ]);
    const transportFile = join(LIB, "transport.ts");
    const bodyFile = join(LIB, "body.ts");
    const bodyAliases = new Set([
      "factory.cards.get",
      "factory.cards.comments",
      "factory.cards.children",
    ]);

    for (const file of sources(LIB, [".ts"])) {
      const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(specifier)) {
        const target = match[1]!.toLowerCase();
        if (file === adapterFile && target === allowedWorkboardImport) {
          expect(
            source.includes("import type"),
            `${file} must take types only from the presentation`,
          ).toBe(true);
          continue;
        }
        expect(isForbiddenSpecifier(target), `${file} imports ${target}`).toBe(false);
      }
      for (const match of source.matchAll(rpcMethod)) {
        if (file === transportFile && transportAliases.has(match[1]!)) continue;
        if (file === bodyFile && bodyAliases.has(match[1]!)) continue;
        expect(allowedMethods.has(match[1]!), `${file} calls ${match[1]}`).toBe(true);
      }
    }
  });

  it("keeps the presentation seam in one module", () => {
    const offenders = sources(LIB, [".ts"])
      .filter((file) => readFileSync(file, "utf8").includes("../workboard/"))
      .map((file) => file.split("/").pop());
    expect(offenders).toEqual(["adapter.ts"]);
  });

  it("renders the reused presentation safely and with host tokens", () => {
    // The inline viewer is gone: the page is the reused Workboard presentation.
    expect(existsSync(join(ROOT, "browser", "pages", "factory"))).toBe(false);

    for (const file of [...sources(PORT, [".ts", ".tsx"]), ...sources(LIB, [".ts"])]) {
      const source = readFileSync(file, "utf8");
      expect(source, `${file} uses innerHTML`).not.toContain("innerHTML");
      expect(source, `${file} hardcodes a color`).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    }

    const styles = readStylesheet();
    expect(styles, "the stylesheet hardcodes a color").not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(styles).toContain("var(--");
    for (const className of [".factory-card", ".factory-column", ".factory-detail", ".factory-status-tabs"]) {
      expect(styles, `stylesheet is missing ${className}`).toContain(className);
    }
  });

  it("keeps epic rails separate from nesting connectors", () => {
    const styles = readStylesheet();
    const rail = cssDeclarations(
      styles,
      ".factory-card--epic-color:not(.factory-card--epic)::after",
    );
    const listRail = cssDeclarations(
      styles,
      ".factory-board--list .factory-card--epic-color:not(.factory-card--epic)::after",
    );
    const connector = cssDeclarations(styles, ".factory-card--nested::before");

    expect(rail, "epic descendant rail").toMatch(/inset-block:\s*10px/);
    expect(rail, "epic descendant rail").toMatch(/width:\s*3px/);
    expect(rail, "epic descendant rail").toMatch(/background:\s*var\(--factory-epic-color\)/);
    expect(listRail, "list epic descendant rail").toMatch(/inset-block:\s*8px/);
    expect(connector, "nested card connector").toMatch(/top:\s*50%/);
    expect(connector, "nested card connector").toMatch(/height:\s*1px/);
    expect(cssDeclarations(styles, ".factory-card--nested::after")).toBe("");
  });

  it("paints an opaque surface behind every plugin dialog panel", () => {
    // The host's .oc-modal-dialog is transparent by design: each dialog content
    // root must paint its own panel. Delete completed rendered straight over the
    // board because .factory-cleanup-confirm only had layout rules (ob-3i5.67).
    const styles = readStylesheet();
    // Delete completed and session recovery share one panel definition.
    for (const selector of [".factory-cleanup-confirm", ".factory-recovery-confirm"]) {
      const panel = cssRule(styles, selector);
      expect(panel, `stylesheet is missing ${selector}`).not.toBe("");
      expect(panel).toMatch(/background:\s*var\(--bg-elevated\)/);
      expect(panel).toMatch(/border:\s*1px solid var\(--overlay-border\)/);
      expect(panel).toMatch(/border-radius:\s*var\(--radius-lg\)/);
      expect(panel).toMatch(/box-shadow:\s*var\(--shadow-xl\)/);
      expect(panel).not.toMatch(/background:\s*(?:transparent|none)\b/);
    }

    // The audit trail: the other dialogs already painted a surface, so only the
    // cleanup confirmation was affected. Keep them opaque too.
    for (const selector of [".factory-draft", ".factory-discard", ".factory-bulk-dialog", ".factory-detail"]) {
      const rule = cssRule(styles, selector);
      expect(rule, `stylesheet is missing ${selector}`).not.toBe("");
      expect(rule, `${selector} does not paint a surface`).toMatch(/background:\s*[^;]+;/);
      expect(rule, `${selector} does not paint a surface`).not.toMatch(/background:\s*(?:transparent|none)\b/);
      expect(rule, `${selector} does not paint a surface`).toMatch(/border:\s*1px solid [^;]+;/);
    }
  });

  it("treats contextual menu Delete as destructive in every menu surface", () => {
    // The board card menu and the detail drawer menu render the same
    // CardAction kind "delete". The drawer once looked neutral because the
    // danger rule only matched the card panel (ob-3i5.109), so both surfaces
    // and all interaction states are pinned here.
    const styles = readStylesheet();
    for (const menu of [".factory-card__action-menu-panel", ".factory-detail__menu"]) {
      const button = `${menu} .btn.factory-card__delete`;
      expect(cssDeclarations(styles, button), button).toMatch(/color: var\(--danger\)/);
      expect(cssDeclarations(styles, `${button} > svg`), `${button} > svg`).toMatch(
        /color: inherit/,
      );
      const active = cssDeclarations(styles, `${button}:is(:hover, :focus-visible):not(:disabled)`);
      expect(active, `${button} hover/focus`).toMatch(/background: var\(--danger-subtle\)/);
      expect(active, `${button} hover/focus`).toMatch(/color: var\(--danger\)/);
      expect(cssDeclarations(styles, `${button}:disabled`), `${button} disabled`).toMatch(
        /opacity: 0\.55/,
      );
    }
    // The neutral menu hover must not repaint the destructive row.
    expect(styles).toContain(
      ".factory-card__action-menu-panel .btn:hover:not(:disabled):not(.factory-card__delete)",
    );
  });

  it("keeps dashboard settings scrolling separate from the actions", () => {
    const styles = readStylesheet();
    const form = cssRule(styles, ".factory-draft.factory-dashboard-settings");
    expect(form).toMatch(/grid-template-rows:\s*minmax\(0,\s*1fr\)\s+auto\s+auto/);
    const scroll = cssRule(styles, ".factory-settings-page__scroll");
    expect(scroll).toMatch(/min-height:\s*0/);
    expect(scroll).toMatch(/overflow-y:\s*auto/);
    const actions = cssRule(styles, ".factory-settings-page__actions");
    expect(actions).toMatch(/position:\s*sticky/);
  });
});
