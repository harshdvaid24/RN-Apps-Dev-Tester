// Action dispatcher: maps Action[] from the classifier to concrete shell calls.

import { promises as fs } from "node:fs";
import { join } from "node:path";
import type { Action, ProjectMeta, Target } from "../types.js";
import { run, runOrThrow } from "../utils/spawn.js";
import { log } from "../utils/logger.js";
import * as metro from "../drivers/metro.js";
import * as ios from "../drivers/ios.js";
import * as android from "../drivers/android.js";

export interface DispatchOptions {
  root: string;
  meta: ProjectMeta;
  target: Target;
}

export interface DispatchResult {
  action: Action;
  ok: boolean;
  durationMs: number;
  output?: string;
  error?: string;
}

async function findIosAppPath(root: string, scheme: string): Promise<string | undefined> {
  // RN xcodebuild output is typically under DerivedData; we look in
  // ios/build/Build/Products/Debug-iphonesimulator/<scheme>.app first since
  // that's the local-build target.
  const candidates = [
    join(root, "ios", "build", "Build", "Products", "Debug-iphonesimulator", `${scheme}.app`),
    join(root, "ios", "build", "Build", "Products", "Debug", `${scheme}.app`),
  ];
  for (const c of candidates) {
    try {
      await fs.access(c);
      return c;
    } catch {
      /* keep looking */
    }
  }
  return undefined;
}

async function findAndroidApkPath(root: string): Promise<string | undefined> {
  const c = join(root, "android", "app", "build", "outputs", "apk", "debug", "app-debug.apk");
  try {
    await fs.access(c);
    return c;
  } catch {
    return undefined;
  }
}

async function podInstall(opts: DispatchOptions): Promise<DispatchResult> {
  const start = Date.now();
  const r = await run("pod", ["install"], { cwd: join(opts.root, "ios"), timeoutMs: 600_000 });
  return {
    action: "POD_INSTALL",
    ok: r.exitCode === 0,
    durationMs: Date.now() - start,
    output: r.stdout.slice(-2000),
    error: r.exitCode !== 0 ? r.stderr.slice(-1000) : undefined,
  };
}

async function gradleSync(opts: DispatchOptions): Promise<DispatchResult> {
  const start = Date.now();
  const gradlew = join(opts.root, "android", "gradlew");
  const r = await run("./gradlew", ["help", "--quiet"], {
    cwd: join(opts.root, "android"),
    timeoutMs: 600_000,
  });
  return {
    action: "GRADLE_SYNC",
    ok: r.exitCode === 0,
    durationMs: Date.now() - start,
    output: r.stdout.slice(-2000),
    error: r.exitCode !== 0 ? r.stderr.slice(-1000) : undefined,
  };
}

async function rebuildIos(opts: DispatchOptions): Promise<DispatchResult> {
  const start = Date.now();
  const { meta, root, target } = opts;
  if (!meta.iosWorkspace || !meta.iosScheme) {
    return {
      action: "REBUILD_IOS",
      ok: false,
      durationMs: 0,
      error: "iosWorkspace or iosScheme missing in ProjectMeta",
    };
  }
  const args = [
    "-workspace",
    join("ios", meta.iosWorkspace),
    "-scheme",
    meta.iosScheme,
    "-configuration",
    "Debug",
    "-sdk",
    "iphonesimulator",
    "-destination",
    `platform=iOS Simulator,id=${target.udid}`,
    "-derivedDataPath",
    join("ios", "build"),
    "build",
  ];
  const r = await run("xcodebuild", args, { cwd: root, timeoutMs: 600_000 });
  return {
    action: "REBUILD_IOS",
    ok: r.exitCode === 0,
    durationMs: Date.now() - start,
    output: r.stdout.slice(-2000),
    error: r.exitCode !== 0 ? r.stderr.slice(-1000) : undefined,
  };
}

async function rebuildAndroid(opts: DispatchOptions): Promise<DispatchResult> {
  const start = Date.now();
  const r = await run("./gradlew", ["assembleDebug"], {
    cwd: join(opts.root, "android"),
    timeoutMs: 900_000,
  });
  return {
    action: "REBUILD_ANDROID",
    ok: r.exitCode === 0,
    durationMs: Date.now() - start,
    output: r.stdout.slice(-2000),
    error: r.exitCode !== 0 ? r.stderr.slice(-1000) : undefined,
  };
}

