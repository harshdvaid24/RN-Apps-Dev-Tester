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

export interface PlanInput {
  projectGraph: ProjectGraph;
  featureScope: FeatureScope;
  target: Target;
  bundleId: string;
  fixturesSeed?: string;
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

  // Look for an action that calls navigation.navigate(toScreen).
  // We don't have direct trigger→target mapping inside ActionDescriptor (we
  // only know handlerKind), so we do a best-effort nameish match.
  const candidates = screen.actions.filter((a) => a.handlerKind === "navigate");
  let chosen: ActionDescriptor | undefined = candidates[0];

  // Prefer an action whose text/label/testID contains the target name.
  for (const c of candidates) {
    const blob = `${c.testID ?? ""} ${c.accessibilityLabel ?? ""} ${c.text ?? ""}`.toLowerCase();
    if (blob.includes(toScreen.toLowerCase())) {
      chosen = c;
      break;
    }
  }
  if (!chosen) {
    return { fromScreen, toScreen, selector: null };
  }
  return {
    fromScreen,
    toScreen,
    selector: selectorForAction(chosen),
    actionLine: chosen.loc.line,
  };
}

function pickPrimaryAction(actions: ActionDescriptor[]): ActionDescriptor | undefined {
  // Heuristic: first onPress that calls dispatch/mutation/async/navigate-back.
  const priority: Record<ActionDescriptor["handlerKind"], number> = {
    dispatch: 5,
    mutation: 5,
    async: 4,
    navigate: 3,
    unknown: 1,
  };
  // Prefer actions whose label/testID/text mentions save/submit/done/confirm.
  const hot = actions.find((a) => {
    const blob = `${a.testID ?? ""} ${a.accessibilityLabel ?? ""} ${a.text ?? ""}`.toLowerCase();
    return /\b(save|submit|done|confirm|continue|update|apply|send)\b/.test(blob);
  });
  if (hot) return hot;
  return [...actions].sort((a, b) => priority[b.handlerKind] - priority[a.handlerKind])[0];
}

export function generateTestPlan(input: PlanInput): TestPlan {
  const { projectGraph, featureScope, target, bundleId, fixturesSeed } = input;
  const seed = fixturesSeed ?? `${target.platform}:${featureScope.hash.slice(0, 8)}`;

  const steps: TestStep[] = [];
  const expectedAssertions: Assertion[] = [];
  const fixtures: Record<string, unknown> = {};

  // Step 1: launch.
  steps.push({ type: "launch", bundleId });

  // Step 2: wait for entry screen.
  const entryScreen = featureScope.entryScreen || projectGraph.rootScreen;
  steps.push({
    type: "wait",
    selector: { kind: "text", value: entryScreen, partial: true },
    ms: 5000,
  });

  // Step 3: walk navigation path.
  const navPath = featureScope.navigationPath.length > 0 ? featureScope.navigationPath : [entryScreen];
  for (let i = 1; i < navPath.length; i++) {
    const from = navPath[i - 1]!;
    const to = navPath[i]!;
    const trigger = chooseNavigationTrigger(projectGraph, from, to);
    if (trigger.selector) {
      steps.push({ type: "tap", selector: trigger.selector });
    } else {
      // Fallback: tap a text matching the target screen name.
      steps.push({ type: "tap", selector: { kind: "text", value: to, partial: true } });
    }
    steps.push({
      type: "wait",
      selector: { kind: "text", value: to, partial: true },
      ms: 4000,
    });
  }

  // Step 4: feature screen — fill inputs.
  const featureScreen = featureScope.screensAffected[0] ?? entryScreen;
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
    }

    // Step 6: assert success heuristic.
    expectedAssertions.push({
      description: "Primary action completes (navigates back, shows success, or clears form)",
    });
    steps.push({
      type: "assert",
      selector: { kind: "text", value: "Saved", partial: true },
      condition: "visible",
      expected: "Saved",
    });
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
