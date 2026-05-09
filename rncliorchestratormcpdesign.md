# RN CLI Orchestrator MCP — Design Document (v2)

**Status:** v2 Design (supersedes v1)
**Author:** Harsh
**Last updated:** 2026-05-09
**Target:** macOS, React Native CLI (bare, no Expo), RN 0.81.4+, local-only stdio MCP

---

## Changelog from v1

- **Sequential** target runs, not parallel. One sim/emu at a time.
- **RN 0.81.4+ only.** Drops version-matrix complexity. Assumes New Architecture available, Hermes default, modern simctl flags.
- **Test plans are derived from code by the MCP**, not written by Claude. New Code Analyzer + Test Plan Generator components.
- **`rn.test.feature` is the primary loop tool.** Claude writes a feature, calls this once, MCP runs the entire iterative test/fix-context cycle.

---

## 1. Problem Statement

Claude Code can write code, but in a React Native CLI workflow it cannot:

1. Decide rebuild-vs-reload per change.
2. Drive a simulator/emulator end-to-end through the app it just built.
3. **Figure out *what to test* from the code it just wrote.** This is the v2 focus.

The dev/test/fix loop should look like: "Claude, build feature X" → Claude writes code → MCP detects what changed, derives a test plan from the code, runs it, returns either "pass" or structured failure context → Claude patches → MCP re-runs. Claude never narrates screenshots, never hand-writes test flows.

---

## 2. Goals & Non-Goals

### v2 Goals
- **G1.** Smart classification: any code change → minimum action required.
- **G2.** **Sequential** runs across iPhone sim → iPad sim → Android emu. One target at a time.
- **G3.** Auto-derive project metadata from `package.json`, `react-native.config.js`, `app.json`, `Podfile.lock`, gradle files. Refuse projects on RN < 0.81.4.
- **G4.** **Read code (AST + git diff) to generate test plans.** Navigation path, input data, screen flow — all inferred.
- **G5.** stdio-only, local, full audit log, zero outbound network.
- **G6.** Idempotent: no-change call is sub-second.
- **G7.** Loop convergence: `rn.test.feature` returns either `converged: true` or actionable fix context — never opaque pass/fail.

### v2 Non-Goals
- Real-device deployment (v3).
- Web/macOS/visionOS targets.
- Expo. RN CLI bare only.
- Multi-project monorepos with multiple RN apps.
- RN < 0.81.4. Refuse with a clear error.
- **Parallel** target execution. Sequential by design.

---

## 3. Decision Matrix — Rebuild vs Reload

Given a set of changed files since last successful build, classify the action required.

| Change Pattern | iOS Action | Android Action | Why |
|---|---|---|---|
| `**/*.{js,jsx,ts,tsx}` outside `ios/`, `android/` | `RELOAD` | `RELOAD` | Fast Refresh; manual reload only on hook/context exports |
| Assets (`json,svg,png,jpg,webp,ttf,otf`) | `RELOAD` | `RELOAD` | Metro picks up |
| `babel.config.js`, `metro.config.js`, `tsconfig.json` | `METRO_RESTART` | `METRO_RESTART` | Bundler config |
| `.env` (with `react-native-dotenv`) | `METRO_RESTART` | `METRO_RESTART` | Read at bundle time |
| `package.json` deps changed, **autolinking JSON unchanged** | `METRO_RESTART` | `METRO_RESTART` | JS-only dep |
| `package.json` deps changed, **autolinking JSON changed** | `POD_INSTALL` + `REBUILD_IOS` | `GRADLE_SYNC` + `REBUILD_ANDROID` | Native module added/removed |
| `react-native.config.js` | `POD_INSTALL` + `REBUILD_IOS` | `GRADLE_SYNC` + `REBUILD_ANDROID` | Autolinking config |
| `ios/Podfile`, `ios/Podfile.lock` | `POD_INSTALL` + `REBUILD_IOS` | (no-op) | Pod graph changed |
| `ios/**/*.{h,m,mm,swift}` | `REBUILD_IOS` | (no-op) | Native iOS source |
| `ios/**/Info.plist`, entitlements, xcconfig | `REBUILD_IOS` | (no-op) | iOS native config |
| `ios/<App>.xcodeproj/**`, `.xcworkspace/**` | `REBUILD_IOS` | (no-op) | Project file |
| `android/**/*.{java,kt}` | (no-op) | `REBUILD_ANDROID` | Native Android source |
| `android/**/*.gradle`, `gradle.properties` | (no-op) | `GRADLE_SYNC` + `REBUILD_ANDROID` | Build script |
| `android/app/src/**/AndroidManifest.xml` | (no-op) | `REBUILD_ANDROID` | Manifest |
| `android/app/src/**/res/**` | (no-op) | `REBUILD_ANDROID` | Native resources |
| `app.json` `displayName`/`name` | `REBUILD_IOS` | `REBUILD_ANDROID` | Bundle/package ID |
| Hermes flag flip | `REBUILD_IOS` | `REBUILD_ANDROID` | Engine swap |
| `patches/*.patch` | Conditional | Conditional | Inspect patch contents |