async function installIos(opts: DispatchOptions): Promise<DispatchResult> {
  const start = Date.now();
  const appPath = await findIosAppPath(opts.root, opts.meta.iosScheme);
  if (!appPath) {
    return {
      action: "INSTALL_IOS",
      ok: false,
      durationMs: Date.now() - start,
      error: ".app bundle not found — REBUILD_IOS first",
    };
  }
  await ios.install(opts.target.udid!, appPath);
  return { action: "INSTALL_IOS", ok: true, durationMs: Date.now() - start };
}

async function installAndroid(opts: DispatchOptions): Promise<DispatchResult> {
  const start = Date.now();
  const apk = await findAndroidApkPath(opts.root);
  if (!apk) {
    return {
      action: "INSTALL_ANDROID",
      ok: false,
      durationMs: Date.now() - start,
      error: "app-debug.apk not found — REBUILD_ANDROID first",
    };
  }
  await android.install(opts.target.serial!, apk);
  return { action: "INSTALL_ANDROID", ok: true, durationMs: Date.now() - start };
}

async function launchTarget(opts: DispatchOptions): Promise<DispatchResult> {
  const start = Date.now();
  if (opts.target.platform === "ios") {
    await ios.launch(opts.target.udid!, opts.meta.iosBundleId);
    return { action: "LAUNCH_IOS", ok: true, durationMs: Date.now() - start };
  }
  await android.launch(opts.target.serial!, opts.meta.androidApplicationId);
  return { action: "LAUNCH_ANDROID", ok: true, durationMs: Date.now() - start };
}

async function metroRestart(opts: DispatchOptions): Promise<DispatchResult> {
  const start = Date.now();
  // Best effort: ensure Metro is running. We don't aggressively kill an existing
  // instance because a different RN session may be using it.
  await metro.start(opts.root).catch((err) => {
    log.warn("metro start failed", { error: (err as Error).message });
  });
  return { action: "METRO_RESTART", ok: true, durationMs: Date.now() - start };
}

async function reload(opts: DispatchOptions): Promise<DispatchResult> {
  const start = Date.now();
  const ok = await metro.reload();
  if (ok) return { action: "RELOAD", ok: true, durationMs: Date.now() - start };
  // Fallback per platform.
  if (opts.target.platform === "android") {
    await android.reload(opts.target.serial!, opts.meta.androidApplicationId);
  }
  return { action: "RELOAD", ok: true, durationMs: Date.now() - start };
}

async function installDeps(opts: DispatchOptions): Promise<DispatchResult> {
  const start = Date.now();
  const cmd =
    opts.meta.packageManager === "yarn"
      ? "yarn"
      : opts.meta.packageManager === "pnpm"
        ? "pnpm"
        : opts.meta.packageManager === "bun"
          ? "bun"
          : "npm";
  const args = cmd === "npm" ? ["install"] : ["install"];
  const r = await run(cmd, args, { cwd: opts.root, timeoutMs: 600_000 });
  return {
    action: "INSTALL_DEPS",
    ok: r.exitCode === 0,
    durationMs: Date.now() - start,
    error: r.exitCode !== 0 ? r.stderr.slice(-1000) : undefined,
  };
}

export async function dispatchActions(
  actions: Action[],
  opts: DispatchOptions,
): Promise<DispatchResult[]> {
  const out: DispatchResult[] = [];
  for (const action of actions) {
    if (action === "NO_OP") continue;
    log.info("dispatch", { action, target: opts.target.id });
    let result: DispatchResult;
    switch (action) {
      case "INSTALL_DEPS":
        result = await installDeps(opts);
        break;
      case "POD_INSTALL":
        result = await podInstall(opts);
        break;
      case "GRADLE_SYNC":
        result = await gradleSync(opts);
        break;
      case "REBUILD_IOS":
        result = await rebuildIos(opts);
        break;
      case "REBUILD_ANDROID":
        result = await rebuildAndroid(opts);
        break;
      case "INSTALL_IOS":
        result = await installIos(opts);
        break;
      case "INSTALL_ANDROID":
        result = await installAndroid(opts);
        break;
      case "LAUNCH_IOS":
      case "LAUNCH_ANDROID":
        result = await launchTarget(opts);
        break;
      case "METRO_RESTART":
        result = await metroRestart(opts);
        break;
      case "RELOAD":
        result = await reload(opts);
        break;
      default:
        result = { action, ok: false, durationMs: 0, error: `unhandled action: ${action}` };
    }
    out.push(result);
    if (!result.ok) break;
  }
  return out;
}
