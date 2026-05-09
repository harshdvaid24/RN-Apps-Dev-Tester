// Feature scope detection (§9.5).
// Two paths: from git diff (preferred) or from Claude's hint + recent mtimes.

import { promises as fs } from "node:fs";
import { join, relative, resolve } from "node:path";
import { createHash } from "node:crypto";
import type { FeatureScope, ProjectGraph } from "../types.js";
import { run } from "../utils/spawn.js";
import { shortestPathToScreen } from "./project-graph.js";

const RECENT_MTIME_WINDOW_MS = 30 * 60 * 1000;

async function gitDiffFiles(root: string, gitRef?: string): Promise<string[]> {
  const args = gitRef ? ["diff", "--name-only", gitRef] : ["diff", "--name-only", "HEAD"];
  const r = await run("git", args, { cwd: root, timeoutMs: 15_000 }).catch(() => null);
  if (!r || r.exitCode !== 0) return [];
  const tracked = r.stdout.split("\n").map((l) => l.trim()).filter((l) => l.length > 0);

  // Also include untracked (working-tree-only) modifications.
  const r2 = await run("git", ["status", "--porcelain"], { cwd: root, timeoutMs: 5_000 }).catch(
    () => null,
  );
  if (r2 && r2.exitCode === 0) {
    for (const line of r2.stdout.split("\n")) {
      const m = line.match(/^...(.+)$/);
      if (m && m[1]) tracked.push(m[1].trim());
    }
  }

  return [...new Set(tracked)];
}

async function recentlyModifiedFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  const cutoff = Date.now() - RECENT_MTIME_WINDOW_MS;
  const visit = async (dir: string) => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (
        e.name === "node_modules" ||
        e.name === "ios" ||
        e.name === "android" ||
        e.name === ".git" ||
        e.name === "dist" ||
        e.name === "build"
      ) {
        continue;
      }
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        await visit(full);
      } else if (e.isFile()) {
        try {
          const stat = await fs.stat(full);
          if (stat.mtimeMs >= cutoff) out.push(relative(root, full));
        } catch {
          /* skip */
        }
      }
    }
  };
  await visit(root);
  return out;
}

function mapFilesToScreens(
  files: string[],
  graph: ProjectGraph,
  hint: string | undefined,
): string[] {
  const screensAffected = new Set<string>();

  // Reverse lookup: for each registered screen, see if any changed file equals
  // the screen's source path (relative comparison).
  for (const file of files) {
    for (const [name, info] of Object.entries(graph.screenRegistry)) {
      if (file === info.path || file.endsWith(info.path)) {
        screensAffected.add(name);
      }
    }
  }

  // If we still have nothing and have a hint, keyword-match.
  if (screensAffected.size === 0 && hint) {
    const lower = hint.toLowerCase();
    const tokens = lower.split(/\s+/).filter((t) => t.length >= 3);
    for (const [name] of Object.entries(graph.screenRegistry)) {
      const lname = name.toLowerCase();
      if (tokens.some((t) => lname.includes(t))) screensAffected.add(name);
    }
  }

  return [...screensAffected];
}

function classifyFile(file: string): "screen" | "store" | "other" {
  if (/^src\/store\//.test(file) || /\/(slice|reducer|store)\.(t|j)sx?$/.test(file)) return "store";
  if (/^src\/screens\//.test(file) || /Screen\.(t|j)sx$/.test(file)) return "screen";
  return "other";
}

function hashScope(scope: Omit<FeatureScope, "hash">): string {
  return createHash("sha256")
    .update(JSON.stringify(scope))
    .digest("hex");
}

export interface DetectScopeOptions {
  root: string;
  graph: ProjectGraph;
  gitRef?: string;
  description?: string;
}

export async function detectFeatureScope(opts: DetectScopeOptions): Promise<FeatureScope> {
  const { root, graph, gitRef, description } = opts;

  let files = await gitDiffFiles(root, gitRef);
  if (files.length === 0) {
    files = await recentlyModifiedFiles(root);
  }

  // Keep relative paths and filter out the MCP's own state/audit/log artifacts
  // (otherwise they get classified as application changes and trigger spurious
  // rebuilds).
  const filesChanged = files
    .map((f) => f.replace(/^\.\//, ""))
    .filter((f) => !f.startsWith(".rn-mcp/") && f !== ".rn-mcp");
  const storeChanges = filesChanged.filter((f) => classifyFile(f) === "store");
  const screensAffected = mapFilesToScreens(filesChanged, graph, description);

  // Choose entry screen: prefer rootScreen; navigation path = shortest path to
  // the first affected screen.
  const featureScreen = screensAffected[0] ?? "";
  const navigationPath =
    featureScreen && graph.rootScreen
      ? shortestPathToScreen(graph, featureScreen)
      : graph.rootScreen
        ? [graph.rootScreen]
        : [];

  const partial = {
    filesChanged,
    screensAffected,
    storeChanges,
    entryScreen: graph.rootScreen,
    navigationPath: navigationPath.length > 0 ? navigationPath : graph.rootScreen ? [graph.rootScreen] : [],
  };

  return { ...partial, hash: hashScope(partial) };
}
