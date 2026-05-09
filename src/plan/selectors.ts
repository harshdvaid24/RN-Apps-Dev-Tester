// Selector resolution priority (§10.5): testID → accessibilityLabel → text → coord.

import type { Selector, ActionDescriptor, InputDescriptor } from "../types.js";

export function selectorForInput(input: InputDescriptor): Selector {
  if (input.testID) return { kind: "testID", value: input.testID };
  if (input.accessibilityLabel) return { kind: "label", value: input.accessibilityLabel };
  if (input.placeholder) return { kind: "text", value: input.placeholder, partial: true };
  // No reliable selector — flag with sentinel coords (will be picked up by the
  // failure analyzer to recommend adding testID).
  return { kind: "coord", x: 0, y: 0 };
}

export function selectorForAction(action: ActionDescriptor): Selector {
  if (action.testID) return { kind: "testID", value: action.testID };
  if (action.accessibilityLabel) return { kind: "label", value: action.accessibilityLabel };
  if (action.text) return { kind: "text", value: action.text, partial: true };
  return { kind: "coord", x: 0, y: 0 };
}

export function selectorRequiresCoord(s: Selector): boolean {
  return s.kind === "coord" && s.x === 0 && s.y === 0;
}
