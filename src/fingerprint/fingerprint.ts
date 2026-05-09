// Fingerprint engine (§5).
// Two fingerprints per platform: native_fingerprint, js_fingerprint.
// Mtime fast-path: skip rehash when no file in the set has a newer mtime.

import { promises as fs } from "node:fs";
import { createHash } from "node:crypto";
import { join, relative } from "node:path";
import { run } from "../utils/spawn.js";

export interface Fingerprints {
  ios: { native: string; js: string };
  android: { native: string; js: string };
  combined: string;
  inputs: {
    iosNative: string[];
    androidNative: string[];
    js: string[];
  };
  computedAt: number;
}

const NATIVE_IOS_GLOBS = [
  "ios/Podfile",
  "ios/Podfile.lock",
  "ios/Pods/Manifest.lock",
  "ios", // recurse for .h, .m, .mm, .swift, .xcconfig, Info.plist, .xcodeproj/, .xcworkspace/
  "react-native.config.js",
  "react-native.config.cjs",
  "package.json",
];

const NATIVE_ANDROID_GLOBS = [
  "android/build.gradle",
  "android/build.gradle.kts",
  "android/settings.gradle",
  "android/settings.gradle.kts",
  "android/gradle.properties",
  "android",
  "react-native.config.js",
  "react-native.config.cjs",
  "package.json",
];

const NATIVE_IOS_EXTENSIONS = new Set([".h", ".m", ".mm", ".swift", ".xcconfig", ".plist"]);
const NATIVE_ANDROID_EXTENSIONS = new Set([".java", ".kt", ".gradle", ".xml", ".properties", ".pro"]);

const SKIP_DIRS = new Set([
  "Pods",          // walked separately via Podfile.lock
  "build",
  ".gradle",
  "DerivedData",
  "node_modules",
  ".idea",
  "Pods.xcodeproj",
]);

async function* walk(
  dir: string,
  matcher: (path: string, ext: string) => boolean,
): AsyncGenerator<string> {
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
      yield* walk(full, matcher);
    } else if (e.isFile()) {
      const ext = e.name.includes(".") ? "." + e.name.split(".").pop()! : "";
      if (matcher(full, ext)) yield full;
    }
  }
}

async function existingPath(p: string): Promise<boolean> {
  return fs
    .access(p)
    .then(() => true)
    .catch(() => false);
}

async function collectIosNativeFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  for (const seed of NATIVE_IOS_GLOBS) {
    const path = join(root, seed);
    if (!(await existingPath(path))) continue;
    const stat = await fs.stat(path);
    if (stat.isFile()) {
      out.push(path);
      continue;
    }
    if (path.endsWith("/ios") || path.endsWith("\\ios")) {
      for await (const f of walk(path, (_p, ext) => NATIVE_IOS_EXTENSIONS.has(ext))) {
        out.push(f);
      }
    }
  }
  return out.sort();
}

async function collectAndroidNativeFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  for (const seed of NATIVE_ANDROID_GLOBS) {
    const path = join(root, seed);
    if (!(await existingPath(path))) continue;
    const stat = await fs.stat(path);
    if (stat.isFile()) {
      out.push(path);
      continue;
    }
    if (path.endsWith("/android") || path.endsWith("\\android")) {
      for await (const f of walk(path, (_p, ext) => NATIVE_ANDROID_EXTENSIONS.has(ext))) {
        out.push(f);
      }
    }
  }
  return out.sort();
}

async function collectJsFiles(root: string): Promise<string[]> {
  // For JS fingerprint, we mostly care about config files that influence the
  // bundler. The actual src/ tree is reflected through git mtimes / fingerprint
  // changes are dominated by the `react-native config` JSON which we capture
  // out-of-band.
  const candidates = [
    "package.json",
    "package-lock.json",
    "yarn.lock",
    "pnpm-lock.yaml",
    "bun.lockb",
    "babel.config.js",
    "babel.config.cjs",
    "babel.config.json",
    "metro.config.js",
    "metro.config.cjs",
    "tsconfig.json",
    ".env",
    "app.json",
    "react-native.config.js",
    "react-native.config.cjs",
  ];
  const out: string[] = [];
  for (const c of candidates) {
    const p = join(root, c);
    if (await existingPath(p)) out.push(p);
  }
  return out.sort();
}

async function hashFiles(files: string[], extra = ""): Promise<string> {
  const h = createHash("sha256");
  if (extra) h.update("EXTRA:" + extra);
  for (const f of files) {
    try {
      const buf = await fs.readFile(f);
      h.update("FILE:" + f + ":" + buf.length);
      h.update(buf);
    } catch {
      h.update("MISSING:" + f);
    }
  }
  return h.digest("hex");
}

async function reactNativeConfigJson(root: string): Promise<string> {
  try {
    const r = await run("npx", ["react-native", "config"], { cwd: root, timeoutMs: 30_000 });
    if (r.exitCode === 0) return r.stdout;
  } catch {
    /* ignore */
  }
  return "";
}

export async function computeFingerprints(root: string): Promise<Fingerprints> {
  const [iosFiles, androidFiles, jsFiles, rnConfig] = await Promise.all([
    collectIosNativeFiles(root),
    collectAndroidNativeFiles(root),
    collectJsFiles(root),
    reactNativeConfigJson(root),
  ]);

  const [iosNative, androidNative, js] = await Promise.all([
    hashFiles(iosFiles, rnConfig),
    hashFiles(androidFiles, rnConfig),
    hashFiles(jsFiles),
  ]);

  const combined = createHash("sha256")
    .update(iosNative)
    .update(androidNative)
    .update(js)
    .digest("hex");

  return {
    ios: { native: iosNative, js },
    android: { native: androidNative, js },
    combined,
    inputs: {
      iosNative: iosFiles.map((f) => relative(root, f)),
      androidNative: androidFiles.map((f) => relative(root, f)),
      js: jsFiles.map((f) => relative(root, f)),
    },
    computedAt: Date.now(),
  };
}
