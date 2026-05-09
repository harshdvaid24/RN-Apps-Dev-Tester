// Shared types for the RN CLI Orchestrator MCP.
// Mirrors the contracts described in the v2 design doc (sections 8–12).

export type Platform = "ios" | "android";

export type Action =
  | "RELOAD"
  | "METRO_RESTART"
  | "INSTALL_DEPS"
  | "POD_INSTALL"
  | "GRADLE_SYNC"
  | "REBUILD_IOS"
  | "REBUILD_ANDROID"
  | "INSTALL_IOS"
  | "INSTALL_ANDROID"
  | "LAUNCH_IOS"
  | "LAUNCH_ANDROID"
  | "NO_OP";

export interface ClassificationResult {
  ios: Action[];
  android: Action[];
  reasons: string[];
}

export interface Target {
  id: string;
  platform: Platform;
  // iOS-specific
  udid?: string;
  deviceName?: string;
  // Android-specific
  serial?: string;
  avdName?: string;
}

export interface ProjectMeta {
  rnVersion: string;
  rnNewArch: boolean;
  hermesEnabled: boolean;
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
  navigationLib:
    | "react-navigation-v7"
    | "react-navigation-v6"
    | "expo-router"
    | "custom"
    | "none";
  formLib: "react-hook-form" | "formik" | "none";
  schemaLib: "zod" | "yup" | "none";
}

// ─── Code Analyzer outputs ──────────────────────────────────────────────────

export interface NavigationNode {
  type: "stack" | "native-stack" | "tab" | "drawer";
  navigatorName: string;
  screens: Array<{
    name: string;
    componentRef: string;
    options?: Record<string, unknown>;
    children?: NavigationNode;
  }>;
}

export interface InputDescriptor {
  kind:
    | "TextInput"
    | "Switch"
    | "Picker"
    | "react-hook-form"
    | "formik"
    | "custom";
  testID?: string;
  accessibilityLabel?: string;
  placeholder?: string;
  keyboardType?: string;
  secureTextEntry?: boolean;
  maxLength?: number;
  fieldName?: string;
  loc: { file: string; line: number };
}

export interface ActionDescriptor {
  kind: "Pressable" | "TouchableOpacity" | "Button" | "custom";
  testID?: string;
  accessibilityLabel?: string;
  text?: string;
  handlerKind: "navigate" | "replace" | "goBack" | "dispatch" | "async" | "mutation" | "unknown";
  handlerTarget?: string;     // free identifier reference (when not a literal nav target)
  navigationTarget?: string;  // resolved string literal for navigation.{navigate,push,replace}("X")
  loc: { file: string; line: number };
}

export interface ValidationDescriptor {
  source: "zod" | "yup" | "react-hook-form" | "manual";
  fieldName: string;
  rule: string;
  loc: { file: string; line: number };
}

export interface NavigationCall {
  method: "navigate" | "push" | "replace" | "goBack" | "popToTop";
  target?: string;
  loc: { file: string; line: number };
}

export interface ScreenInfo {
  path: string;
  componentName: string;
  inputs: InputDescriptor[];
  actions: ActionDescriptor[];
  navigations: NavigationCall[];
  validations: ValidationDescriptor[];
  testIds: string[];
}

export interface ProjectGraph {
  navigationTree: NavigationNode[];
  screenRegistry: Record<string, ScreenInfo>;
  rootScreen: string;
  // For each parent screen whose `component` is itself a navigator function
  // (e.g. RootStack.Screen component={MainTabs}), the first screen of that
  // nested navigator. Drives navigation-path BFS across nav boundaries.
  nestedEntries: Record<string, string>;
  hash: string;
}

export interface FeatureScope {
  filesChanged: string[];
  screensAffected: string[];
  storeChanges: string[];
  entryScreen: string;
  navigationPath: string[];
  hash: string;
}

// ─── Test Plan ──────────────────────────────────────────────────────────────

export type Selector =
  | { kind: "testID"; value: string }
  | { kind: "text"; value: string; partial?: boolean }
  | { kind: "label"; value: string }
  | { kind: "coord"; x: number; y: number };

export type TestStep =
  | { type: "launch"; bundleId: string }
  | { type: "wait"; selector?: Selector; ms?: number }
  | { type: "tap"; selector: Selector }
  | { type: "type"; selector: Selector; text: string }
  | { type: "swipe"; from: { x: number; y: number }; to: { x: number; y: number } }
  | { type: "back" }
  | {
      type: "assert";
      selector: Selector;
      condition: "visible" | "notVisible" | "textEquals";
      expected?: string;
    };

export interface Assertion {
  description: string;
  selector?: Selector;
  expected?: string;
}

export interface TestPlan {
  description: string;
  target: Target;
  steps: TestStep[];
  fixtures: Record<string, unknown>;
  expectedAssertions: Assertion[];
  fallbackPath?: TestPlan;
  hash: string;
}

// ─── Failure Analyzer ──────────────────────────────────────────────────────

export interface AccessibilityNode {
  role?: string;
  label?: string;
  text?: string;
  testID?: string;
  enabled?: boolean;
  visible?: boolean;
  // Element bounds in screen coordinates (origin at top-left). When present
  // the UI driver taps the centroid; otherwise it falls back to screen-center.
  frame?: { x: number; y: number; width: number; height: number };
  children?: AccessibilityNode[];
}

export interface SourceHint {
  file: string;
  line: number;
  snippet: string;
  rationale: string;
}

export interface FixContext {
  failedStep: TestStep;
  stepIndex: number;
  totalSteps: number;
  uiAtFailure: {
    a11yTree: AccessibilityNode;
    visibleText: string[];
    focusedElement?: AccessibilityNode;
  };
  logsSlice: {
    metro: string;
    runtime: string;
    nativeCrash?: string;
    jsError?: { message: string; stack: string; sourceMapped: boolean };
  };
  sourceHints: SourceHint[];
  probableCauses: string[];
  fixSuggestion?: string;
}

// ─── State Store ────────────────────────────────────────────────────────────

export interface RnMcpState {
  version: 2;
  rnVersion: string;
  lastBuild: {
    ios?: { fingerprint: string; appPath: string; bundleId: string; ts: number };
    android?: { fingerprint: string; apkPath: string; applicationId: string; ts: number };
  };
  metro?: { pid: number; port: number; startedTs: number };
  targets: Record<
    string,
    {
      udid?: string;
      serial?: string;
      lastInstalledFingerprint?: string;
    }
  >;
  autolinkingJson?: unknown;
  nodeModulesHash?: string;
  v2_codeAnalysis?: {
    navigationTreeHash?: string;
    navigationTreeCachedAt?: number;
    screenRegistry?: Record<string, { path: string; componentName: string }>;
    lastFeatureScope?: {
      gitRef: string;
      filesChanged: string[];
      screensAffected: string[];
      entryScreen: string;
      navigationPath: string[];
    };
    lastPlanHash?: string;
  };
}

// ─── Test runner result ─────────────────────────────────────────────────────

export interface PerTargetResult {
  target: string;
  classification: ClassificationResult;
  actionsTaken: Action[];
  planSummary: { steps: number; inputs: string[] };
  result: "pass" | "fail";
  durationMs: number;
  failure?: FixContext;
}

export interface TestFeatureResult {
  converged: boolean;
  iterationsUsed: number;
  perTarget: PerTargetResult[];
  nextSuggestion?: string;
  reason?: string;
}
