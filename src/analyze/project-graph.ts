// Navigation tree extraction (§9.3) + screen registry assembly.
// Detects createNativeStackNavigator / createStackNavigator / createBottomTabNavigator /
// createDrawerNavigator and the JSX inside their <Navigator> bodies.

import { promises as fs, statSync } from "node:fs";
import { join, relative, dirname, resolve, isAbsolute } from "node:path";
import { createHash } from "node:crypto";
import type {
  NavigationNode,
  ProjectGraph,
  ScreenInfo,
} from "../types.js";
import { parseFile, walk, getStringLiteral, type ParsedFile, type NodePath } from "./babel-utils.js";
import type {
  ImportDeclaration,
  VariableDeclarator,
  JSXElement,
} from "@babel/types";
import { analyzeScreen } from "./screen-analyzer.js";
import { log } from "../utils/logger.js";

const NAV_FACTORY_NAMES = new Set([
  "createNativeStackNavigator",
  "createStackNavigator",
  "createBottomTabNavigator",
  "createDrawerNavigator",
  "createMaterialTopTabNavigator",
  "createMaterialBottomTabNavigator",
]);

const NAV_FACTORY_TO_TYPE: Record<string, NavigationNode["type"]> = {
  createNativeStackNavigator: "native-stack",
  createStackNavigator: "stack",
  createBottomTabNavigator: "tab",
  createDrawerNavigator: "drawer",
  createMaterialTopTabNavigator: "tab",
  createMaterialBottomTabNavigator: "tab",
};

const SOURCE_DIRS = ["src", "app", "screens"];
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx"]);
const SKIP_DIRS = new Set([
  "node_modules",
  "ios",
  "android",
  "build",
  "Pods",
  "dist",
  ".git",
  "__tests__",
  "__mocks__",
]);

async function* walkSource(dir: string): AsyncGenerator<string> {
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (SKIP_DIRS.has(e.name)) continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      yield* walkSource(full);
    } else if (e.isFile()) {
      const dot = e.name.lastIndexOf(".");
      const ext = dot >= 0 ? e.name.slice(dot) : "";
      if (SOURCE_EXTENSIONS.has(ext) && !e.name.includes(".test.") && !e.name.includes(".spec.")) {
        yield full;
      }
    }
  }
}

async function collectSourceFiles(root: string): Promise<string[]> {
  const seen = new Set<string>();
  // Always include App.tsx / App.js / index.tsx at the root.
  for (const name of ["App.tsx", "App.ts", "App.jsx", "App.js", "index.js", "index.tsx"]) {
    const p = join(root, name);
    try {
      await fs.access(p);
      seen.add(p);
    } catch {
      /* ignore */
    }
  }
  for (const dir of SOURCE_DIRS) {
    const path = join(root, dir);
    try {
      const stat = await fs.stat(path);
      if (!stat.isDirectory()) continue;
      for await (const f of walkSource(path)) seen.add(f);
    } catch {
      /* ignore */
    }
  }
  return [...seen].sort();
}

interface ImportInfo {
  // Local binding name → { sourcePath (relative), importedName? }
  bindings: Map<string, { source: string; imported?: string }>;
  // Local binding name of nav factory functions (Stack, Tab, Drawer).
  navFactories: Map<string, { factory: string; varName: string }>;
}

function collectImports(file: ParsedFile): ImportInfo {
  const bindings: ImportInfo["bindings"] = new Map();
  const navFactories: ImportInfo["navFactories"] = new Map();

  walk(file, {
    ImportDeclaration(path: NodePath<ImportDeclaration>) {
      const source = path.node.source.value;
      for (const spec of path.node.specifiers) {
        if (spec.type === "ImportDefaultSpecifier") {
          bindings.set(spec.local.name, { source, imported: "default" });
        } else if (spec.type === "ImportSpecifier") {
          const imported =
            spec.imported.type === "Identifier" ? spec.imported.name : spec.imported.value;
          bindings.set(spec.local.name, { source, imported });
        } else if (spec.type === "ImportNamespaceSpecifier") {
          bindings.set(spec.local.name, { source, imported: "*" });
        }
      }
    },
    VariableDeclarator(path: NodePath<VariableDeclarator>) {
      // const Stack = createNativeStackNavigator<...>();
      const init = path.node.init;
      if (
        init?.type === "CallExpression" &&
        init.callee.type === "Identifier" &&
        NAV_FACTORY_NAMES.has(init.callee.name) &&
        path.node.id.type === "Identifier"
      ) {
        navFactories.set(path.node.id.name, {
          factory: init.callee.name,
          varName: path.node.id.name,
        });
      }
    },
  });

  return { bindings, navFactories };
}

