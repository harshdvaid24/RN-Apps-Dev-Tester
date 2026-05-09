// Failure Analyzer (§12). Produces structured FixContext for Claude.

import { promises as fs } from "node:fs";
import { join } from "node:path";
import type {
  AccessibilityNode,
  FixContext,
  ProjectGraph,
  Selector,
  SourceHint,
  TestPlan,
  TestStep,
} from "../types.js";
import { resolveStack } from "./sourcemap.js";

interface AnalyzeInput {
  plan: TestPlan;
  graph: ProjectGraph;
  failedStepIndex: number;
  failureReason: string;
  uiAtFailure: AccessibilityNode;
  metroLog: string;
  runtimeLog: string;
  root: string;
}

const JS_ERROR_RE = /(error|exception)[\s\S]*?\n\s+at\s+/i;

function collectVisibleText(node: AccessibilityNode, out: string[] = [], depth = 0): string[] {
  if (depth > 20) return out;
  if (node.text) out.push(node.text);
  if (node.label) out.push(node.label);
  for (const c of node.children ?? []) collectVisibleText(c, out, depth + 1);
  return out;
}

function findFocused(node: AccessibilityNode): AccessibilityNode | undefined {
  for (const c of node.children ?? []) {
    const inner = findFocused(c);
    if (inner) return inner;
  }
  if ((node as { focused?: boolean }).focused) return node;
  return undefined;
}

function describeSelector(sel: Selector | undefined): string {
  if (!sel) return "<no selector>";
  if (sel.kind === "testID") return `testID="${sel.value}"`;
  if (sel.kind === "label") return `label="${sel.value}"`;
  if (sel.kind === "text") return `text="${sel.value}"`;
  return `coord(${sel.x},${sel.y})`;
}

function selectorOfStep(step: TestStep): Selector | undefined {
  if (step.type === "tap" || step.type === "type" || step.type === "assert") return step.selector;
  if (step.type === "wait") return step.selector;
  return undefined;
}

async function readSnippet(file: string, line: number, root: string): Promise<string> {
  try {
    const raw = await fs.readFile(join(root, file), "utf8");
    const lines = raw.split("\n");
    const start = Math.max(0, line - 2);
    const end = Math.min(lines.length, line + 3);
    return lines
      .slice(start, end)
      .map((l, i) => `${start + i + 1}: ${l}`)
      .join("\n");
  } catch {
    return "";
  }
}

function findElementInScreens(
  graph: ProjectGraph,
  selector: Selector | undefined,
): { file: string; line: number } | null {
  if (!selector) return null;
  for (const [, info] of Object.entries(graph.screenRegistry)) {
    if (selector.kind === "testID") {
      for (const i of info.inputs) if (i.testID === selector.value) return i.loc;
      for (const a of info.actions) if (a.testID === selector.value) return a.loc;
    } else if (selector.kind === "label") {
      for (const i of info.inputs) if (i.accessibilityLabel === selector.value) return i.loc;
      for (const a of info.actions) if (a.accessibilityLabel === selector.value) return a.loc;
    } else if (selector.kind === "text") {
      for (const a of info.actions) {
        if (a.text && (selector.partial ? a.text.includes(selector.value) : a.text === selector.value)) {
          return a.loc;
        }
      }
    }
  }
  return null;
}

function findActionsWithoutOnPress(graph: ProjectGraph): SourceHint[] {
  const hints: SourceHint[] = [];
  for (const [, info] of Object.entries(graph.screenRegistry)) {
    for (const a of info.actions) {
      if (a.handlerKind === "unknown" && !a.handlerTarget) {
        hints.push({
          file: a.loc.file,
          line: a.loc.line,
          snippet: "",
          rationale: "Action has no recognizable onPress handler",
        });
      }
    }
  }
  return hints;
}

function findElementsMissingTestID(
  graph: ProjectGraph,
  selector: Selector | undefined,
): SourceHint | null {
  if (!selector || selector.kind !== "coord") return null;
  // Coord selectors mean the plan generator could not find a stable selector.
  // Surface the first interactive element on a screen lacking testIDs.
  for (const [, info] of Object.entries(graph.screenRegistry)) {
    const targets = [...info.inputs, ...info.actions];
    for (const t of targets) {
      if (!t.testID) {
        return {
          file: t.loc.file,
          line: t.loc.line,
          snippet: "",
          rationale:
            "Element has no testID — add testID=\"...\" so the test plan can target it stably",
        };
      }
    }
  }
  return null;
}

