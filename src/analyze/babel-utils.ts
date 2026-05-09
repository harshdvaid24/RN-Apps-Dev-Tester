// Babel parser/traverse helpers shared by the navigation extractor and screen
// analyzer.

import { promises as fs } from "node:fs";
import { parse, type ParserOptions } from "@babel/parser";
import type { File, Node } from "@babel/types";
import _traverse, { type TraverseOptions, type NodePath } from "@babel/traverse";

// @babel/traverse is published as CJS whose default export is the function
// itself. Under Node16/ESM the namespace import wraps it; we unwrap and cast
// to a callable so TS treats it as a function.
type TraverseFn = (ast: Node, opts: TraverseOptions) => void;
const traverse = ((_traverse as unknown as { default?: TraverseFn })?.default ??
  (_traverse as unknown as TraverseFn)) as TraverseFn;

export type { NodePath, TraverseOptions };

const PARSER_OPTIONS: ParserOptions = {
  sourceType: "module",
  errorRecovery: true,
  plugins: [
    "typescript",
    "jsx",
    "decorators-legacy",
    "classProperties",
    "objectRestSpread",
    "optionalChaining",
    "nullishCoalescingOperator",
    "topLevelAwait",
    "exportDefaultFrom",
  ],
};

export interface ParsedFile {
  path: string;
  source: string;
  ast: File;
}

export async function parseFile(path: string): Promise<ParsedFile | null> {
  let source: string;
  try {
    source = await fs.readFile(path, "utf8");
  } catch {
    return null;
  }
  try {
    const ast = parse(source, PARSER_OPTIONS);
    return { path, source, ast };
  } catch {
    return null;
  }
}

// We accept a loosely-typed visitor map since each call site annotates the
// `path` parameter explicitly with its concrete NodePath<T>.
export type Visitors = Record<string, (path: NodePath<never>) => void>;

export function walk(file: ParsedFile, visitors: Visitors): void {
  traverse(file.ast, visitors as unknown as TraverseOptions);
}

export function getStringLiteral(node: Node | null | undefined): string | undefined {
  if (!node) return undefined;
  if (node.type === "StringLiteral") return node.value;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis.map((q) => q.value.cooked ?? q.value.raw).join("");
  }
  return undefined;
}

export function lineOf(node: Node | null | undefined): number {
  return node?.loc?.start?.line ?? 0;
}
