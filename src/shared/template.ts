/**
 * Safe, shared Handlebars rendering for prompts sent to an agent.
 *
 * Templates are operator-authored configuration. Values are untrusted store
 * data, rendered as plain text in one pass: Handlebars-looking value content is
 * never parsed. The accepted grammar is deliberately smaller than Handlebars:
 * direct allowed variables, `if`/`unless` blocks, `else`, and `eq`/`ne`
 * subexpressions are the complete callable surface. Conditions follow Handlebars
 * truthiness: missing, empty string, zero, false and null are false; every other
 * primitive value is true.
 */

import parser from "handlebars/dist/cjs/handlebars/compiler/parser.js";
import * as parserHelpers from "handlebars/dist/cjs/handlebars/compiler/helpers.js";
import WhitespaceControl from "handlebars/dist/cjs/handlebars/compiler/whitespace-control.js";

export class TemplateError extends Error {
  readonly code = "CONFIGURATION_REQUIRED";

  constructor(readonly placeholder: string, detail?: string) {
    super(detail ?? `Unknown prompt placeholder: {{${placeholder}}}`);
    this.name = "TemplateError";
  }
}

export type TemplatePrimitive = string | number | boolean | null | undefined;
export interface TemplateObject {
  readonly [key: string]: TemplateValue;
}
export type TemplateValue = TemplatePrimitive | TemplateObject;

const SUPPORTED_BLOCKS = new Set(["if", "unless"]);
const SUPPORTED_COMPARISONS = new Set(["eq", "ne"]);
const UNSAFE_PATH_PARTS = new Set([
  "__proto__",
  "prototype",
  "constructor",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
]);

interface AstPath {
  readonly type: "PathExpression";
  readonly original: string;
  readonly parts: readonly string[];
  readonly data: boolean;
  readonly depth: number;
}

interface AstNode {
  readonly type: string;
  readonly path?: AstPath;
  readonly params?: readonly AstNode[];
  readonly hash?: { readonly pairs?: readonly unknown[] };
  readonly program?: AstNode;
  readonly inverse?: AstNode;
  readonly body?: readonly AstNode[];
  readonly value?: unknown;
  readonly original?: string;
  readonly escaped?: boolean;
  readonly strip?: { readonly open?: boolean; readonly close?: boolean };
  readonly openStrip?: { readonly open?: boolean; readonly close?: boolean };
  readonly inverseStrip?: { readonly open?: boolean; readonly close?: boolean };
  readonly closeStrip?: { readonly open?: boolean; readonly close?: boolean };
}

function fail(message: string, token = "template"): never {
  throw new TemplateError(token, message);
}

function parse(template: string): AstNode {
  parser.yy = {
    ...parserHelpers,
    locInfo(locInfo: {
      first_line: number;
      first_column: number;
      last_line: number;
      last_column: number;
    }) {
      return new (parserHelpers.SourceLocation as unknown as new (
        source: undefined,
        loc: typeof locInfo,
      ) => unknown)(undefined, locInfo);
    },
  };
  return parser.parse(template) as AstNode;
}

function pathName(path: AstPath, action: string): string {
  if (path.data || path.depth !== 0 || !Array.isArray(path.parts) || path.parts.length === 0) {
    fail(`${action} must use a direct allowed variable`);
  }
  const name = path.parts.join(".");
  if (
    path.original !== name ||
    path.parts.some((part) => !/^[A-Za-z0-9_]+$/.test(part) || UNSAFE_PATH_PARTS.has(part))
  ) {
    fail(`${action} contains an unsupported path: ${path.original}`);
  }
  return name;
}

function permitVariable(path: AstPath, allowed: ReadonlySet<string>, action: string, used: string[]): void {
  const name = pathName(path, action);
  if (!allowed.has(name)) throw new TemplateError(name);
  used.push(name);
}

function validateLiteral(node: AstNode): void {
  if (
    node.type !== "StringLiteral" &&
    node.type !== "NumberLiteral" &&
    node.type !== "BooleanLiteral" &&
    node.type !== "NullLiteral" &&
    node.type !== "UndefinedLiteral"
  ) {
    fail(`Unsupported prompt expression: ${node.type}`);
  }
}

function validateCondition(
  node: AstNode,
  allowed: ReadonlySet<string>,
  used: string[],
): void {
  if (node.type === "PathExpression") {
    permitVariable(node as unknown as AstPath, allowed, "Conditional", used);
    return;
  }
  if (node.type === "SubExpression") {
    if (!node.path || !SUPPORTED_COMPARISONS.has(node.path.original)) {
      fail(`Unsupported prompt helper: ${node.path?.original ?? "unknown"}`, node.path?.original);
    }
    if ((node.params?.length ?? 0) !== 2 || (node.hash?.pairs?.length ?? 0) !== 0) {
      fail(`Prompt helper ${node.path.original} expects exactly two values`, node.path.original);
    }
    for (const param of node.params ?? []) {
      if (param.type === "PathExpression") {
        permitVariable(param as unknown as AstPath, allowed, `Helper ${node.path.original}`, used);
      } else {
        validateLiteral(param);
      }
    }
    return;
  }
  fail(`Unsupported conditional expression: ${node.type}`);
}

