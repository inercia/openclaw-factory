declare module "handlebars/dist/cjs/handlebars/compiler/parser.js" {
  const parser: {
    yy: Record<string, unknown>;
    parse(input: string): unknown;
  };
  export default parser;
}

declare module "handlebars/dist/cjs/handlebars/compiler/whitespace-control.js" {
  export default class WhitespaceControl {
    constructor(options?: { ignoreStandalone?: boolean });
    accept(node: unknown): unknown;
  }
}

declare module "handlebars/dist/cjs/handlebars/compiler/helpers.js" {
  export function SourceLocation(this: unknown, source: unknown, locInfo: {
    first_line: number;
    first_column: number;
    last_line: number;
    last_column: number;
  }): void;
  export const id: (token: string) => string;
  export const stripFlags: (open: string, close: string) => unknown;
  export const stripComment: (comment: string) => string;
  export const preparePath: (...args: unknown[]) => unknown;
  export const prepareMustache: (...args: unknown[]) => unknown;
  export const prepareRawBlock: (...args: unknown[]) => unknown;
  export const prepareBlock: (...args: unknown[]) => unknown;
  export const prepareProgram: (...args: unknown[]) => unknown;
  export const preparePartialBlock: (...args: unknown[]) => unknown;
}
