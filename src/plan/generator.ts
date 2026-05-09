// Test Plan Generator (§10).
// Inputs: ProjectGraph + FeatureScope + Target.
// Output: a deterministic, replayable TestPlan.

import { createHash } from "node:crypto";
import type {
  ActionDescriptor,
  Assertion,
  FeatureScope,
  ProjectGraph,
  Target,
  TestPlan,
  TestStep,
} from "../types.js";
import { generateFixtures } from "./fixtures.js";
import { selectorForAction, selectorForInput } from "./selectors.js";

// ─── Path-walk helpers ─────────────────────────────────────────────────────
// Used to translate the abstract `navigationPath` (e.g. Login → Main → Home →
// ProfileTab → Profile → EditProfile) into concrete tap/wait steps that
// account for nested-navigator wrappers, sibling-tab transitions, and
// `options.title` overrides.

function findParentNavigator(graph: ProjectGraph, screenName: string) {
  for (const nav of graph.navigationTree) {
    const screen = nav.screens.find((s) => s.name === screenName);
    if (screen) return { nav, screen };
  }
  return undefined;
}

function resolveVisibleName(graph: ProjectGraph, name: string): string {
  // If `name` is a "wrapper screen" whose component is a navigator function,
  // the user actually sees the first screen of that nested nav. Recurse.
  const seen = new Set<string>();
  let cur = name;
  while (graph.nestedEntries?.[cur] && !seen.has(cur)) {
    seen.add(cur);
    cur = graph.nestedEntries[cur]!;
  }
  return cur;
}

function visibleLabel(graph: ProjectGraph, name: string): string {
  const found = findParentNavigator(graph, name);
  const titleOpt = found?.screen.options?.["title"];
  if (typeof titleOpt === "string" && titleOpt.length > 0) return titleOpt;
  // Fall back to the resolved visible screen name.
  return resolveVisibleName(graph, name);
}

export interface PlanInput {
  projectGraph: ProjectGraph;
  featureScope: FeatureScope;
  target: Target;
  bundleId: string;
  fixturesSeed?: string;
  // Test credentials and feature toggles loaded from .rn-mcp/config.json or env.
  testUser?: {
    email?: string;
    password?: string;
    emailFieldTestID?: string;
    passwordFieldTestID?: string;
    submitTestID?: string;
  };
}

const AUTH_SCREEN_PATTERNS = [/^login$/i, /^signin$/i, /^auth$/i, /^welcome$/i];

function isAuthScreen(name: string): boolean {
  return AUTH_SCREEN_PATTERNS.some((re) => re.test(name));
}

function findInputByPlaceholderOrTestID(
  graph: ProjectGraph,
  screenName: string,
  pattern: RegExp,
): { testID?: string; placeholder?: string } | undefined {
  const screen = graph.screenRegistry[screenName];
  if (!screen) return undefined;
  for (const i of screen.inputs) {
    const blob = `${i.testID ?? ""} ${i.placeholder ?? ""} ${i.accessibilityLabel ?? ""}`;
    if (pattern.test(blob)) return { testID: i.testID, placeholder: i.placeholder };
  }
  return undefined;
}

function findActionByText(
  graph: ProjectGraph,
  screenName: string,
  pattern: RegExp,
): { testID?: string; text?: string } | undefined {
  const screen = graph.screenRegistry[screenName];
  if (!screen) return undefined;
  for (const a of screen.actions) {
    const blob = `${a.testID ?? ""} ${a.text ?? ""} ${a.accessibilityLabel ?? ""}`;
    if (pattern.test(blob)) return { testID: a.testID, text: a.text };
  }
  return undefined;
}

interface NavigationTrigger {
  fromScreen: string;
  toScreen: string;
  selector: ReturnType<typeof selectorForAction> | null;
  actionLine?: number;
}

function chooseNavigationTrigger(
  graph: ProjectGraph,
  fromScreen: string,
  toScreen: string,
): NavigationTrigger {
  const screen = graph.screenRegistry[fromScreen];
  if (!screen) return { fromScreen, toScreen, selector: null };

  const navigatey = screen.actions.filter(
    (a) => a.handlerKind === "navigate" || a.handlerKind === "replace",
  );

  // 1. Exact match on navigationTarget (literal arg to navigate/replace/push).
  let chosen = navigatey.find((a) => a.navigationTarget === toScreen);

  // 2. Match on text/label/testID containing the target screen name.
  if (!chosen) {
    chosen = navigatey.find((a) => {
      const blob = `${a.testID ?? ""} ${a.accessibilityLabel ?? ""} ${a.text ?? ""}`.toLowerCase();
      return blob.includes(toScreen.toLowerCase());
    });
  }

  // 3. Last resort: first navigatey action.
  if (!chosen) chosen = navigatey[0];

  if (!chosen) return { fromScreen, toScreen, selector: null };
  return {
    fromScreen,
    toScreen,
    selector: selectorForAction(chosen),
    actionLine: chosen.loc.line,
  };
}