export async function analyzeFailure(input: AnalyzeInput): Promise<FixContext> {
  const { plan, graph, failedStepIndex, failureReason, uiAtFailure, metroLog, runtimeLog, root } =
    input;
  const failedStep = plan.steps[failedStepIndex] ?? plan.steps[plan.steps.length - 1]!;
  const selector = selectorOfStep(failedStep);

  const visibleText = collectVisibleText(uiAtFailure);
  const focusedElement = findFocused(uiAtFailure);

  // JS error scan.
  const combinedLog = `${metroLog}\n${runtimeLog}`;
  let jsError: FixContext["logsSlice"]["jsError"];
  if (JS_ERROR_RE.test(combinedLog)) {
    const match = combinedLog.match(/(?:Error|Exception)[^\n]*\n([\s\S]+?)(?:\n\n|$)/);
    const msgLine = combinedLog.split("\n").find((l) => /(error|exception)/i.test(l)) ?? "";
    const stack = match?.[1] ?? "";
    const resolved = stack ? await resolveStack(stack, root) : null;
    jsError = {
      message: msgLine.trim(),
      stack,
      sourceMapped: !!resolved,
    };
  }

  // Source hints.
  const sourceHints: SourceHint[] = [];

  const elementLoc = findElementInScreens(graph, selector);
  if (elementLoc) {
    sourceHints.push({
      file: elementLoc.file,
      line: elementLoc.line,
      snippet: await readSnippet(elementLoc.file, elementLoc.line, root),
      rationale: `Failure target ${describeSelector(selector)} is declared here`,
    });
  }

  const missingTestID = findElementsMissingTestID(graph, selector);
  if (missingTestID) sourceHints.push(missingTestID);

  if (failedStep.type === "tap" && failureReason.includes("not found")) {
    sourceHints.push(...findActionsWithoutOnPress(graph).slice(0, 2));
  }

  // Probable cause ranking.
  const probableCauses: string[] = [];
  if (jsError) {
    probableCauses.push(`JS error in runtime logs: ${jsError.message.slice(0, 160)}`);
  }
  if (failedStep.type === "tap" && failureReason.includes("not found")) {
    probableCauses.push(
      `Tap target ${describeSelector(selector)} was not in the a11y tree — check that the element is rendered and has a testID`,
    );
  }
  if (failedStep.type === "type" && failureReason.includes("not found")) {
    probableCauses.push(
      `Input ${describeSelector(selector)} not present — confirm the screen renders before this step`,
    );
  }
  if (failedStep.type === "assert") {
    probableCauses.push(
      `Assertion failed: expected ${describeSelector(selector)} to be visible — handler may not have triggered, validation may be rejecting input, or success state may not be the expected one`,
    );
    if (selector?.kind === "text" && selector.value === "Saved") {
      probableCauses.push(
        "Save handler may be missing — verify the primary action's onPress dispatches the save",
      );
    }
  }

  // Single-line fix suggestion when high-confidence.
  let fixSuggestion: string | undefined;
  if (missingTestID) {
    fixSuggestion = `Add testID to ${missingTestID.file}:${missingTestID.line} so the test plan can target the element.`;
  } else if (failedStep.type === "assert" && elementLoc) {
    fixSuggestion = `Verify the onPress handler at ${elementLoc.file}:${elementLoc.line} actually triggers the expected effect.`;
  }

  return {
    failedStep,
    stepIndex: failedStepIndex,
    totalSteps: plan.steps.length,
    uiAtFailure: {
      a11yTree: uiAtFailure,
      visibleText: [...new Set(visibleText)].slice(0, 50),
      ...(focusedElement ? { focusedElement } : {}),
    },
    logsSlice: {
      metro: metroLog.split("\n").slice(-50).join("\n"),
      runtime: runtimeLog.split("\n").slice(-50).join("\n"),
      ...(jsError ? { jsError } : {}),
    },
    sourceHints,
    probableCauses,
    ...(fixSuggestion ? { fixSuggestion } : {}),
  };
}