function tryResolveImport(
  importerPath: string,
  importSource: string,
  rootDir: string,
): string | null {
  if (!importSource.startsWith(".") && !isAbsolute(importSource)) return null;
  const base = isAbsolute(importSource)
    ? importSource
    : resolve(dirname(importerPath), importSource);
  const candidates = [
    base,
    base + ".tsx",
    base + ".ts",
    base + ".jsx",
    base + ".js",
    join(base, "index.tsx"),
    join(base, "index.ts"),
    join(base, "index.jsx"),
    join(base, "index.js"),
  ];
  const rootAbs = resolve(rootDir);
  for (const c of candidates) {
    try {
      const stat = statSync(c);
      if (stat.isFile() && c.startsWith(rootAbs)) return c;
    } catch {
      /* keep trying */
    }
  }
  return null;
}

interface NavScreenJSX {
  name: string;
  componentRef: string;
  options?: Record<string, unknown>;
  line: number;
}

function extractScreensFromNavigatorJsx(
  file: ParsedFile,
  navVarName: string,
): NavScreenJSX[] {
  const screens: NavScreenJSX[] = [];
  walk(file, {
    JSXElement(path: NodePath<JSXElement>) {
      const opening = path.node.openingElement;
      if (opening.name.type !== "JSXMemberExpression") return;
      const obj = opening.name.object;
      const prop = opening.name.property;
      if (obj.type !== "JSXIdentifier" || prop.type !== "JSXIdentifier") return;
      if (obj.name !== navVarName) return;
      if (prop.name !== "Screen") return;

      let name = "";
      let componentRef = "";
      const options: Record<string, unknown> = {};
      for (const attr of opening.attributes) {
        if (attr.type !== "JSXAttribute") continue;
        if (attr.name.type !== "JSXIdentifier") continue;
        const attrName = attr.name.name;
        const v = attr.value;
        if (attrName === "name" && v?.type === "StringLiteral") {
          name = v.value;
        } else if (attrName === "component" && v?.type === "JSXExpressionContainer") {
          if (v.expression.type === "Identifier") componentRef = v.expression.name;
        } else if (attrName === "options" && v?.type === "JSXExpressionContainer") {
          // Best effort: only literal object props matter here.
          if (v.expression.type === "ObjectExpression") {
            for (const p of v.expression.properties) {
              if (p.type === "ObjectProperty" && p.key.type === "Identifier") {
                if (p.value.type === "StringLiteral") options[p.key.name] = p.value.value;
                else if (p.value.type === "BooleanLiteral") options[p.key.name] = p.value.value;
              }
            }
          }
        }
      }

      // Render-prop form: <Stack.Screen name="X">{() => <Y />}</Stack.Screen>
      if (!componentRef) {
        for (const child of path.node.children) {
          if (child.type !== "JSXExpressionContainer") continue;
          const expr = child.expression;
          if (expr.type === "ArrowFunctionExpression" || expr.type === "FunctionExpression") {
            // body returns <Y/>
            const body = expr.body;
            const found = findFirstJsxIdentifier(body);
            if (found) {
              componentRef = found;
              break;
            }
          }
        }
      }

      if (name && componentRef) {
        screens.push({ name, componentRef, options, line: path.node.loc?.start?.line ?? 0 });
      }
    },
  });
  return screens;
}

function findFirstJsxIdentifier(node: import("@babel/types").Node | null | undefined): string | undefined {
  if (!node) return undefined;
  if (node.type === "JSXElement") {
    const open = node.openingElement;
    if (open.name.type === "JSXIdentifier") return open.name.name;
  }
  if (node.type === "BlockStatement") {
    for (const stmt of node.body) {
      if (stmt.type === "ReturnStatement" && stmt.argument) {
        const r = findFirstJsxIdentifier(stmt.argument);
        if (r) return r;
      }
    }
  }
  if (node.type === "ParenthesizedExpression") {
    return findFirstJsxIdentifier(node.expression);
  }
  return undefined;
}

interface ExtractedNavigator {
  type: NavigationNode["type"];
  navigatorName: string;
  screens: NavScreenJSX[];
  // Map of componentRef → resolved file path, where resolvable.
  componentSources: Map<string, string>;
}

// A "navigator-component function" is a function whose body returns a
// <X.Navigator>. Its identifier can be used as a `component` prop on a parent
// navigator's <Screen>, producing nested navigation. We collect these so the
// graph can model auth → tabs → stack nesting (the standard RN pattern).
interface NavigatorFunction {
  funcName: string;       // e.g. "ProfileNavigator"
  navigator: ExtractedNavigator;
}