function validateProgram(node: AstNode, allowed: ReadonlySet<string>, used: string[]): void {
  if (node.type !== "Program") fail(`Unsupported prompt syntax: ${node.type}`);
  for (const child of node.body ?? []) {
    switch (child.type) {
      case "ContentStatement":
        break;
      case "CommentStatement":
        if (child.strip?.open || child.strip?.close) {
          fail("Handlebars whitespace control is not supported");
        }
        break;
      case "MustacheStatement":
        if (!child.path || (child.params?.length ?? 0) !== 0 || (child.hash?.pairs?.length ?? 0) !== 0) {
          fail(`Unsupported prompt helper: ${child.path?.original ?? "unknown"}`, child.path?.original);
        }
        if (child.escaped === false) fail("Raw Handlebars output is not supported");
        if (child.strip?.open || child.strip?.close) {
          fail("Handlebars whitespace control is not supported");
        }
        permitVariable(child.path, allowed, "Placeholder", used);
        break;
      case "BlockStatement":
        if (!child.path || !SUPPORTED_BLOCKS.has(child.path.original)) {
          fail(`Unsupported prompt helper: ${child.path?.original ?? "unknown"}`, child.path?.original);
        }
        if ((child.params?.length ?? 0) !== 1 || (child.hash?.pairs?.length ?? 0) !== 0) {
          fail(`Prompt block ${child.path.original} expects exactly one value`, child.path.original);
        }
        if (
          child.openStrip?.open || child.openStrip?.close ||
          child.inverseStrip?.open || child.inverseStrip?.close ||
          child.closeStrip?.open || child.closeStrip?.close
        ) {
          fail("Handlebars whitespace control is not supported");
        }
        validateCondition(child.params![0]!, allowed, used);
        if (child.program) validateProgram(child.program, allowed, used);
        if (child.inverse) validateProgram(child.inverse, allowed, used);
        break;
      default:
        fail(`Unsupported prompt syntax: ${child.type}`);
    }
  }
}

function parseValidated(template: string, allowed: readonly string[]): AstNode {
  let ast: AstNode;
  try {
    ast = parse(template) as AstNode;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    fail(`Malformed prompt template: ${message}`);
  }
  const permit = new Set(allowed);
  for (const name of permit) {
    if (!/^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*$/.test(name)) {
      fail(`Invalid allowed prompt variable: ${name}`, name);
    }
    if (name.split(".").some((part) => UNSAFE_PATH_PARTS.has(part))) {
      fail(`Unsafe allowed prompt variable: ${name}`, name);
    }
  }
  const used: string[] = [];
  validateProgram(ast!, permit, used);
  return new WhitespaceControl().accept(ast!) as AstNode;
}

function parseAndValidate(template: string, allowed: readonly string[]): void {
  parseValidated(template, allowed);
}

/** Variable names used by a template, in source order (including repetitions). */
export function templatePlaceholders(template: string): string[] {
  let ast: AstNode;
  try {
    ast = parse(template) as AstNode;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    fail(`Malformed prompt template: ${message}`);
  }
  const names: string[] = [];
  const visitPath = (path: AstPath): void => {
    names.push(pathName(path, "Placeholder"));
  };
  const visitCondition = (node: AstNode): void => {
    if (node.type === "PathExpression") return visitPath(node as unknown as AstPath);
    if (node.type === "SubExpression") {
      if (!node.path || !SUPPORTED_COMPARISONS.has(node.path.original)) {
        fail(`Unsupported prompt helper: ${node.path?.original ?? "unknown"}`, node.path?.original);
      }
      for (const param of node.params ?? []) visitCondition(param);
    } else validateLiteral(node);
  };
  const visitProgram = (program: AstNode): void => {
    for (const child of program.body ?? []) {
      if (child.type === "MustacheStatement") {
        if (child.escaped === false) fail("Raw Handlebars output is not supported");
        if (!child.path) fail("Unsupported prompt expression");
        visitPath(child.path);
      }
      else if (child.type === "BlockStatement") {
        if (!child.path || !SUPPORTED_BLOCKS.has(child.path.original)) {
          fail(`Unsupported prompt helper: ${child.path?.original ?? "unknown"}`, child.path?.original);
        }
        for (const param of child.params ?? []) visitCondition(param);
        if (child.program) visitProgram(child.program);
        if (child.inverse) visitProgram(child.inverse);
      } else if (child.type === "CommentStatement") {
        if (child.strip?.open || child.strip?.close) {
          fail("Handlebars whitespace control is not supported");
        }
      } else if (child.type !== "ContentStatement") {
        fail(`Unsupported prompt syntax: ${child.type}`);
      }
    }
  };
  visitProgram(ast!);
  return names;
}

/**
 * Placeholders that always render because they are direct children of the
 * template root. Slots in conditional blocks are deliberately excluded: a
 * protected instruction must not be optional.
 */
