import { describe, expect, it } from "vitest";

import {
  TemplateError,
  assertTemplatePlaceholders,
  renderTemplate,
  templatePlaceholders,
} from "./template.ts";

const ALLOWED = ["ticketId", "title"] as const;

describe("prompt templates", () => {
  it("substitutes known placeholders and tolerates spacing", () => {
    expect(renderTemplate("ticket {{ticketId}} · {{ title }}", { ticketId: "ob-1", title: "T" }, ALLOWED)).toBe(
      "ticket ob-1 · T",
    );
  });

  it("renders a missing value as an empty string, never undefined", () => {
    expect(renderTemplate("x{{title}}y", { ticketId: "ob-1" }, ALLOWED)).toBe("xy");
  });

  it("rejects an unknown placeholder and names it", () => {
    expect(() => renderTemplate("{{titel}}", {}, ALLOWED)).toThrowError(TemplateError);
    try {
      renderTemplate("{{titel}}", {}, ALLOWED);
    } catch (error) {
      expect((error as TemplateError).placeholder).toBe("titel");
      expect((error as TemplateError).code).toBe("CONFIGURATION_REQUIRED");
    }
  });

  it("does not expand placeholders inside values", () => {
    expect(
      renderTemplate("{{title}}", { title: "{{ticketId}}", ticketId: "ob-1" }, ALLOWED),
    ).toBe("{{ticketId}}");
  });

  it("lists placeholders in order and validates without rendering", () => {
    expect(renderTemplate("{{ticketId}} {{title}}", { ticketId: "a", title: "b" }, ALLOWED)).toBe("a b");
    expect(() => assertTemplatePlaceholders("{{missing}}", ALLOWED)).toThrowError(TemplateError);
    expect(() => assertTemplatePlaceholders("plain text", ALLOWED)).not.toThrow();
  });

  it("keeps hostile text as text", () => {
    const payload = '<img src=x onerror="alert(1)">';
    expect(renderTemplate("{{title}}", { title: payload }, ALLOWED)).toBe(payload);
  });

  it("renders nested if, else and unless blocks with Handlebars truthiness", () => {
    const template = "{{#if title}}{{#unless ticketId}}missing{{else}}{{title}}{{/unless}}{{else}}empty{{/if}}";
    expect(renderTemplate(template, { title: "T", ticketId: "ob-1" }, ALLOWED)).toBe("T");
    expect(renderTemplate(template, { title: "" }, ALLOWED)).toBe("empty");
  });

  it("preserves Handlebars standalone block and comment whitespace", () => {
    const template = "a\n{{#if title}}\nx\n{{else}}\ny\n{{/if}}\nb";
    expect(renderTemplate(template, { title: "T" }, ALLOWED)).toBe("a\nx\nb");
    expect(renderTemplate(template, { title: "" }, ALLOWED)).toBe("a\ny\nb");
    expect(renderTemplate("a\n  {{! note}}\nb", {}, ALLOWED)).toBe("a\nb");
  });

  it.each([
    [undefined],
    [""],
    [0],
    [false],
    [null],
  ])("treats %j as false and nonempty values as true", (value) => {
    const template = "{{#if title}}true{{else}}false{{/if}}";
    expect(renderTemplate(template, { title: value }, ALLOWED)).toBe("false");
    expect(renderTemplate(template, { title: "value" }, ALLOWED)).toBe("true");
  });

  it("supports safe equality and inequality comparisons", () => {
    const allowed = ["status", "priority"] as const;
    const template = '{{#if (eq status "open")}}open{{/if}}{{#unless (ne priority "P1")}}p1{{/unless}}';
    expect(renderTemplate(template, { status: "open", priority: "P1" }, allowed)).toBe("openp1");
    expect(renderTemplate(template, { status: "closed", priority: "P2" }, allowed)).toBe("");
  });

  it("does not render unavailable delivery policy values as false", () => {
    const allowed = [
      "board.available",
      "board.delivery.factsStatus",
      "board.delivery.policyStatus",
      "board.delivery.requireIntegration",
    ] as const;
    const guarded = '{{#if board.available}}{{#if board.delivery.requireIntegration}}integrate{{else}}complete{{/if}}{{else}}unavailable{{/if}}';
    expect(renderTemplate(guarded, {
      "board.available": false,
      "board.delivery.factsStatus": "unavailable",
      "board.delivery.policyStatus": "invalid",
    }, allowed)).toBe("unavailable");
    expect(() => renderTemplate(guarded, {
      "board.available": true,
      "board.delivery.factsStatus": "unavailable",
      "board.delivery.policyStatus": "invalid",
    }, allowed)).toThrow(/policy context is unavailable/i);
    expect(renderTemplate(guarded, {
      "board.available": true,
      "board.delivery.factsStatus": "available",
      "board.delivery.policyStatus": "initialized",
      "board.delivery.requireIntegration": false,
    }, allowed)).toBe("complete");
  });

  it("extracts variables from conditions and nested interpolation", () => {
    expect(templatePlaceholders(
      '{{#if (eq status "open")}}{{#unless priority}}{{title}}{{/unless}}{{else}}{{ticketId}}{{/if}}',
    )).toEqual(["status", "priority", "title", "ticketId"]);
  });

  it("accepts nested allowlisted paths from flat or nested data", () => {
    const allowed = ["plugin.enabled", "board.mode"] as const;
    expect(
      renderTemplate(
        '{{#if plugin.enabled}}{{board.mode}}{{/if}}',
        { "plugin.enabled": true, board: { mode: "direct" } },
        allowed,
      ),
    ).toBe("direct");
  });

  it("never re-expands Handlebars syntax in substituted values", () => {
    expect(
      renderTemplate("{{title}}", { title: "{{#if ticketId}}hostile{{/if}}", ticketId: "ob-1" }, ALLOWED),
    ).toBe("{{#if ticketId}}hostile{{/if}}");
  });

  it("renders when dynamic code generation is unavailable", () => {
    const OriginalFunction = globalThis.Function;
    globalThis.Function = (() => {
      throw new Error("CSP blocked dynamic code generation");
    }) as unknown as FunctionConstructor;
    try {
      expect(renderTemplate("{{#if title}}{{title}}{{/if}}", { title: "safe" }, ALLOWED)).toBe(
        "safe",
      );
    } finally {
      globalThis.Function = OriginalFunction;
    }
  });

  it.each([
    ["unknown helper", "{{lookup title}}", "lookup"],
    ["unsupported block", "{{#each title}}x{{/each}}", "each"],
    ["partial", "{{> secret}}", "Unsupported"],
    ["partial block", "{{#> secret}}x{{/secret}}", "Unsupported"],
    ["path traversal", "{{../title}}", "direct allowed variable"],
    ["prototype access", "{{constructor}}", "constructor"],
    ["data variable", "{{@root.title}}", "direct allowed variable"],
    ["unsupported argument", "{{title foo}}", "helper"],
    ["raw output", "{{{title}}}", "Raw Handlebars output"],
    ["whitespace control", "{{~title~}}", "whitespace control"],
    ["comment whitespace control", "{{~! note~}}", "whitespace control"],
    ["literal condition", "{{#if true}}x{{/if}}", "Unsupported conditional expression"],
    ["hash", "{{#if title include=true}}x{{/if}}", "expects exactly one"],
    ["malformed block", "{{#if title}}x", "Malformed"],
  ])("rejects %s", (_label, template, message) => {
    expect(() => assertTemplatePlaceholders(template, ALLOWED)).toThrow(message);
  });

  it("rejects an unallowlisted nested variable", () => {
    expect(() => assertTemplatePlaceholders("{{board.secret}}", ["board.name"])).toThrow("board.secret");
  });
});
