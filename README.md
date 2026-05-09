# rn-cli-orchestrator-mcp

Local-only stdio MCP server that turns the React Native CLI (bare, RN 0.81.4+)
dev/test/fix loop into a single conversation between Claude and the MCP.

> **Claude writes code → MCP reads diff + navigation tree + component AST → MCP
> generates plan → MCP runs it → MCP returns structured failure → Claude fixes
> the feature only → MCP re-derives plan and re-runs.**

The MCP is the **tester**. Claude is the **writer**. Claude never writes
Maestro YAML, never narrates screenshots, never hand-builds test flows.

See [`rncliorchestratormcpdesign.md`](./rncliorchestratormcpdesign.md) for the
full v2 design.

---

## Status

This codebase implements milestones 0–8 of the v2 design (§18):

| # | Module | File(s) |
|---|---|---|
| 0 | MCP stdio server, RN ≥ 0.81.4 enforcement, audit log | `src/index.ts`, `src/discovery/discover.ts`, `src/state/audit.ts` |
| 1 | iOS/Android/Metro adapters | `src/drivers/{ios,android,metro,ui-driver}.ts` |
| 2 | Fingerprint engine + classifier (§3 matrix) | `src/fingerprint/`, `src/classify/` |
| 3 | Smart `rn.run` dispatcher | `src/runner/action-dispatcher.ts` |
| 4 | Sequential multi-target manager | `src/targets/manager.ts`, `src/runner/sequential-runner.ts` |
| 5 | Code Analyzer — nav tree + screen AST + scope | `src/analyze/{project-graph,screen-analyzer,feature-scope}.ts` |
| 6 | Test Plan Generator + fixtures + selectors | `src/plan/{generator,fixtures,selectors}.ts` |
| 7 | UI Driver + plan runner | `src/drivers/ui-driver.ts`, `src/runner/plan-runner.ts` |
| 8 | `rn.test.feature` orchestration + Failure Analyzer | `src/runner/sequential-runner.ts`, `src/failure/{analyzer,sourcemap}.ts` |
| 9 | Hardening — file lock, secret redaction, binary allowlist | `src/state/lock.ts`, `src/state/audit.ts`, `src/utils/spawn.ts` |
| 10 | Skill + example `.mcp.json` | `skills/rn-cli-dev-loop/SKILL.md`, `examples/.mcp.json` |

---

## Install

```bash
npm install
npm run build
```

Then point Claude Code (or any MCP client) at `dist/index.js`. See
`examples/.mcp.json` for a starter configuration.

Set `RN_PROJECT_ROOT` to the absolute path of the React Native project Claude
should operate on.

---

## Tools (§17)

### Discovery

- `rn.discover` — RN version (rejects < 0.81.4), package manager, autolinking,
  navigation/form/schema libraries.
- `rn.doctor` — toolchain checks (xcrun, simctl, adb, idb, …).
- `rn.targets.list` — sims + emulators currently visible.
- `rn.targets.boot` — boot one or more target slots.

### The big two

- `rn.run` — smart build/install/reload, no test plan.
- `rn.test.feature` — **the primary tool**. Derives the test plan from code
  and executes it sequentially across iPhone → iPad → Pixel.

### Code analysis (v2)

- `rn.analyze.project` — ProjectGraph (navigation tree + screen registry).
- `rn.analyze.scope` — FeatureScope (changed files → affected screens →
  navigation path).
- `rn.analyze.plan` — dry-run; returns the TestPlan without executing.

### Granular escape hatches

- `rn.fingerprint`
- `rn.classify`
- `rn.metro.{status,start,reload}`
- `rn.plan.run`

---

## The loop, end-to-end

```
User: "Add the ability to edit the user's email on the profile screen."

Claude: [implements EditEmailScreen, updates navigation, adds Redux action]
        [calls rn.test.feature]

MCP:    [git diff: src/screens/EditEmail.tsx, src/store/profileSlice.ts]
        [parses navigation tree → finds EditEmail route]
        [computes path: Home → Settings → Profile → EditEmail]
        [analyzes EditEmail: TextInput (email), Save button, Cancel button]
        [generates plan with fixture email "test.user+a1b2@example.com"]
        [target 1: iPhone 16]
          [classifier: js_fingerprint changed → RELOAD]
          [reload via Metro]
          [run plan: launch → tap Settings → ...]
          [step 7 fails: tap Save did not trigger navigation]

MCP returns:
  converged: false
  perTarget: [{ target: "iphone-16", result: "fail", failure: {
    failedStep: { type: "assert", selector: { kind: "text", value: "Saved" } },
    probableCauses: [
      "Save button has no onPress handler — src/screens/EditEmail.tsx:34",
      ...
    ],
    sourceHints: [...],
  }}]

Claude: [reads sourceHints, patches src/screens/EditEmail.tsx onPress]
        [calls rn.test.feature again]

MCP:    [classifier: only EditEmail.tsx changed → RELOAD]
        [iPhone 16 → pass]
        [iPad Pro 13 → install only, run plan → pass]
        [Pixel 7 → build Android (first time) → install → run → pass]
        converged: true ✓
```

---

## Architecture

```
┌─────────────────────────────────────────────────────────────────────────┐
│                    Claude Code (stdio client)                           │
└──────────────────────────────┬──────────────────────────────────────────┘
                               │ MCP / stdio
┌──────────────────────────────▼──────────────────────────────────────────┐
│              rn-cli-orchestrator-mcp                                    │
│                                                                         │
│   Project Discovery ──▶ Code Analyzer ──▶ Test Plan Generator           │
│        │                                              │                 │
│        ▼                                              ▼                 │
│   Fingerprint ──▶ Classifier             Sequential Test Runner         │
│                       │                    target 1 → target 2 → ...    │
│                       ▼                              │                  │
│                 Action Dispatcher ──▶ UI Driver ──▶ Failure Analyzer    │
│                                                       │                 │
│                                                       ▼                 │
│   State Store ◀── Audit Log ◀── FixContext ──▶ returned to Claude       │
└─────────────────────────────────────────────────────────────────────────┘
```

---

## Security model (§16)

- stdio only; no HTTP server.
- Binary allowlist enforced at the spawn boundary (`src/utils/spawn.ts`).
- `spawn(cmd, args[])` — never a shell string.
- All paths resolved against `RN_PROJECT_ROOT`.
- Append-only audit log at `.rn-mcp/audit.jsonl` with secrets-aware redaction.
- Cooperative file lock on `.rn-mcp/state.lock` (PID + timestamp; stale-lock
  recovery).
- Telemetry off by default in env (`MOBILEMCP_DISABLE_TELEMETRY=1`,
  `XCODEBUILDMCP_TELEMETRY=off`, `DO_NOT_TRACK=1`).

---

## State on disk

```
.rn-mcp/
  state.json    — last build fingerprints, target install state, code analysis cache
  state.lock    — cooperative lock (auto-removed)
  audit.jsonl   — append-only event log
  metro.log     — captured Metro stdout/stderr
  config.json   — user overrides for target slots / TEST_USER_* creds (optional)
```