export function templateProtectedSlots(template: string): string[] {
  let ast: AstNode;
  try {
    ast = parse(template) as AstNode;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    fail(`Malformed prompt template: ${message}`);
  }
  return (ast.body ?? [])
    .filter((child) => child.type === "MustacheStatement")
    .map((child) => {
      if (!child.path) fail("Unsupported prompt expression");
      return pathName(child.path, "Placeholder");
    });
}

/** Throws TemplateError for malformed or non-allowlisted prompt syntax. */
export function assertTemplatePlaceholders(template: string, allowed: readonly string[]): void {
  parseAndValidate(template, allowed);
}

const POLICY_METADATA_PATHS = new Set([
  "board.delivery.factsStatus",
  "board.delivery.policyStatus",
  "board.delivery.policyRevision",
  "board.delivery.requirementsRevision",
]);

function evaluatePath(path: AstPath, context: Record<string, TemplateValue>): TemplatePrimitive {
  const name = path.parts.join(".");
  const value = readContextPath(context, name);
  if (
    name.startsWith("board.delivery.") && !POLICY_METADATA_PATHS.has(name) &&
    !Object.hasOwn(context, name)
  ) {
    fail(`Prompt policy value is unavailable: {{${name}}}`, name);
  }
  const direct = Object.hasOwn(context, name) ? context[name] : undefined;
  if (
    name.startsWith("board.delivery.") && !POLICY_METADATA_PATHS.has(name) &&
    (direct === undefined || context["board.delivery.factsStatus"] === "unavailable")
  ) {
    const status = context["board.delivery.policyStatus"];
    fail(
      `Prompt policy context is unavailable for {{${name}}} (status: ${String(status ?? "unknown")})`,
      name,
    );
  }
  return value;
}

function evaluateExpression(node: AstNode, context: Record<string, TemplateValue>): TemplatePrimitive {
  if (node.type === "PathExpression") return evaluatePath(node as unknown as AstPath, context);
  if (node.type === "StringLiteral" || node.type === "NumberLiteral" || node.type === "BooleanLiteral") {
    return node.value as string | number | boolean;
  }
  if (node.type === "NullLiteral" || node.type === "UndefinedLiteral") return undefined;
  if (node.type === "SubExpression" && node.path) {
    const left = evaluateExpression(node.params![0]!, context);
    const right = evaluateExpression(node.params![1]!, context);
    return node.path.original === "eq" ? left === right : left !== right;
  }
  return fail(`Unsupported prompt expression: ${node.type}`);
}

function renderProgram(program: AstNode, context: Record<string, TemplateValue>): string {
  let output = "";
  for (const child of program.body ?? []) {
    if (child.type === "ContentStatement") {
      output += child.value ?? "";
    } else if (child.type === "MustacheStatement" && child.path) {
      output += String(evaluatePath(child.path, context) ?? "");
    } else if (child.type === "BlockStatement" && child.path) {
      const condition = Boolean(evaluateExpression(child.params![0]!, context));
      const selected = (child.path.original === "unless" ? !condition : condition)
        ? child.program
        : child.inverse;
      if (selected) output += renderProgram(selected, context);
    }
  }
  return output;
}

function readContextPath(values: Readonly<Record<string, TemplateValue>>, path: string): TemplatePrimitive {
  if (Object.hasOwn(values, path)) {
    const direct = values[path];
    if (direct === null || direct === undefined || typeof direct !== "object") return direct ?? "";
    fail(`Prompt variable ${path} must be a primitive value`, path);
  }
  let value: TemplateValue = values;
  for (const part of path.split(".")) {
    if (!value || typeof value !== "object" || !Object.hasOwn(value, part)) return "";
    value = value[part];
  }
  if (value === null || value === undefined || typeof value !== "object") return value ?? "";
  fail(`Prompt variable ${path} must be a primitive value`, path);
}

/**
 * Renders the supported Handlebars dialect with strict variables and plain text
 * output. Ordinary missing input retains the previous empty-string behavior;
 * unavailable ticket-effective delivery values fail when the selected branch
 * evaluates them, while an availability guard can visibly degrade.
 */
export function renderTemplate(
  template: string,
  values: Readonly<Record<string, TemplateValue>>,
  allowed: readonly string[],
): string {
  const ast = parseValidated(template, allowed);
  const context = Object.create(null) as Record<string, TemplateValue>;
  // Keep exact allowed paths flat. A direct legacy variable and a namespace
  // may coexist (for example `board` and `board.identity.key`) without one
  // overwriting the other while the AST is evaluated.
  for (const name of allowed) context[name] = readContextPathRaw(values, name);
  return renderProgram(ast, context);
}

function readContextPathRaw(
  values: Readonly<Record<string, TemplateValue>>,
  path: string,
): TemplatePrimitive {
  if (Object.hasOwn(values, path)) {
    const direct = values[path];
    if (direct === null || direct === undefined || typeof direct !== "object") return direct;
    fail(`Prompt variable ${path} must be a primitive value`, path);
  }
  let value: TemplateValue = values;
  for (const part of path.split(".")) {
    if (!value || typeof value !== "object" || !Object.hasOwn(value, part)) return undefined;
    value = value[part];
  }
  if (value === null || value === undefined || typeof value !== "object") return value;
  fail(`Prompt variable ${path} must be a primitive value`, path);
}
