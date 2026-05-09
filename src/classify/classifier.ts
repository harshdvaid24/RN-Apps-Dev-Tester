// Change classifier (§3, §6).
// Given a list of changed files (relative to project root), return per-platform
// action lists with reasons. Defaults to REBUILD when uncertain (§3 default rule).

import type { Action, ClassificationResult } from "../types.js";

interface Rule {
  match: (path: string) => boolean;
  ios: Action[];
  android: Action[];
  reason: string;
}

const RULES: Rule[] = [
  // Native iOS sources & config
  {
    match: (p) => /^ios\/.+\.(h|m|mm|swift)$/.test(p),
    ios: ["REBUILD_IOS"],
    android: [],
    reason: "iOS native source changed",
  },
  {
    match: (p) => /^ios\/.+(Info\.plist|\.entitlements|\.xcconfig)$/.test(p),
    ios: ["REBUILD_IOS"],
    android: [],
    reason: "iOS native config changed",
  },
  {
    match: (p) => /^ios\/[^/]+\.xcodeproj\//.test(p) || /^ios\/[^/]+\.xcworkspace\//.test(p),
    ios: ["REBUILD_IOS"],
    android: [],
    reason: "Xcode project file changed",
  },
  {
    match: (p) => p === "ios/Podfile" || p === "ios/Podfile.lock",
    ios: ["POD_INSTALL", "REBUILD_IOS"],
    android: [],
    reason: "Pod graph changed",
  },
  // Android native
  {
    match: (p) => /^android\/.+\.(java|kt)$/.test(p),
    ios: [],
    android: ["REBUILD_ANDROID"],
    reason: "Android native source changed",
  },
  {
    match: (p) => /^android\/.+\.(gradle|gradle\.kts)$/.test(p) || p === "android/gradle.properties",
    ios: [],
    android: ["GRADLE_SYNC", "REBUILD_ANDROID"],
    reason: "Gradle build script changed",
  },
  {
    match: (p) => /^android\/app\/src\/.+\/AndroidManifest\.xml$/.test(p),
    ios: [],
    android: ["REBUILD_ANDROID"],
    reason: "AndroidManifest changed",
  },
  {
    match: (p) => /^android\/app\/src\/.+\/res\//.test(p),
    ios: [],
    android: ["REBUILD_ANDROID"],
    reason: "Android native resources changed",
  },
  // Cross-platform
  {
    match: (p) => p === "react-native.config.js" || p === "react-native.config.cjs",
    ios: ["POD_INSTALL", "REBUILD_IOS"],
    android: ["GRADLE_SYNC", "REBUILD_ANDROID"],
    reason: "Autolinking config changed",
  },
  {
    match: (p) => p === "babel.config.js" || p === "babel.config.cjs" || p === "metro.config.js" || p === "metro.config.cjs" || p === "tsconfig.json",
    ios: ["METRO_RESTART"],
    android: ["METRO_RESTART"],
    reason: "Bundler config changed",
  },
  {
    match: (p) => p === ".env",
    ios: ["METRO_RESTART"],
    android: ["METRO_RESTART"],
    reason: "Env file changed (read at bundle time)",
  },
  {
    match: (p) => p === "app.json",
    ios: ["REBUILD_IOS"],
    android: ["REBUILD_ANDROID"],
    reason: "App display name / bundle id may have changed",
  },
  {
    match: (p) => /^patches\/.*\.patch$/.test(p),
    ios: ["POD_INSTALL", "REBUILD_IOS"],
    android: ["GRADLE_SYNC", "REBUILD_ANDROID"],
    reason: "Patch file changed (conservative: rebuild)",
  },
  // Pure JS / assets — handled by Fast Refresh / Metro
  {
    match: (p) => /\.(jsx?|tsx?)$/.test(p) && !p.startsWith("ios/") && !p.startsWith("android/"),
    ios: ["RELOAD"],
    android: ["RELOAD"],
    reason: "JS/TS source changed (RELOAD via Metro)",
  },
  {
    match: (p) => /\.(json|svg|png|jpg|jpeg|webp|ttf|otf)$/.test(p) && !p.startsWith("ios/") && !p.startsWith("android/"),
    ios: ["RELOAD"],
    android: ["RELOAD"],
    reason: "JS-side asset changed",
  },
];

export interface ClassifyOptions {
  // Whether autolinking JSON content changed (computed by classifier caller from
  // `react-native config` output). When true, package.json deltas escalate to
  // POD_INSTALL+REBUILD / GRADLE_SYNC+REBUILD instead of METRO_RESTART.
  autolinkingChanged?: boolean;
  // Whether package.json deps changed since last build.
  depsChanged?: boolean;
  // Whether Metro is currently running.
  metroRunning?: boolean;
}

function dedupePreserveOrder(actions: Action[]): Action[] {
  const seen = new Set<Action>();
  const out: Action[] = [];
  for (const a of actions) {
    if (!seen.has(a)) {
      seen.add(a);
      out.push(a);
    }
  }
  return out;
}

export function classifyChanges(
  changedFiles: string[],
  opts: ClassifyOptions = {},
): ClassificationResult {
  const ios: Action[] = [];
  const android: Action[] = [];
  const reasons: string[] = [];

  if (changedFiles.length === 0) {
    return { ios: ["NO_OP"], android: ["NO_OP"], reasons: ["No changes detected"] };
  }

  for (const file of changedFiles) {
    let matched = false;
    for (const rule of RULES) {
      if (rule.match(file)) {
        ios.push(...rule.ios);
        android.push(...rule.android);
        reasons.push(`${file}: ${rule.reason}`);
        matched = true;
        break;
      }
    }
    if (!matched) {
      // Default rule (§3): when uncertain, rebuild.
      ios.push("REBUILD_IOS");
      android.push("REBUILD_ANDROID");
      reasons.push(`${file}: unrecognized → conservative rebuild`);
    }
  }

  // package.json escalation (§3 row 5/6).
  if (opts.depsChanged) {
    if (opts.autolinkingChanged) {
      ios.push("POD_INSTALL", "REBUILD_IOS");
      android.push("GRADLE_SYNC", "REBUILD_ANDROID");
      reasons.push("package.json: deps + autolinking JSON changed → native rebuild");
    } else {
      ios.push("INSTALL_DEPS", "METRO_RESTART");
      android.push("INSTALL_DEPS", "METRO_RESTART");
      reasons.push("package.json: deps changed (JS-only) → INSTALL_DEPS + METRO_RESTART");
    }
  }

  // Metro not running (§3 special case).
  if (opts.metroRunning === false) {
    if (!ios.includes("METRO_RESTART") && !ios.includes("REBUILD_IOS")) {
      ios.push("METRO_RESTART");
    }
    if (!android.includes("METRO_RESTART") && !android.includes("REBUILD_ANDROID")) {
      android.push("METRO_RESTART");
    }
    reasons.push("Metro not running → upgrade to METRO_RESTART minimum");
  }

  // Empty bucket means NO_OP for that platform.
  const iosFinal = ios.length === 0 ? (["NO_OP"] as Action[]) : dedupePreserveOrder(ios);
  const androidFinal = android.length === 0 ? (["NO_OP"] as Action[]) : dedupePreserveOrder(android);

  return { ios: iosFinal, android: androidFinal, reasons };
}
