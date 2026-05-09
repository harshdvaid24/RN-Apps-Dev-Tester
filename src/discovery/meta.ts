// ProjectMeta probing — read package.json, react-native config, gradle, ios
// project files; classify the navigation/form/schema libraries from deps.

import { promises as fs } from "node:fs";
import { join } from "node:path";
import type { ProjectMeta } from "../types.js";
import { run } from "../utils/spawn.js";
import { log } from "../utils/logger.js";

interface PkgJson {
  name?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

async function readPkg(root: string): Promise<PkgJson> {
  const raw = await fs.readFile(join(root, "package.json"), "utf8");
  return JSON.parse(raw) as PkgJson;
}

async function detectPackageManager(root: string): Promise<ProjectMeta["packageManager"]> {
  const exists = async (p: string) => fs.access(join(root, p)).then(() => true).catch(() => false);
  if (await exists("bun.lockb")) return "bun";
  if (await exists("pnpm-lock.yaml")) return "pnpm";
  if (await exists("yarn.lock")) return "yarn";
  return "npm";
}

function classifyNavLib(deps: Record<string, string>): ProjectMeta["navigationLib"] {
  if (deps["expo-router"]) return "expo-router";
  const native = deps["@react-navigation/native"];
  if (!native) return deps["@react-navigation/native-stack"] ? "react-navigation-v7" : "none";
  if (/^[\^~]?7\./.test(native)) return "react-navigation-v7";
  if (/^[\^~]?6\./.test(native)) return "react-navigation-v6";
  return "custom";
}

function classifyFormLib(deps: Record<string, string>): ProjectMeta["formLib"] {
  if (deps["react-hook-form"]) return "react-hook-form";
  if (deps["formik"]) return "formik";
  return "none";
}

function classifySchemaLib(deps: Record<string, string>): ProjectMeta["schemaLib"] {
  if (deps["zod"]) return "zod";
  if (deps["yup"]) return "yup";
  return "none";
}

function normalizeVersion(spec: string | undefined): string {
  if (!spec) return "0.0.0";
  // Accept "0.81.4", "^0.81.4", "~0.81.4", "0.81.4-rc.0".
  const m = spec.match(/(\d+\.\d+\.\d+)/);
  return m?.[1] ?? "0.0.0";
}

export function compareSemver(a: string, b: string): number {
  const pa = a.split(".").map((n) => parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const av = pa[i] ?? 0;
    const bv = pb[i] ?? 0;
    if (av !== bv) return av - bv;
  }
  return 0;
}

async function detectIosBundleId(root: string): Promise<string> {
  // Try Info.plist first.
  try {
    const iosDir = join(root, "ios");
    const entries = await fs.readdir(iosDir, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const plist = join(iosDir, e.name, "Info.plist");
      try {
        const raw = await fs.readFile(plist, "utf8");
        const m = raw.match(/<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/);
        if (m && m[1] && !m[1].includes("$(")) return m[1];
      } catch {
        /* keep looking */
      }
    }
    // Fall back to project.pbxproj.
    for (const e of entries) {
      if (!e.name.endsWith(".xcodeproj")) continue;
      const pbx = join(iosDir, e.name, "project.pbxproj");
      try {
        const raw = await fs.readFile(pbx, "utf8");
        const m = raw.match(/PRODUCT_BUNDLE_IDENTIFIER\s*=\s*"?([^";\n]+)"?\s*;/);
        if (m && m[1]) return m[1];
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* no ios dir */
  }
  return "unknown";
}

async function detectIosScheme(root: string): Promise<{ scheme: string; workspace: string }> {
  try {
    const iosDir = join(root, "ios");
    const entries = await fs.readdir(iosDir, { withFileTypes: true });
    let workspace = "";
    let scheme = "";
    for (const e of entries) {
      if (e.name.endsWith(".xcworkspace")) workspace = e.name;
      if (e.name.endsWith(".xcodeproj")) scheme = e.name.replace(/\.xcodeproj$/, "");
    }
    return { scheme, workspace };
  } catch {
    return { scheme: "", workspace: "" };
  }
}

async function detectAndroidApplicationId(root: string): Promise<string> {
  try {
    const buildGradle = join(root, "android", "app", "build.gradle");
    const raw = await fs.readFile(buildGradle, "utf8");
    const m = raw.match(/applicationId\s+["']([^"']+)["']/);
    if (m && m[1]) return m[1];
  } catch {
    /* fall through */
  }
  try {
    const ktsGradle = join(root, "android", "app", "build.gradle.kts");
    const raw = await fs.readFile(ktsGradle, "utf8");
    const m = raw.match(/applicationId\s*=\s*["']([^"']+)["']/);
    if (m && m[1]) return m[1];
  } catch {
    /* fall through */
  }
  return "unknown";
}

async function detectHermes(root: string): Promise<boolean> {
  // Podfile typically has `:hermes_enabled => true` (RN < 0.74) OR
  // ENV['USE_HERMES'] is read by react-native scripts. RN 0.81.4 default = true.
  try {
    const podfile = await fs.readFile(join(root, "ios", "Podfile"), "utf8");
    if (/USE_HERMES.*=.*0/.test(podfile) || /hermes_enabled\s*=>\s*false/.test(podfile)) {
      return false;
    }
  } catch {
    /* ignore */
  }
  try {
    const props = await fs.readFile(join(root, "android", "gradle.properties"), "utf8");
    if (/hermesEnabled\s*=\s*false/.test(props)) return false;
  } catch {
    /* ignore */
  }
  return true;
}

async function detectNewArch(root: string): Promise<boolean> {
  try {
    const props = await fs.readFile(join(root, "android", "gradle.properties"), "utf8");
    if (/newArchEnabled\s*=\s*true/.test(props)) return true;
  } catch {
    /* ignore */
  }
  // RN 0.81 defaults New Arch on; assume true unless explicitly disabled.
  return true;
}

async function detectAutolinking(root: string): Promise<{ pods: string[]; android: string[] }> {
  try {
    const r = await run("npx", ["react-native", "config"], {
      cwd: root,
      timeoutMs: 30_000,
    });
    if (r.exitCode !== 0) return { pods: [], android: [] };
    const cfg = JSON.parse(r.stdout) as {
      dependencies?: Record<string, { platforms?: { ios?: unknown; android?: unknown } }>;
    };
    const pods: string[] = [];
    const android: string[] = [];
    for (const [name, dep] of Object.entries(cfg.dependencies ?? {})) {
      if (dep.platforms?.ios) pods.push(name);
      if (dep.platforms?.android) android.push(name);
    }
    return { pods: pods.sort(), android: android.sort() };
  } catch (err) {
    log.warn("autolinking detection failed", { error: (err as Error).message });
    return { pods: [], android: [] };
  }
}

export async function probeProjectMeta(root: string): Promise<ProjectMeta> {
  const pkg = await readPkg(root);
  const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
  const rnVersion = normalizeVersion(deps["react-native"]);

  const [
    packageManager,
    { scheme, workspace },
    iosBundleId,
    androidApplicationId,
    hermesEnabled,
    rnNewArch,
    autolinks,
  ] = await Promise.all([
    detectPackageManager(root),
    detectIosScheme(root),
    detectIosBundleId(root),
    detectAndroidApplicationId(root),
    detectHermes(root),
    detectNewArch(root),
    detectAutolinking(root),
  ]);

  const monorepo = await fs
    .access(join(root, "..", "package.json"))
    .then(() => true)
    .catch(() => false);

  const patchPackage = await fs
    .access(join(root, "patches"))
    .then(() => true)
    .catch(() => false);

  return {
    rnVersion,
    rnNewArch,
    hermesEnabled,
    jsEntryPoint: "index.js",
    iosScheme: scheme,
    iosWorkspace: workspace,
    iosBundleId,
    androidApplicationId,
    packageManager,
    monorepo,
    patchPackage,
    autolinkedPods: autolinks.pods,
    autolinkedAndroid: autolinks.android,
    navigationLib: classifyNavLib(deps),
    formLib: classifyFormLib(deps),
    schemaLib: classifySchemaLib(deps),
  };
}
