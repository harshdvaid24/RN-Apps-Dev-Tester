// Dry-run plan executor. Builds a synthetic a11y tree from the project graph
// (every testID/label/text the analyzer found becomes "visible") and walks
// the plan against that tree. It does NOT spawn any device tooling.
//
// Use cases:
// - Local CI / pre-commit sanity checks ("does the generated plan reference
//   any selector the analyzer didn't see in the screen registry?")
// - Demoing the loop without a Mac and a sim
// - Catching regressions in plan generation (selectors → real elements)

import type {
  AccessibilityNode,
  ProjectGraph,
  Selector,
  TestPlan,
  TestStep,
} from "../types.js";
import type { RunPlanResult } from "./plan-runner.js";

interface DryState {
  // Names of screens currently considered "on stack" (deepest first).
  stack: string[];
  // Set of "input testIDs that have been typed into" (for `assert visible`
  // post-submit when the form clears, etc — not used yet).
  filled: Set<string>;
}

function buildSyntheticTree(
  graph: ProjectGraph,
  visibleScreen: string,
  // Optional: when transitioning between sibling tab screens, the tab bar
  // is visible. Pass the parent tab navigator's screen names.
  tabBarLabels: string[] = [],
): AccessibilityNode {
  const screen = graph.screenRegistry[visibleScreen];
  const root: AccessibilityNode = { children: [] };

  // The screen name itself shows up as text (header / title).
  root.children!.push({ text: visibleScreen });

  // Tab bar items are reachable as text/label.
  for (const lbl of tabBarLabels) {
    root.children!.push({ text: lbl, label: lbl });
  }

  if (!screen) return root;

  for (const i of screen.inputs) {
    root.children!.push({
      testID: i.testID,
      label: i.accessibilityLabel,
      text: i.placeholder,
      role: "input",
    });
  }
  for (const a of screen.actions) {
    root.children!.push({
      testID: a.testID,
      label: a.accessibilityLabel,
      text: a.text,
      role: "button",
    });
  }
  return root;
}

function selectorMatches(node: AccessibilityNode, sel: Selector): boolean {
  if (sel.kind === "testID") return node.testID === sel.value;
  if (sel.kind === "label") return node.label === sel.value;
  if (sel.kind === "text") {
    const hay = `${node.text ?? ""} ${node.label ?? ""}`;
    return sel.partial ? hay.includes(sel.value) : hay === sel.value;
  }
  return false;
}

function findNode(tree: AccessibilityNode, sel: Selector): AccessibilityNode | undefined {
  if (selectorMatches(tree, sel)) return tree;
  for (const c of tree.children ?? []) {
    const r = findNode(c, sel);
    if (r) return r;
  }
  return undefined;
}

function describeStep(step: TestStep): string {
  switch (step.type) {
    case "launch":
      return `launch(${step.bundleId})`;
    case "wait":
      return step.selector
        ? `wait(${describeSelector(step.selector)}, ${step.ms ?? "—"}ms)`
        : `sleep(${step.ms ?? 0}ms)`;
    case "tap":
      return `tap(${describeSelector(step.selector)})`;
    case "type":
      return `type(${describeSelector(step.selector)}, "${step.text}")`;
    case "swipe":
      return `swipe(${step.from.x},${step.from.y}→${step.to.x},${step.to.y})`;
    case "back":
      return "back()";
    case "assert":
      return `assert(${step.condition} ${describeSelector(step.selector)}${
        step.expected ? ` == "${step.expected}"` : ""
      })`;
  }
}

function describeSelector(s: Selector): string {
  switch (s.kind) {
    case "testID":
      return `testID="${s.value}"`;
    case "label":
      return `label="${s.value}"`;
    case "text":
      return `text${s.partial ? "~" : "="}"${s.value}"`;
    case "coord":
      return `coord(${s.x},${s.y})`;
  }
}

export interface DryRunResult extends RunPlanResult {
  trace: string[];
}

// Heuristic: when a tap matches a known navigation action on the current
// screen, advance the visible screen accordingly.
function inferTransition(
  graph: ProjectGraph,
  current: string,
  sel: Selector,
): string | undefined {
  const screen = graph.screenRegistry[current];
  if (!screen) return undefined;
  // testID / text match against an in-screen action.
  const action = screen.actions.find((a) => {
    if (sel.kind === "testID") return a.testID === sel.value;
    if (sel.kind === "label") return a.accessibilityLabel === sel.value;
    if (sel.kind === "text") {
      const hay = `${a.text ?? ""} ${a.accessibilityLabel ?? ""} ${a.testID ?? ""}`;
      return sel.partial ? hay.includes(sel.value) : hay === sel.value;
    }
    return false;
  });
  if (action) {
    if (action.handlerKind === "goBack") return "<<goBack>>";
    if ((action.handlerKind === "navigate" || action.handlerKind === "replace") && action.navigationTarget) {
      return action.navigationTarget;
    }
  }
  // Sibling tab transition: text-selector matches the visible label of a
  // sibling navigator entry.
  if (sel.kind === "text") {
    for (const nav of graph.navigationTree) {
      if (nav.type !== "tab" && nav.type !== "drawer") continue;
      const here = nav.screens.find((s) => s.name === current);
      if (!here) continue;
      const target = nav.screens.find((s) => {
        const lbl = (s.options?.["title"] as string | undefined) ?? s.name;
        return sel.partial ? lbl.includes(sel.value) : lbl === sel.value;
      });
      if (target) {
        const nested = graph.nestedEntries[target.name];
        return nested ?? target.name;
      }
    }
  }
  return undefined;
}