function extractNavigatorFunctionsFromFile(
  file: ParsedFile,
  root: string,
): NavigatorFunction[] {
  const out: NavigatorFunction[] = [];
  const navs = extractNavigatorsFromFile(file, root);
  // Only useful if there are local navigator declarations in this file.
  if (navs.length === 0) return [];

  // Find function/const declarations whose body returns a <Y.Navigator>.
  // We attribute the function to whichever ExtractedNavigator matches that Y
  // (by navigatorName).
  walk(file, {
    FunctionDeclaration(path: NodePath<import("@babel/types").FunctionDeclaration>) {
      if (!path.node.id) return;
      const navVar = findNavigatorVarInBody(path.node.body);
      if (!navVar) return;
      const matched = navs.find((n) => n.navigatorName === navVar);
      if (matched) out.push({ funcName: path.node.id.name, navigator: matched });
    },
    VariableDeclarator(path: NodePath<VariableDeclarator>) {
      if (path.node.id.type !== "Identifier" || !path.node.init) return;
      if (
        path.node.init.type !== "ArrowFunctionExpression" &&
        path.node.init.type !== "FunctionExpression"
      ) {
        return;
      }
      const body = path.node.init.body;
      const navVar =
        body.type === "BlockStatement"
          ? findNavigatorVarInBody(body)
          : findNavigatorVarInExpr(body);
      if (!navVar) return;
      const matched = navs.find((n) => n.navigatorName === navVar);
      if (matched) out.push({ funcName: path.node.id.name, navigator: matched });
    },
  });

  return out;
}

function findNavigatorVarInBody(
  body: import("@babel/types").BlockStatement,
): string | undefined {
  for (const stmt of body.body) {
    if (stmt.type === "ReturnStatement" && stmt.argument) {
      const r = findNavigatorVarInExpr(stmt.argument);
      if (r) return r;
    }
  }
  return undefined;
}

function findNavigatorVarInExpr(
  expr: import("@babel/types").Node,
): string | undefined {
  if (expr.type === "JSXElement") {
    const open = expr.openingElement;
    // <X.Navigator> or wrapping a child <X.Navigator>
    if (
      open.name.type === "JSXMemberExpression" &&
      open.name.property.type === "JSXIdentifier" &&
      open.name.property.name === "Navigator" &&
      open.name.object.type === "JSXIdentifier"
    ) {
      return open.name.object.name;
    }
    for (const child of expr.children) {
      if (child.type === "JSXElement") {
        const r = findNavigatorVarInExpr(child);
        if (r) return r;
      }
      if (child.type === "JSXFragment") {
        for (const c of child.children) {
          if (c.type === "JSXElement") {
            const r = findNavigatorVarInExpr(c);
            if (r) return r;
          }
        }
      }
    }
  }
  if (expr.type === "ParenthesizedExpression") return findNavigatorVarInExpr(expr.expression);
  if (expr.type === "JSXFragment") {
    for (const c of expr.children) {
      if (c.type === "JSXElement") {
        const r = findNavigatorVarInExpr(c);
        if (r) return r;
      }
    }
  }
  return undefined;
}

function extractNavigatorsFromFile(file: ParsedFile, root: string): ExtractedNavigator[] {
  const imports = collectImports(file);
  const out: ExtractedNavigator[] = [];

  for (const { factory, varName } of imports.navFactories.values()) {
    const screens = extractScreensFromNavigatorJsx(file, varName);
    if (screens.length === 0) continue;

    const componentSources = new Map<string, string>();
    for (const s of screens) {
      const binding = imports.bindings.get(s.componentRef);
      if (!binding) continue;
      const resolved = tryResolveImport(file.path, binding.source, root);
      if (resolved) componentSources.set(s.componentRef, resolved);
    }

    out.push({
      type: NAV_FACTORY_TO_TYPE[factory] ?? "stack",
      navigatorName: varName,
      screens,
      componentSources,
    });
  }
  return out;
}

function hashGraph(tree: NavigationNode[], registry: Record<string, ScreenInfo>): string {
  const h = createHash("sha256");
  h.update(JSON.stringify(tree));
  for (const k of Object.keys(registry).sort()) {
    h.update("S:" + k + ":" + registry[k]!.path);
  }
  return h.digest("hex");
}

export interface BuildGraphOptions {
  // If provided, only re-parse these files; otherwise scan the whole project.
  changedFiles?: string[];
  // Previously cached graph (to honor screen registry positions when nothing changed).
  previous?: ProjectGraph;
}