**Default rule when uncertain:** rebuild.
**Special case:** Metro not running → all paths upgrade to at least `METRO_RESTART`.

---

## 4. Architecture (v2)

```
┌────────────────────────────────────────────────────────────────────────┐
│                    Claude Code (stdio client)                          │
└──────────────────────────────┬─────────────────────────────────────────┘
                               │ MCP / stdio
┌──────────────────────────────▼─────────────────────────────────────────┐
│              rn-cli-orchestrator-mcp (this server)                     │
│                                                                        │
│   ┌──────────────┐   ┌─────────────────┐   ┌──────────────────────┐    │
│   │ Project      │   │ Code Analyzer   │   │ Test Plan Generator  │    │
│   │ Discovery    │──▶│ (AST, nav tree, │──▶│ (navigation path,    │    │
│   │              │   │  git diff scope)│   │  input data, asserts)│    │
│   └──────┬───────┘   └─────────────────┘   └──────────┬───────────┘    │
│          │                                            │                │
│   ┌──────▼───────┐   ┌─────────────────┐              │                │
│   │ Fingerprint  │──▶│ Classifier      │              │                │
│   │ Engine       │   │ (rebuild/reload)│              │                │
│   └──────────────┘   └────────┬────────┘              │                │
│                               │                       │                │
│                       ┌───────▼───────────────────────▼────────┐       │
│                       │       Sequential Test Runner           │       │
│                       │   target 1 → target 2 → target 3       │       │
│                       │   (fail-fast or run-all configurable)  │       │
│                       └───────────────────┬────────────────────┘       │
│                                           │                            │
│   ┌─────────────────┐   ┌─────────────────▼──────┐   ┌──────────────┐  │
│   │ Action          │   │ UI Driver              │   │ Failure      │  │
│   │ Dispatcher      │──▶│ (idb / adb /           │──▶│ Analyzer     │  │
│   │ (build/install/ │   │  uiautomator)          │   │ (a11y +      │  │
│   │  launch/reload) │   │                        │   │  logs +      │  │
│   └─────────────────┘   └────────────────────────┘   │  source map) │  │
│                                                      └──────┬───────┘  │
│                                                             │          │
│   ┌─────────────────┐   ┌────────────────────┐   ┌──────────▼───────┐  │
│   │ State Store     │   │ Audit Log          │   │ Fix Context      │  │
│   │ .rn-mcp/        │   │ .rn-mcp/audit.jsonl│   │ (returned to     │  │
│   │  state.json     │   │                    │   │  Claude)         │  │
│   └─────────────────┘   └────────────────────┘   └──────────────────┘  │
└────────────────────────────────────────────────────────────────────────┘
```