function pickPrimaryAction(actions: ActionDescriptor[]): ActionDescriptor | undefined {
  // Heuristic: prefer actions whose label/testID/text mentions save/submit/etc.
  const hot = actions.find((a) => {
    const blob = `${a.testID ?? ""} ${a.accessibilityLabel ?? ""} ${a.text ?? ""}`.toLowerCase();
    return /\b(save|submit|done|confirm|continue|update|apply|send)\b/.test(blob);
  });
  if (hot) return hot;
  const priority: Record<ActionDescriptor["handlerKind"], number> = {
    dispatch: 5,
    mutation: 5,
    async: 4,
    goBack: 3,
    navigate: 3,
    replace: 3,
    unknown: 1,
  };
  return [...actions].sort((a, b) => priority[b.handlerKind] - priority[a.handlerKind])[0];
}

export function generateTestPlan(input: PlanInput): TestPlan {
  const { projectGraph, featureScope, target, bundleId, fixturesSeed, testUser } = input;
  const seed = fixturesSeed ?? `${target.platform}:${featureScope.hash.slice(0, 8)}`;

  const steps: TestStep[] = [];
  const expectedAssertions: Assertion[] = [];
  const fixtures: Record<string, unknown> = {};

  // Step 1: launch.
  steps.push({ type: "launch", bundleId });

  // Step 2: wait for entry screen (resolved through any nesting).
  const entryScreen = featureScope.entryScreen || projectGraph.rootScreen;
  steps.push({
    type: "wait",
    selector: { kind: "text", value: visibleLabel(projectGraph, entryScreen), partial: true },
    ms: 5000,
  });

  // Step 2.5: auth bypass — if the entry screen looks like a login screen
  // and the feature target isn't itself the auth flow, try to log in using
  // configured credentials before walking the rest of the path.
  let navPath = featureScope.navigationPath.length > 0 ? featureScope.navigationPath : [entryScreen];
  const featureScreen = featureScope.screensAffected[0] ?? entryScreen;
  if (isAuthScreen(entryScreen) && !isAuthScreen(featureScreen) && testUser) {
    const emailIn =
      (testUser.emailFieldTestID && { testID: testUser.emailFieldTestID }) ||
      findInputByPlaceholderOrTestID(projectGraph, entryScreen, /email/i);
    const pwdIn =
      (testUser.passwordFieldTestID && { testID: testUser.passwordFieldTestID }) ||
      findInputByPlaceholderOrTestID(projectGraph, entryScreen, /pass(word)?|pwd/i);
    const submit =
      (testUser.submitTestID && { testID: testUser.submitTestID }) ||
      findActionByText(projectGraph, entryScreen, /sign\s*in|log\s*in|submit|continue/i);
    if (emailIn?.testID && pwdIn?.testID && testUser.email && testUser.password) {
      steps.push({
        type: "type",
        selector: { kind: "testID", value: emailIn.testID },
        text: testUser.email,
      });
      steps.push({
        type: "type",
        selector: { kind: "testID", value: pwdIn.testID },
        text: testUser.password,
      });
      if (submit?.testID) {
        steps.push({ type: "tap", selector: { kind: "testID", value: submit.testID } });
      }
      // After login, the user lands on the post-login root — drop the auth
      // step from the nav path so the rest of the walker doesn't re-trigger
      // the same login flow.
      if (navPath[0] === entryScreen) navPath = navPath.slice(1);
    }
  }
  for (let i = 1; i < navPath.length; i++) {
    const from = navPath[i - 1]!;
    const to = navPath[i]!;

    // Case A: we're transitioning into a nested navigator's first screen
    // because the previous step entered the wrapper. No new tap needed —
    // we're already on `to`.
    if (projectGraph.nestedEntries?.[from] === to) continue;

    const fromNav = findParentNavigator(projectGraph, from)?.nav;
    const toNav = findParentNavigator(projectGraph, to)?.nav;

    // Case B: sibling tab/drawer transition — tap the tab/drawer item by its
    // visible label, not via an in-screen action.
    if (fromNav && fromNav === toNav && (fromNav.type === "tab" || fromNav.type === "drawer")) {
      const label = visibleLabel(projectGraph, to);
      steps.push({ type: "tap", selector: { kind: "text", value: label, partial: true } });
      steps.push({ type: "wait", selector: { kind: "text", value: label, partial: true }, ms: 4000 });
      continue;
    }

    // Case C: in-screen navigation via an onPress handler.
    const trigger = chooseNavigationTrigger(projectGraph, from, to);
    const visibleTo = visibleLabel(projectGraph, to);
    if (trigger.selector) {
      steps.push({ type: "tap", selector: trigger.selector });
    } else {
      steps.push({ type: "tap", selector: { kind: "text", value: visibleTo, partial: true } });
    }
    steps.push({ type: "wait", selector: { kind: "text", value: visibleTo, partial: true }, ms: 4000 });
  }

  // Step 4: feature screen — fill inputs. (featureScreen captured earlier
  // for the auth-bypass branch; redeclared here for the rest of the flow.)
  const screenInfo = projectGraph.screenRegistry[featureScreen];
  if (screenInfo) {
    const { byInput, byField } = generateFixtures(screenInfo.inputs, seed);
    Object.assign(fixtures, byField);
    for (const input of screenInfo.inputs) {
      const rule = byInput.get(input);
      if (!rule) continue;
      steps.push({
        type: "type",
        selector: selectorForInput(input),
        text: rule.value,
      });
    }

    // Step 5: tap the primary action.
    const primary = pickPrimaryAction(screenInfo.actions);
    if (primary) {
      steps.push({ type: "tap", selector: selectorForAction(primary) });

      // Step 6: assert success — choose the assertion based on what the
      // primary action actually does. goBack → previous screen visible.
      // navigate(target) → target visible. otherwise → look for a "Saved"-style
      // toast or, failing that, that the primary action's text disappears.
      const previousScreen = navPath.length >= 2 ? navPath[navPath.length - 2] : undefined;
      let assertSelector: import("../types.js").Selector = {
        kind: "text",
        value: "Saved",
        partial: true,
      };
      let assertExpected = "Saved";
      let assertDesc = "Primary action surfaced a 'Saved' confirmation";
      // Helper: pick a stable selector for a destination screen — prefer a
      // testID that's present on the destination but NOT on the current screen.
      // Avoids substring-overlap false positives (e.g. "Profile" matching
      // "EditProfile" in a header text).
      const pickDestSelector = (destScreen: string, label: string): {
        sel: import("../types.js").Selector;
        expected: string;
      } => {
        const destInfo = projectGraph.screenRegistry[destScreen];
        const curInfo = screenInfo;
        if (destInfo) {
          const curTestIDs = new Set([
            ...(curInfo?.inputs ?? []).flatMap((i) => (i.testID ? [i.testID] : [])),
            ...(curInfo?.actions ?? []).flatMap((a) => (a.testID ? [a.testID] : [])),
          ]);
          for (const a of destInfo.actions) {
            if (a.testID && !curTestIDs.has(a.testID)) {
              return { sel: { kind: "testID", value: a.testID }, expected: a.testID };
            }
          }
          for (const i of destInfo.inputs) {
            if (i.testID && !curTestIDs.has(i.testID)) {
              return { sel: { kind: "testID", value: i.testID }, expected: i.testID };
            }
          }
        }
        return {
          sel: { kind: "text", value: label, partial: true },
          expected: label,
        };
      };

      if (primary.handlerKind === "goBack" && previousScreen) {
        const label = visibleLabel(projectGraph, previousScreen);
        const dest = pickDestSelector(visibleLabel(projectGraph, previousScreen), label);
        assertSelector = dest.sel;
        assertExpected = dest.expected;
        assertDesc = `Returned to previous screen: ${label}`;
      } else if (
        (primary.handlerKind === "navigate" || primary.handlerKind === "replace") &&
        primary.navigationTarget
      ) {
        const label = visibleLabel(projectGraph, primary.navigationTarget);
        const dest = pickDestSelector(visibleLabel(projectGraph, primary.navigationTarget), label);
        assertSelector = dest.sel;
        assertExpected = dest.expected;
        assertDesc = `Navigated to ${label}`;
      }
      expectedAssertions.push({ description: assertDesc, selector: assertSelector, expected: assertExpected });
      steps.push({
        type: "assert",
        selector: assertSelector,
        condition: "visible",
        expected: assertExpected,
      });
    }
  }

  const description =
    `Auto-derived plan: ${featureScope.screensAffected.join(", ") || "no affected screens"} ` +
    `(${navPath.join(" → ")})`;

  const planMaterial = JSON.stringify({ steps, expectedAssertions, target: target.id });
  const hash = createHash("sha256").update(planMaterial).digest("hex");

  return {
    description,
    target,
    steps,
    fixtures,
    expectedAssertions,
    hash,
  };
}