export async function buildProjectGraph(
  root: string,
  opts: BuildGraphOptions = {},
): Promise<ProjectGraph> {
  const files = await collectSourceFiles(root);
  if (files.length === 0) {
    return {
      navigationTree: [],
      screenRegistry: {},
      rootScreen: "",
      nestedEntries: {},
      hash: createHash("sha256").update("EMPTY").digest("hex"),
    };
  }

  // Parse all source files once. (For large projects, mtime fast-path could
  // skip files that haven't changed; we keep this simple and correct here.)
  const parsed: ParsedFile[] = [];
  for (const f of files) {
    const p = await parseFile(f);
    if (p) parsed.push(p);
  }

  // Find all navigator declarations + their <Screen> children.
  const allNavigators: ExtractedNavigator[] = [];
  // Map: function name (e.g. "ProfileNavigator") → first screen of the
  // navigator it returns. Used to traverse nested navigators when a parent
  // navigator's <Screen component={ProfileNavigator}> is encountered.
  const navFunctionEntry = new Map<string, string>();
  for (const file of parsed) {
    const navs = extractNavigatorsFromFile(file, root);
    allNavigators.push(...navs);
    for (const nf of extractNavigatorFunctionsFromFile(file, root)) {
      const first = nf.navigator.screens[0]?.name;
      if (first) navFunctionEntry.set(nf.funcName, first);
    }
  }

  // Map screen name → component file path (best effort).
  const nameToPath: Record<string, string> = {};
  // Map screen name → first screen of the nested navigator referenced as its
  // component, when applicable. Drives BFS edges across navigator boundaries.
  const nestedEntries = new Map<string, string>();
  const tree: NavigationNode[] = [];

  for (const nav of allNavigators) {
    tree.push({
      type: nav.type,
      navigatorName: nav.navigatorName,
      screens: nav.screens.map((s) => ({
        name: s.name,
        componentRef: s.componentRef,
        options: s.options,
      })),
    });
    for (const s of nav.screens) {
      const path = nav.componentSources.get(s.componentRef);
      if (path) nameToPath[s.name] = path;
      const nestedFirst = navFunctionEntry.get(s.componentRef);
      if (nestedFirst) nestedEntries.set(s.name, nestedFirst);
    }
  }

  // Build screen registry by analyzing each component file we resolved.
  const screenRegistry: Record<string, ScreenInfo> = {};
  for (const [screenName, path] of Object.entries(nameToPath)) {
    const file = parsed.find((p) => p.path === path) ?? (await parseFile(path));
    if (!file) continue;
    try {
      const info = analyzeScreen(file, screenName, relative(root, path));
      screenRegistry[screenName] = info;
    } catch (err) {
      log.warn("screen analysis failed", { screen: screenName, error: (err as Error).message });
    }
  }

  // Root screen heuristic: first screen of the first navigator.
  const rootScreen = tree[0]?.screens[0]?.name ?? "";
  const hash = hashGraph(tree, screenRegistry);

  return {
    navigationTree: tree,
    screenRegistry,
    rootScreen,
    nestedEntries: Object.fromEntries(nestedEntries),
    hash,
  };
}

export function shortestPathToScreen(
  graph: ProjectGraph,
  target: string,
): string[] {
  // Treat all navigators as a flat union here; navigation can usually traverse
  // across nested navigators in react-navigation v7. For richer semantics we'd
  // model parent/child navigator nesting — not needed for the v2 milestone.
  if (!graph.rootScreen) return [];
  if (target === graph.rootScreen) return [graph.rootScreen];

  // BFS over an adjacency graph where each navigator gives complete connectivity
  // among its sibling screens.
  const adj = new Map<string, Set<string>>();
  const ensure = (n: string) => {
    if (!adj.has(n)) adj.set(n, new Set());
    return adj.get(n)!;
  };
  for (const nav of graph.navigationTree) {
    const names = nav.screens.map((s) => s.name);
    for (const a of names) {
      const set = ensure(a);
      for (const b of names) if (a !== b) set.add(b);
    }
  }
  // Add edges based on each screen's `navigations` (push/navigate calls).
  for (const [name, info] of Object.entries(graph.screenRegistry)) {
    for (const nav of info.navigations) {
      if (nav.target) ensure(name).add(nav.target);
    }
  }
  // Nested-navigator edges: a screen whose component is itself a Navigator
  // function transitions to that nested navigator's first screen.
  for (const [parent, firstChild] of Object.entries(graph.nestedEntries ?? {})) {
    ensure(parent).add(firstChild);
  }

  // BFS from rootScreen.
  const visited = new Set<string>([graph.rootScreen]);
  const queue: Array<[string, string[]]> = [[graph.rootScreen, [graph.rootScreen]]];
  while (queue.length > 0) {
    const [cur, path] = queue.shift()!;
    if (cur === target) return path;
    for (const next of adj.get(cur) ?? []) {
      if (visited.has(next)) continue;
      visited.add(next);
      queue.push([next, [...path, next]]);
    }
  }
  return [];
}