function applyTransition(state: DryState, graph: ProjectGraph, target: string): void {
  if (target === "<<goBack>>") {
    if (state.stack.length > 1) state.stack.pop();
    return;
  }
  // Resolve wrapper screens (e.g. Main → Home, ProfileTab → Profile) so the
  // visible screen tracks what the user actually sees.
  let resolved = target;
  const seen = new Set<string>();
  while (graph.nestedEntries[resolved] && !seen.has(resolved)) {
    seen.add(resolved);
    resolved = graph.nestedEntries[resolved]!;
  }
  if (state.stack[state.stack.length - 1] !== resolved) state.stack.push(resolved);
}

function tabLabelsForCurrent(graph: ProjectGraph, current: string): string[] {
  for (const nav of graph.navigationTree) {
    if (nav.type !== "tab" && nav.type !== "drawer") continue;
    if (nav.screens.some((s) => s.name === current || graph.nestedEntries[s.name] === current)) {
      return nav.screens.map((s) => (s.options?.["title"] as string | undefined) ?? s.name);
    }
  }
  return [];
}

export async function dryRunPlan(plan: TestPlan, graph: ProjectGraph): Promise<DryRunResult> {
  const trace: string[] = [];
  // Visible-screen state machine starts at rootScreen, resolved through nesting.
  let visible = graph.rootScreen;
  while (graph.nestedEntries[visible]) visible = graph.nestedEntries[visible]!;
  const state: DryState = { stack: [visible], filled: new Set() };
  const start = Date.now();

  for (let i = 0; i < plan.steps.length; i++) {
    const step = plan.steps[i]!;
    const cur = state.stack[state.stack.length - 1]!;
    const tabBarLabels = tabLabelsForCurrent(graph, cur);
    const tree = buildSyntheticTree(graph, cur, tabBarLabels);

    const desc = `step ${i}: ${describeStep(step)} [visible=${cur}]`;

    switch (step.type) {
      case "launch":
        trace.push(`${desc} ✓`);
        break;
      case "wait": {
        if (step.selector) {
          const found = findNode(tree, step.selector);
          if (!found) {
            trace.push(`${desc} ✗ wait timed out`);
            return failure(plan, i, "wait timed out", start, trace, tree);
          }
        }
        trace.push(`${desc} ✓`);
        break;
      }
      case "tap": {
        const found = findNode(tree, step.selector);
        if (!found) {
          trace.push(`${desc} ✗ element not found`);
          return failure(plan, i, "element not found", start, trace, tree);
        }
        const next = inferTransition(graph, cur, step.selector);
        if (next) applyTransition(state, graph, next);
        trace.push(`${desc} ✓${next ? ` → visible=${state.stack[state.stack.length - 1]}` : ""}`);
        break;
      }
      case "type": {
        const found = findNode(tree, step.selector);
        if (!found) {
          trace.push(`${desc} ✗ input not found`);
          return failure(plan, i, "input not found", start, trace, tree);
        }
        if (step.selector.kind === "testID") state.filled.add(step.selector.value);
        trace.push(`${desc} ✓`);
        break;
      }
      case "swipe":
      case "back":
        trace.push(`${desc} ✓`);
        break;
      case "assert": {
        const found = findNode(tree, step.selector);
        if (step.condition === "notVisible") {
          if (found) {
            trace.push(`${desc} ✗ unexpectedly visible`);
            return failure(plan, i, "unexpectedly visible", start, trace, tree);
          }
        } else if (!found) {
          trace.push(`${desc} ✗ assertion failed`);
          return failure(plan, i, "assertion failed: not visible", start, trace, tree);
        }
        trace.push(`${desc} ✓`);
        break;
      }
    }
  }

  return {
    ok: true,
    stepsRun: plan.steps.length,
    durationMs: Date.now() - start,
    trace,
  };
}

function failure(
  plan: TestPlan,
  i: number,
  reason: string,
  start: number,
  trace: string[],
  uiAtFailure: AccessibilityNode,
): DryRunResult {
  return {
    ok: false,
    stepsRun: i,
    failedStep: plan.steps[i],
    failedStepIndex: i,
    failureReason: reason,
    uiAtFailure,
    durationMs: Date.now() - start,
    trace,
  };
}
