// Single-target plan runner. Executes each TestStep in sequence, reports the
// failing step + UI snapshot.

import type {
  AccessibilityNode,
  FixContext,
  Selector,
  Target,
  TestPlan,
  TestStep,
} from "../types.js";
import { driverFor, type UiDriver } from "../drivers/ui-driver.js";
import { tailMetroLog } from "../drivers/metro.js";
import { log } from "../utils/logger.js";

const STEP_TIMEOUT_MS = 15_000;
const POLL_MS = 400;

export interface RunPlanResult {
  ok: boolean;
  stepsRun: number;
  failedStep?: TestStep;
  failedStepIndex?: number;
  failureReason?: string;
  uiAtFailure?: AccessibilityNode;
  durationMs: number;
}

async function waitFor(
  driver: UiDriver,
  selector: Selector,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await driver.find(selector);
    if (r.found) return true;
    await new Promise((res) => setTimeout(res, POLL_MS));
  }
  return false;
}

export async function runPlan(plan: TestPlan): Promise<RunPlanResult> {
  const driver = driverFor(plan.target);
  await driver.disableAnimations().catch(() => {});

  const start = Date.now();
  for (let i = 0; i < plan.steps.length; i++) {
    const step = plan.steps[i]!;
    log.debug("plan step", { i, type: step.type });

    try {
      switch (step.type) {
        case "launch":
          await driver.launch(step.bundleId);
          await new Promise((r) => setTimeout(r, 1500));
          break;
        case "wait": {
          if (step.selector) {
            const ok = await waitFor(driver, step.selector, step.ms ?? 5000);
            if (!ok) {
              return failure(driver, plan, i, "wait timed out", start);
            }
          } else {
            await new Promise((r) => setTimeout(r, step.ms ?? 1000));
          }
          break;
        }
        case "tap": {
          // Wait briefly for element to appear before tapping.
          if (step.selector.kind !== "coord") {
            const ok = await waitFor(driver, step.selector, 4000);
            if (!ok) return failure(driver, plan, i, "target element not found", start);
          }
          const r = await driver.tap(step.selector);
          if (!r.ok) return failure(driver, plan, i, r.reason ?? "tap failed", start);
          await new Promise((r) => setTimeout(r, 400));
          break;
        }
        case "type": {
          if (step.selector.kind !== "coord") {
            const ok = await waitFor(driver, step.selector, 4000);
            if (!ok) return failure(driver, plan, i, "input not found", start);
          }
          const r = await driver.type(step.selector, step.text);
          if (!r.ok) return failure(driver, plan, i, r.reason ?? "type failed", start);
          break;
        }
        case "swipe":
          await driver.swipe(step.from, step.to);
          break;
        case "back":
          await driver.back();
          break;
        case "assert": {
          const ok = await waitFor(driver, step.selector, STEP_TIMEOUT_MS);
          if (step.condition === "notVisible") {
            if (ok) return failure(driver, plan, i, "element unexpectedly visible", start);
            break;
          }
          if (!ok) return failure(driver, plan, i, "assertion failed: element not visible", start);
          if (step.condition === "textEquals" && step.expected) {
            const r = await driver.find(step.selector);
            if (r.element?.text !== step.expected) {
              return failure(
                driver,
                plan,
                i,
                `text mismatch: expected '${step.expected}', got '${r.element?.text}'`,
                start,
              );
            }
          }
          break;
        }
      }
    } catch (err) {
      return failure(driver, plan, i, (err as Error).message, start);
    }
  }

  return { ok: true, stepsRun: plan.steps.length, durationMs: Date.now() - start };
}

async function failure(
  driver: UiDriver,
  plan: TestPlan,
  i: number,
  reason: string,
  start: number,
): Promise<RunPlanResult> {
  const ui = await driver.describe().catch(() => ({ children: [] }) as AccessibilityNode);
  return {
    ok: false,
    stepsRun: i,
    failedStep: plan.steps[i],
    failedStepIndex: i,
    failureReason: reason,
    uiAtFailure: ui,
    durationMs: Date.now() - start,
  };
}
