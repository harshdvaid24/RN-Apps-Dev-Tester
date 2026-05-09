---
name: rn-cli-dev-loop
description: Use the RN CLI Orchestrator MCP to drive the write → test → fix loop for React Native CLI apps (RN 0.81.4+). Triggers when the user asks to add, fix, or change a feature in a bare RN project. The MCP plays the tester; you stay the writer — never write Maestro YAML.
---

# rn-cli-dev-loop

You write code. The MCP figures out **what to test** by reading the code, runs
the test plan against an iPhone sim → iPad sim → Pixel emu (sequential), and
returns either `converged: true` or a structured **FixContext** pointing at the
file:line you need to change.

## When to use which tool

| You want to... | Call |
|---|---|
| Iterate on a feature you just wrote | `rn.test.feature` *(default — start here)* |
| Build / install / reload only, no test plan | `rn.run` |
| Inspect what plan would run without executing | `rn.analyze.plan` |
| Inspect the navigation tree / screen registry | `rn.analyze.project` |
| Inspect what files the MCP thinks changed | `rn.analyze.scope` |
| Verify the toolchain | `rn.doctor` |
| Probe sims / emulators | `rn.targets.list` |
| Force-reload Metro | `rn.metro.reload` |

## The loop

1. User asks for a feature.
2. You write the code (screens, navigation entries, store slices).
3. You call `rn.test.feature` with no arguments. The MCP:
   - Detects what changed via git diff.
   - Builds the navigation tree + screen AST.
   - Computes the path from root → affected screen.
   - Generates fixtures (email, password, name, …) deterministically.
   - Picks the primary action via heuristic (Save/Submit/…).
   - Runs the plan on iPhone 16 → iPad Pro → Pixel.
4. If `converged: true`: done.
5. If not: read `perTarget[N].failure.fixSuggestion`, then `probableCauses`,
   then `sourceHints`. Patch only the cause. Re-call `rn.test.feature`.

## Anti-patterns

- **Don't** write Maestro YAML or describe the test flow in prose. The MCP does
  it. If you find yourself writing `tap "Save"` in a comment, stop — call
  `rn.analyze.plan` instead and verify the MCP picks the same target.
- **Don't** rebuild manually. `rn.test.feature` calls the classifier and only
  rebuilds when fingerprints actually changed.
- **Don't** loop more than `maxIterations` (default 5). If the same FixContext
  comes back twice in a row, surface it to the user — there's something the
  MCP doesn't understand and a human needs to see it.

## Reading FixContext

Field priority when you read a failure:

1. `fixSuggestion` — single-line, when high-confidence.
2. `probableCauses[0]` — top-ranked cause.
3. `sourceHints[*]` — file:line + snippet + rationale. Patch here.
4. `logsSlice.jsError` — if present, the JS error is usually the real cause.
5. `uiAtFailure.visibleText` — what was on screen when the assertion failed.

If `failedStep.selector.kind === "coord"`, the plan generator could not find a
testID/label/text for the element. The fix is almost always: **add a testID**
to the element identified by `sourceHints[0]`.

## Targets

Default: `iphone-16, ipad-pro-13, pixel-7-api-34`. Override per call via
`targets: ["iphone-16"]` for a faster inner loop, then run all three before
declaring done.