The two new boxes (Code Analyzer + Test Plan Generator) are the v2 intelligence layer. They run between fingerprinting and the action dispatcher, and they take a feature scope (from git diff or Claude's description) and produce a deterministic, replayable test plan.

---

## 5. Fingerprint Engine (summarized)

- Two fingerprints per platform: `native_fingerprint`, `js_fingerprint`.
- Hash inputs: `package.json` deps + `react-native config` JSON output + native source/config files.
- Mtime fast-path: skip rehash when no file in the set has a newer mtime.
- Subsequent runs: ~30ms.

---

## 6. Change Classifier (summarized)

- Compares current fingerprints to last-build state.
- Returns `{ ios: Action[], android: Action[], reasons: string[] }`.
- `rn.classify` exposes dry-run for debugging.

---

## 7. Sequential Target Manager

### 7.1 Default targets (RN 0.81.4+)

| Slot | Default | Notes |
|---|---|---|
| iOS phone | `iPhone 16` | First available; falls back to `iPhone 15 Pro`, `iPhone 14` |
| iOS tablet | `iPad Pro 13-inch (M4)` | Falls back to `iPad Pro 12.9-inch (6th gen)`, `iPad Air (5th gen)` |
| Android | First booted emulator OR `Pixel_7_API_34` AVD | Must be API 33+ for RN 0.81.4 New Arch |

User overrides via `.rn-mcp/config.json`.

### 7.2 Sequential execution model

```
  ┌──────────────┐    ┌──────────────┐    ┌──────────────┐
  │ iPhone 16    │───▶│ iPad Pro 13  │───▶│ Pixel 7      │
  │ build/install│    │ install only │    │ build/install│
  │ run plan     │    │ run plan     │    │ run plan     │
  └──────┬───────┘    └──────┬───────┘    └──────┬───────┘
         │                   │                   │
         ▼ pass              ▼ pass              ▼ pass
   continue            continue            converged ✓

         ▼ fail (any)
   stop, return fix context to Claude (failFast=true, default)
```

Why sequential:

- A single Mac running 3 boot-storms is brutal — each iOS sim boot is ~10–15s of CPU/disk pressure, Android emu is ~30s. Stacking them murders dev-loop responsiveness.
- Sequential makes failure attribution clean: when iPad fails, no parallel noise to filter.
- Keeps the audit log linear and replayable.

### 7.3 Build reuse across targets (still valid)

Sequential ≠ rebuild every time. iPhone 16 and iPad Pro share the same `.app` bundle from one `xcodebuild`. The flow is:

1. **Target 1 (iPhone 16):** classify → build (if needed) → install → launch → run plan.
2. **Target 2 (iPad Pro):** *no rebuild* (same fingerprint, same `.app`) → install only → launch → run plan.
3. **Target 3 (Pixel 7):** Android — separate build → install → launch → run plan.

Per-target install state in `.rn-mcp/state.json` tracks "does this device already have the current fingerprint installed?" — skips redundant `simctl install` calls.

### 7.4 Boot strategy

```typescript
async function ensureBooted(target: Target) {
  // Idempotent: simctl boot is a no-op if already booted
  if (target.platform === "ios") {
    await simctl.boot(target.udid);
    await waitFor("booted", target.udid, { timeoutMs: 30_000 });
  } else {
    if (!await adb.isEmulatorBooted(target.deviceName)) {
      await adb.startEmulator(target.deviceName, { noWindow: false, noSnapshotLoad: false });
    }
    await waitFor("device", target.serial, { timeoutMs: 90_000 });
  }
}
```

---

## 8. State Store

```json
{
  "version": 2,
  "rnVersion": "0.81.4",
  "lastBuild": {
    "ios": { "fingerprint": "...", "appPath": "...", "bundleId": "...", "ts": 0 },
    "android": { "fingerprint": "...", "apkPath": "...", "applicationId": "...", "ts": 0 }
  },
  "metro": { "pid": 23456, "port": 8081, "startedTs": 0 },
  "targets": {
    "iphone-16": { "udid": "...", "lastInstalledFingerprint": "..." },
    "ipad-pro-13": { "udid": "...", "lastInstalledFingerprint": "..." },
    "pixel-7-api-34": { "serial": "emulator-5554", "lastInstalledFingerprint": "..." }
  },
  "autolinkingJson": {},
  "nodeModulesHash": "...",

  "v2_codeAnalysis": {
    "navigationTreeHash": "...",
    "navigationTreeCachedAt": 0,
    "screenRegistry": {
      "Home": { "path": "src/screens/Home.tsx", "componentName": "HomeScreen" },
      "Profile": { "path": "src/screens/Profile.tsx", "componentName": "ProfileScreen" },
      "EditEmail": { "path": "src/screens/EditEmail.tsx", "componentName": "EditEmailScreen" }
    },
    "lastFeatureScope": {
      "gitRef": "HEAD~1..HEAD",
      "filesChanged": ["src/screens/EditEmail.tsx", "src/store/profileSlice.ts"],
      "screensAffected": ["EditEmail"],
      "entryScreen": "Home",
      "navigationPath": ["Home", "Settings", "Profile", "EditEmail"]
    }
  }
}
```

---

## 9. Code Analyzer (NEW in v2)

The piece that turns "Claude wrote some code" into "the MCP knows what to test."

### 9.1 Inputs

- Project root.
- Optional: feature scope hint from Claude (e.g., `"profile email editing"`) — used as a tiebreaker, not source of truth.
- Optional: git ref range (default `HEAD~1..HEAD` if a commit exists, else working tree).

### 9.2 Outputs

```typescript
interface ProjectGraph {
  navigationTree: NavigationNode[];
  screenRegistry: Record<string, ScreenInfo>;
  rootScreen: string;
}

interface NavigationNode {
  type: "stack" | "native-stack" | "tab" | "drawer";
  navigatorName: string;
  screens: Array<{
    name: string;
    componentRef: string;
    options?: Record<string, any>;
    children?: NavigationNode;
  }>;
}

interface ScreenInfo {
  path: string;
  componentName: string;
  inputs: InputDescriptor[];
  actions: ActionDescriptor[];
  navigations: NavigationCall[];
  validations: ValidationDescriptor[];
  testIds: string[];
}

interface FeatureScope {
  filesChanged: string[];
  screensAffected: string[];
  storeChanges: string[];
  entryScreen: string;
  navigationPath: string[];
}
```

### 9.3 Navigation tree extraction

Parse with `@babel/parser` (TS preset) + `@babel/traverse`. Detect:

- `createNativeStackNavigator()`, `createStackNavigator()`, `createBottomTabNavigator()`, `createDrawerNavigator()` (RN 0.81.4 era usage).
- `<Stack.Screen name="X" component={Y} />` JSX.
- `<Stack.Screen name="X">{() => <Y />}</Stack.Screen>` render-prop form.
- Type-level `RootStackParamList` to resolve navigation contracts.

Cache the parsed tree under `state.v2_codeAnalysis.navigationTreeHash`. Re-parse only when any file under `src/navigation/`, `App.tsx`, or any file containing a `Navigator` import changes (mtime check).

### 9.4 Screen analysis

For each screen file in the registry, extract:

- **Inputs:** every `<TextInput>` with its `keyboardType`, `secureTextEntry`, `placeholder`, `maxLength`, and any controlled `value` prop. Same for `<Switch>`, `<Picker>`, custom form-library inputs (react-hook-form, formik).
- **Actions:** every `<Pressable>`, `<TouchableOpacity>`, `<Button>` with an `onPress` handler. Resolve the handler — does it call `navigation.navigate(...)`? `dispatch(...)`? An async function? A mutation?
- **Validations:** look for `z.object({...})`, `yup.object({...})`, react-hook-form `register('email', { pattern: /.../ })`. Map to fixture generation rules.
- **TestIDs:** collect all `testID="..."` props. If absent on a critical interactive element, the analyzer flags it — Claude is told to add testIDs as part of the next iteration.

### 9.5 Feature scope detection

Two paths:

1. **From git diff** (preferred):
   ```bash
   git diff --name-only HEAD~1..HEAD
   git diff --name-only         # if uncommitted changes present
   ```
   Map changed files → screens (via reverse lookup in screenRegistry) → `screensAffected`.

2. **From Claude's hint:** If git is unavailable or returns nothing, use Claude's text description and a simple keyword match against `screenRegistry` + recent file mtimes (last 30 minutes).

Either way, `entryScreen` is computed by reverse-walking the navigation tree from each affected screen to the root and picking the shortest path.

---

## 10. Test Plan Generator (NEW in v2)

### 10.1 Input

```typescript
interface PlanInput {
  projectGraph: ProjectGraph;
  featureScope: FeatureScope;
  target: Target;
  fixturesSeed?: string;
}
```

### 10.2 Output

```typescript
interface TestPlan {
  description: string;
  target: Target;
  steps: TestStep[];
  fixtures: Record<string, any>;
  expectedAssertions: Assertion[];
  fallbackPath?: TestPlan;
}

type TestStep =
  | { type: "launch"; bundleId: string }
  | { type: "wait"; selector?: Selector; ms?: number }
  | { type: "tap"; selector: Selector }
  | { type: "type"; selector: Selector; text: string }
  | { type: "swipe"; from: Coord; to: Coord }
  | { type: "back" }
  | { type: "assert"; selector: Selector; condition: "visible" | "notVisible" | "textEquals"; expected?: string };

type Selector =
  | { kind: "testID"; value: string }
  | { kind: "text"; value: string; partial?: boolean }
  | { kind: "label"; value: string }
  | { kind: "coord"; x: number; y: number };
```

### 10.3 Generation algorithm

```
Step 1: launch(bundleId)
Step 2: wait for entryScreen testID/text to be visible
Step 3: for each route in navigationPath[1..]:
          tap the navigation trigger that leads to the next route
          (resolved via screenRegistry[currentScreen].navigations)
          wait for next screen to be visible
Step 4: on featureScreen, for each input in screenRegistry[featureScreen].inputs:
          generate fixture value (see 10.4)
          type into input
Step 5: tap the primary action (submit/save/done)
          - heuristic: first onPress that calls dispatch/mutation/navigation
Step 6: assert success state
          - heuristic: navigation.goBack(), navigation.navigate(success route),
            text "Saved" / "Success" appearing, OR Redux state mutation visible in UI
Step 7 (optional): error path - clear inputs, tap action, expect validation error
```

### 10.4 Fixture generation

Each input produces a value via this priority order:

1. **Schema-driven:** if a zod/yup schema is detected for the field, generate from it (zod-mock or yup-faker). Email → `test.user+<uniq>@example.com`, password → 12-char meeting complexity, etc.
2. **Type-driven:** `keyboardType="email-address"` → email pattern, `keyboardType="numeric"` → integer in plausible range, `secureTextEntry` → strong password.
3. **Placeholder-hinted:** `placeholder="Enter age"` → numeric.
4. **Name-hinted:** prop `accessibilityLabel="Phone"` or testID `phoneInput` → phone number.
5. **Fallback:** lorem ipsum, length-bounded.

Fixtures are deterministic per `fixturesSeed` so re-runs produce the same data — important when Claude is iterating.

### 10.5 Selector resolution priority

Always prefer in order: `testID` → `accessibilityLabel` → `text` → `coord`.

If a critical step requires `coord` (no testID, no text), the plan generator flags it: the plan is still produced, but the failure analyzer will tell Claude "add a testID to the X button" as part of fix context.

### 10.6 Plan cache

Plans are deterministic for `(projectGraph hash, featureScope hash, target, fixturesSeed)`. Cache them under `state.v2_codeAnalysis.lastPlan`. Re-runs after a Claude code patch invalidate only the affected slice.

---

## 11. Sequential Test Runner

### 11.1 Tool: `rn.test.feature`

```
rn.test.feature
  args: {
    description?: string,
    gitRef?: string,
    targets?: string[],              // default: ["iphone-16","ipad-pro-13","pixel-7-api-34"]
    maxIterations?: number,          // default 5
    failFast?: boolean,              // default true
    fixturesSeed?: string
  }
  returns: {
    converged: boolean,
    iterationsUsed: number,
    perTarget: Array<{
      target: string,
      classification: ClassificationResult,
      actionsTaken: Action[],
      planSummary: { steps: number, inputs: string[] },
      result: "pass" | "fail",
      durationMs: number,
      failure?: FixContext
    }>,
    nextSuggestion?: string
  }
```

### 11.2 Execution flow

```
scope = detectFeatureScope(args.gitRef)
graph = buildProjectGraph()                  // cached if no relevant change
if scope is empty: return { converged: true, reason: "no changes detected" }

for target in targets (sequential):
  classification = classify(target)
  dispatchActions(target, classification)    // build/install/reload as needed
  plan = generatePlan(graph, scope, target)
  result = runPlan(target, plan)

  if result.fail and failFast:
    return {
      converged: false,
      perTarget: [...completed, currentFailure],
      nextSuggestion: humanizeFailure(result.failure)
    }
  if result.fail and not failFast:
    record failure, continue

if all targets passed: return { converged: true }
```

### 11.3 Fail-fast vs run-all

- **Fail-fast (default):** Stop at first target failure. Faster feedback.
- **Run-all:** Run all targets even after failure. Useful when you want to know "does this break only on iPad, or everywhere?".

### 11.4 Convergence rules

- The MCP itself doesn't loop multiple iterations within a single tool call. Claude triggers each iteration via a fresh `rn.test.feature` call after applying its patch. This keeps each call bounded in time and audit-log entries clean.
- The `maxIterations` parameter is a safety cap on Claude's own loop, surfaced via the audit log so a runaway loop is visible.

---

## 12. Failure Analyzer

When a step fails, the analyzer produces structured fix context:

```typescript
interface FixContext {
  failedStep: TestStep;
  stepIndex: number;
  totalSteps: number;
  uiAtFailure: {
    a11yTree: AccessibilityNode;       // text representation, NOT a screenshot
    visibleText: string[];
    focusedElement?: AccessibilityNode;
  };
  logsSlice: {
    metro: string;                     // last 50 lines from Metro
    runtime: string;                   // last 50 lines from sim console / logcat
    nativeCrash?: string;
    jsError?: { message: string; stack: string; sourceMapped: boolean };
  };
  sourceHints: Array<{
    file: string;
    line: number;
    snippet: string;
    rationale: string;
  }>;
  probableCauses: string[];            // ranked
  fixSuggestion?: string;              // one-line, when high-confidence
}
```

Key sources for `probableCauses`:

- **JS error in logs** → top suspect, with sourcemapped line.
- **Element not found** + analyzer sees no testID on relevant element → "add testID="X"".
- **Tap recorded but no nav happened** → check the onPress handler in source.
- **Validation rejection** → check schema / inline validation; fixture data may not match new constraints.
- **Native crash** → not Claude's loop to fix automatically; surface raw and stop.

Fix context is the single most important artifact the MCP produces. It's what Claude reads to make the next patch.

---

## 13. Reload Mechanisms

- Primary: `POST http://localhost:8081/reload`. Broadcasts to all connected RN clients.
- Fallback iOS: `xcrun simctl io <udid> input keystroke "r" --device-modifier command`.
- Fallback Android: `adb -s <udid> shell am broadcast -a com.facebook.react.devsupport.RELOAD -p <pkg>`.
- Fast Refresh handled implicitly for component edits; manual reload only for hooks/contexts/utils.

---

## 14. Project Auto-Discovery (RN 0.81.4+ specific)

### 14.1 Required version check

On startup, fail loudly if `package.json.dependencies['react-native']` resolves to < 0.81.4. Error message: `"rn-cli-orchestrator-mcp requires React Native 0.81.4+ (found: <x.y.z>). Upgrade or use a different MCP."`

### 14.2 Detected metadata

```typescript
interface ProjectMeta {
  rnVersion: "0.81.4" | string;
  rnNewArch: boolean;                  // expected true
  hermesEnabled: boolean;              // expected true
  jsEntryPoint: string;
  iosScheme: string;
  iosWorkspace: string;
  iosBundleId: string;
  androidApplicationId: string;
  packageManager: "npm" | "yarn" | "pnpm" | "bun";
  monorepo: boolean;
  patchPackage: boolean;
  autolinkedPods: string[];
  autolinkedAndroid: string[];
  navigationLib: "react-navigation-v7" | "react-navigation-v6" | "expo-router" | "custom" | "none";
  formLib: "react-hook-form" | "formik" | "none";
  schemaLib: "zod" | "yup" | "none";
}
```

The last three fields drive the Code Analyzer. We probe `package.json` for these libraries and switch parsing strategies accordingly.

---

## 15. Edge Cases & Gotchas

| Case | Handling |
|---|---|
| Pods out of sync | Compare `Podfile.lock` with `Pods/Manifest.lock` checksum; auto-trigger `POD_INSTALL`. |
| `node_modules` deleted | `react-native config` fails; auto-INSTALL_DEPS. |
| `DerivedData` cleared | `appPath` invalid; force `REBUILD_IOS`. |
| Sim UDID changed (Xcode update) | Re-resolve UDID by name on every `targets.boot`. |
| Metro on different project | Compare `/status` `projectRoot`; kill and restart on mismatch. |
| Concurrent tool calls | File-lock on `state.json` (`.rn-mcp/state.lock`). Second call waits ≤30s or fails. |
| Watchman not running | Warn in `rn.doctor`, don't fail. |
| Android cold-boot timeout | Retry once with `-no-snapshot-load`. |
| **No testID on critical element** | Plan generator emits plan with text-based fallback; failure analyzer flags as `fixSuggestion: "add testID to <element>"`. |
| **Navigation requires authentication** | Detected when entry screen is auth gate. Plan generator inserts a login step using a `TEST_USER_*` env var if present, else surfaces "auth flow detected — provide test credentials in `.rn-mcp/config.json`". |
| **Modal / overlay** | Native stack modal presentations detected via `presentation: "modal"` option. Plan accounts for swipe-to-dismiss vs button-dismiss. |
| **Deep link entry** | If `entryScreen` is unreachable via tap navigation, plan generator falls back to `xcrun simctl openurl` / `adb shell am start -a VIEW -d <url>`. |
| **Async state load** | After navigation, wait for known loading testID to disappear (`<screen>-loading`) before proceeding. |
| **Reanimated / Skia animations** | Disable animations via `UIAccessibilityIsReduceMotionEnabled` (iOS) and `Settings.Global ANIMATOR_DURATION_SCALE 0` (Android) before each plan run. |
| **Push notification permission** | Auto-grant via `simctl privacy` and `adb shell pm grant`. |
| **Camera/mic permission** | Same — auto-grant; plan can opt out with explicit `--noPermissions`. |
| **Hot reload mid-test** | Plan runs are isolated; if a code change lands during a run, the runner aborts and the next iteration picks it up. |
| **Project on RN < 0.81.4** | Hard fail at `rn.discover` with actionable message. |

---

## 16. Security Model

1. stdio only, no HTTP server.
2. Binary allowlist: `xcodebuild`, `xcrun`, `simctl`, `pod`, `bundle`, `gem`, `node`, `npx`, `npm`/`yarn`/`pnpm`/`bun`, `adb`, `gradle`/`gradlew`, `maestro`, `idb`, `idb_companion`, `git`, `find`.
3. Path allowlist: all args resolved within `RN_PROJECT_ROOT`.
4. No shell strings: `spawn(cmd, args[])`, never `exec(string)`.
5. Audit log: `.rn-mcp/audit.jsonl` append-only.
6. Telemetry off in env: `MOBILEMCP_DISABLE_TELEMETRY=1`, `XCODEBUILDMCP_TELEMETRY=off`, `DO_NOT_TRACK=1`.
7. Pinned versions in `.mcp.json`.
8. Secrets-aware redaction in audit log.

---

## 17. MCP Tool Surface (v2)

### 17.1 Discovery & diagnostics

```
rn.discover                  → project metadata; fails if RN < 0.81.4
rn.doctor                    → toolchain checks
rn.targets.list              → enumerates available sims/emus
rn.targets.boot              → boots target(s)
```

### 17.2 The two big tools

```
rn.run                       → smart build/install/reload, no test plan
rn.test.feature              → THE primary tool: derive plan + run sequentially
```

### 17.3 Code-analysis tools (new in v2)

```
rn.analyze.project           → returns ProjectGraph (cached if unchanged)
rn.analyze.scope             → returns FeatureScope from git diff or hint
rn.analyze.plan              → dry-run: returns TestPlan without executing
```

### 17.4 Granular escape hatches

```
rn.metro.{start,reset,reload,status}
rn.ios.{build,install,launch,pods}
rn.android.{build,install,launch,gradle_sync}
rn.fingerprint
rn.classify                  → dry-run classifier
rn.logs.{tail,errors_since}
```

### 17.5 Plan execution (lower-level than rn.test.feature)

```
rn.plan.run                  → run a given TestPlan against a single target
rn.plan.from_yaml            → import a Maestro yaml and run it as a plan
                              (interop with hand-written Maestro flows)
```

---

## 18. Implementation Plan (v2)

### Milestone 0 — Walking skeleton (1–2 days)
- TypeScript repo, MCP SDK stdio server.
- `rn.discover` enforcing RN 0.81.4+.
- `rn.doctor`.
- Audit log.

**Acceptance:** Real RN 0.81.4 project's `rn.discover` returns full ProjectMeta. RN 0.80 project errors out cleanly.

### Milestone 1 — Build & install primitives (3–5 days)
- iOS: `rn.ios.{build,install,launch,pods}` against one target.
- Android: `rn.android.{build,install,launch}`.
- Metro lifecycle: `rn.metro.{start,reset,reload}`.
- Output parsers: xcodebuild errors, gradle errors, Metro errors with file:line.

**Acceptance:** Claude can build and run on iPhone sim and Pixel emu. Errors come back structured.

### Milestone 2 — Fingerprint + classifier (2–3 days)
- `computeFingerprint` with mtime fast-path.
- `classify` covering §3 matrix.
- `rn.fingerprint` and `rn.classify` (dry-run).
- Atomic state writes.

**Acceptance:** JSX touch → RELOAD. Native pod added → POD_INSTALL+REBUILD. Lodash added → METRO_RESTART.

### Milestone 3 — `rn.run` smart dispatcher (2–3 days)
- Wires classifier → adapters.
- INSTALL_DEPS prerequisite.
- Returns structured `actionsTaken`.

**Acceptance:** TSX edit → `rn.run` → <3s "RELOAD". Native dep → 60–120s full rebuild.

### Milestone 4 — Sequential multi-target (2 days)
- Target Manager: serial boot, install, launch.
- Per-target install tracking.
- iPhone → iPad → Pixel sequence.

**Acceptance:** One `rn.run` deploys to all three sequentially. Reload broadcasts. No-change re-run is sub-second.

### Milestone 5 — Code Analyzer (5–7 days)
- `@babel/parser` + `@babel/traverse` setup with TS preset.
- Navigation tree extractor (react-navigation v7 + v6).
- Screen analyzer (inputs, actions, validations, testIDs).
- Feature scope from git diff.
- `rn.analyze.{project,scope}` tools.
- Cache + invalidation.

**Acceptance:** On a real RN 0.81.4 project, `rn.analyze.project` returns a complete navigation tree and screen registry. `rn.analyze.scope` against `HEAD~1..HEAD` correctly identifies modified screens.

### Milestone 6 — Test Plan Generator (5–7 days)
- Plan generator: navigation path + input fixtures + assertions.
- Selector resolution priority.
- Fixture rules (schema-driven, type-driven, fallback).
- `rn.analyze.plan` dry-run tool.
- Plan cache.

**Acceptance:** For a "edit profile email" feature, the generator produces a plan: launch → tap Settings → tap Profile → tap Edit Email → type valid email → tap Save → assert "Saved" visible. Plan is replayable across runs (deterministic seed).

### Milestone 7 — UI Driver + Plan Runner (3–5 days)
- iOS: idb-based tap/swipe/type/screenshot/a11y-tree.
- Android: ADB + uiautomator-based same.
- `rn.plan.run` against one target.
- A11y tree extraction in plain-text form.

**Acceptance:** A generated plan runs end-to-end on iPhone sim and reports per-step result.

### Milestone 8 — Sequential Runner + Failure Analyzer (3–5 days)
- `rn.test.feature` orchestrating classifier → analyzer → plan → runner across targets sequentially.
- Failure Analyzer producing FixContext.
- Probable-cause ranking.
- Source-map back-resolution for JS errors.

**Acceptance:** On a deliberately broken feature (Save button missing onPress), `rn.test.feature` returns FixContext pointing to the file:line and ranks "missing onPress handler" as top cause.

### Milestone 9 — Hardening (2–3 days)
- All §16 security items.
- Concurrency lock.
- Edge cases from §15.
- One-day real session, audit log review.

**Acceptance:** No surprises in audit log. No telemetry leaving the box. All paths within project root.

### Milestone 10 — Skills & docs (1–2 days)
- `skills/rn-cli-dev-loop/SKILL.md` teaching Claude when to call `rn.test.feature` vs granular tools.
- README with setup.
- Example `.mcp.json` for WifiSense / Friday AI / SmartAC.

**Total estimate:** ~5–6 weeks elapsed for a clean v2 (longer than v1 due to Code Analyzer + Plan Generator).

---

## 19. The Loop in Practice (Claude's perspective)

What it looks like end-to-end when Claude uses this:

```
User: "Add the ability to edit the user's email on the profile screen."

Claude: [implements EditEmailScreen, updates navigation, adds Redux action]
        [calls rn.test.feature]

MCP:    [detects git diff: src/screens/EditEmail.tsx, src/store/profileSlice.ts]
        [parses navigation tree → finds EditEmail route]
        [computes path: Home → Settings → Profile → EditEmail]
        [analyzes EditEmail: TextInput (email), Save button, Cancel button]
        [generates plan with fixture email "test+a1b2@example.com"]
        [target 1: iPhone 16]
          [classifier: js_fingerprint changed, native unchanged → RELOAD]
          [reload via Metro]
          [run plan: launch → tap Settings → ...]
          [step 7 fails: tap Save did not trigger navigation away]

MCP returns:
  converged: false
  perTarget: [
    {
      target: "iphone-16",
      result: "fail",
      failure: {
        failedStep: { type: "assert", selector: { kind: "text", value: "Saved" } },
        probableCauses: [
          "Save button has no onPress handler — src/screens/EditEmail.tsx:34",
          "Validation may be rejecting the input — check zod schema at src/screens/EditEmail.tsx:12"
        ],
        sourceHints: [...],
        logsSlice: { jsError: null, runtime: "..." }
      }
    }
  ]

Claude: [reads fix context, sees missing onPress wiring]
        [patches src/screens/EditEmail.tsx to wire onPress to dispatch]
        [calls rn.test.feature again]

MCP:    [classifier: only EditEmail.tsx changed → RELOAD]
        [reload]
        [target 1: iPhone 16 → pass]
        [target 2: iPad Pro 13 → install only, run plan → pass]
        [target 3: Pixel 7 → build Android (first time) → install → run → pass]
        converged: true ✓
```

Two iterations. Claude wrote no test code. The MCP knew what to test by reading the project.

---

## 20. References

- `@modelcontextprotocol/sdk` — MCP TS SDK
- `@babel/parser`, `@babel/traverse` — AST work
- `@react-navigation/native-stack` v7 — primary nav target for RN 0.81.4
- `getsentry/XcodeBuildMCP` — iOS build patterns to study
- `joshuayoes/ios-simulator-mcp` — IDB tool boundary patterns
- `mobile-dev-inc/Maestro` — selector model and test harness reference
- `steve228uk/metro-mcp` — Hermes CDP integration patterns
- React Native CLI (`@react-native-community/cli`) — autolinking JSON format

---

*End of v2 design doc. Update `Last updated` when changing.*
