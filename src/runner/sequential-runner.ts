// Sequential Test Runner (§11). Orchestrates classifier → dispatcher → plan
// generation → plan run → failure analysis across a list of targets.

import type {
  Action,
  ClassificationResult,
  PerTargetResult,
  ProjectGraph,
  ProjectMeta,
  RnMcpState,
  Target,
  TestFeatureResult,
} from "../types.js";
import { classifyChanges } from "../classify/classifier.js";
import { computeFingerprints } from "../fingerprint/fingerprint.js";
import { detectFeatureScope } from "../analyze/feature-scope.js";
import { generateTestPlan } from "../plan/generator.js";
import { runPlan } from "./plan-runner.js";
import { dispatchActions } from "./action-dispatcher.js";
import { analyzeFailure } from "../failure/analyzer.js";
import { tailMetroLog } from "../drivers/metro.js";
import { discover } from "../discovery/discover.js";
import { buildProjectGraph } from "../analyze/project-graph.js";
import { ensureBooted, resolveTarget, DEFAULT_TARGETS, type TargetSlot } from "../targets/manager.js";
import { updateState, readState } from "../state/store.js";
import { audit } from "../state/audit.js";
import { log } from "../utils/logger.js";
import { loadConfig } from "../utils/config.js";
import { dryRunPlan } from "./dry-run.js";

export interface TestFeatureOptions {
  root: string;
  description?: string;
  gitRef?: string;
  targets?: TargetSlot[];
  failFast?: boolean;
  fixturesSeed?: string;
  maxIterations?: number;
  // When true, skip device boot/build/install/launch and execute the plan
  // against a synthetic a11y tree built from the project graph. Useful for
  // CI sanity checks or for environments without a real simulator.
  dryRun?: boolean;
}

function actionsForTarget(c: ClassificationResult, target: Target): Action[] {
  return target.platform === "ios" ? c.ios : c.android;
}

function summarizePlanInputs(graph: ProjectGraph, screen: string): string[] {
  const info = graph.screenRegistry[screen];
  if (!info) return [];
  return info.inputs.map((i) => i.testID ?? i.accessibilityLabel ?? i.placeholder ?? "input");
}

export async function testFeature(opts: TestFeatureOptions): Promise<TestFeatureResult> {
  const root = opts.root;
  const targets = opts.targets ?? DEFAULT_TARGETS;
  const failFast = opts.failFast ?? true;

  const meta: ProjectMeta = await discover(root);
  const state: RnMcpState = await readState(root);
  const config = await loadConfig(root);

  // Build / refresh project graph.
  const graph = await buildProjectGraph(root);

  // Detect feature scope.
  const scope = await detectFeatureScope({
    root,
    graph,
    ...(opts.gitRef !== undefined ? { gitRef: opts.gitRef } : {}),
    ...(opts.description !== undefined ? { description: opts.description } : {}),
  });

  // Persist the latest analysis.
  await updateState(async (s) => {
    s.v2_codeAnalysis = s.v2_codeAnalysis ?? {};
    s.v2_codeAnalysis.navigationTreeHash = graph.hash;
    s.v2_codeAnalysis.navigationTreeCachedAt = Date.now();
    s.v2_codeAnalysis.screenRegistry = Object.fromEntries(
      Object.entries(graph.screenRegistry).map(([k, v]) => [k, { path: v.path, componentName: v.componentName }]),
    );
    s.v2_codeAnalysis.lastFeatureScope = {
      gitRef: opts.gitRef ?? "HEAD",
      filesChanged: scope.filesChanged,
      screensAffected: scope.screensAffected,
      entryScreen: scope.entryScreen,
      navigationPath: scope.navigationPath,
    };
  }, root);

  if (scope.filesChanged.length === 0 && scope.screensAffected.length === 0) {
    return { converged: true, iterationsUsed: 0, perTarget: [], reason: "no changes detected" };
  }

  // Dry-run path: synthesize results from the project graph without booting
  // any devices or building the app.
  if (opts.dryRun) {
    const dryResults: PerTargetResult[] = [];
    for (const slot of targets) {
      const platform: "ios" | "android" = slot.startsWith("pixel") || slot.startsWith("android")
        ? "android"
        : "ios";
      const target = { id: slot, platform, udid: "DRY", serial: "DRY" };
      const cls = classifyChanges(scope.filesChanged, { metroRunning: true });
      const bundleId = platform === "ios" ? meta.iosBundleId : meta.androidApplicationId;
      const plan = generateTestPlan({
        projectGraph: graph, featureScope: scope, target, bundleId,
        ...(opts.fixturesSeed !== undefined ? { fixturesSeed: opts.fixturesSeed } : {}),
        ...(config.testUser ? { testUser: config.testUser } : {}),
      });
      const dr = await dryRunPlan(plan, graph);
      dryResults.push({
        target: target.id, classification: cls,
        actionsTaken: platform === "ios" ? cls.ios : cls.android,
        planSummary: { steps: plan.steps.length, inputs: Object.keys(plan.fixtures) },
        result: dr.ok ? "pass" : "fail",
        durationMs: dr.durationMs,
        ...(dr.ok ? {} : {
          failure: {
            failedStep: dr.failedStep!,
            stepIndex: dr.failedStepIndex ?? 0,
            totalSteps: plan.steps.length,
            uiAtFailure: { a11yTree: dr.uiAtFailure ?? { children: [] }, visibleText: [] },
            logsSlice: { metro: "(dry-run)", runtime: dr.trace.join("\n") },
            sourceHints: [],
            probableCauses: [dr.failureReason ?? "unknown"],
          },
        }),
      });
      // Surface the dry-run trace in the audit log so it's reviewable later.
      await audit({ tool: "rn.test.feature.dryRun", phase: "info", fields: { target: target.id, trace: dr.trace } }, root);
    }
    return {
      converged: dryResults.every((r) => r.result === "pass"),
      iterationsUsed: 1,
      perTarget: dryResults,
    };
  }

  // Compute fingerprints once (per call).
  const fp = await computeFingerprints(root);

  const perTarget: PerTargetResult[] = [];
  const seen = new Set<Action>();

  for (const slot of targets) {
    const target = await resolveTarget(slot, state);
    await ensureBooted(target);

    const lastInstalled = state.targets[slot]?.lastInstalledFingerprint;
    const platformFp = target.platform === "ios" ? fp.ios.native : fp.android.native;
    const installed = lastInstalled === platformFp;

    const cls = classifyChanges(scope.filesChanged, {
      depsChanged: scope.filesChanged.includes("package.json"),
      autolinkingChanged: false,
      metroRunning: !!state.metro,
    });
    const actions = actionsForTarget(cls, target);

    // For target N>1, skip rebuild if same fingerprint already installed.
    const filtered = installed ? actions.filter((a) => !a.startsWith("REBUILD")) : actions;

    const dispatch = await dispatchActions(filtered, { root, meta, target });
    const actionsTaken: Action[] = dispatch.map((d) => d.action);
    actionsTaken.forEach((a) => seen.add(a));

    if (dispatch.some((d) => !d.ok)) {
      const last = dispatch.find((d) => !d.ok)!;
      const failure = await analyzeFailure({
        plan: { description: "(no plan)", target, steps: [], fixtures: {}, expectedAssertions: [], hash: "" },
        graph,
        failedStepIndex: 0,
        failureReason: last.error ?? "dispatch failed",
        uiAtFailure: { children: [] },
        metroLog: await tailMetroLog(root),
        runtimeLog: "",
        root,
      });
      perTarget.push({
        target: target.id,
        classification: cls,
        actionsTaken,
        planSummary: { steps: 0, inputs: [] },
        result: "fail",
        durationMs: dispatch.reduce((s, d) => s + d.durationMs, 0),
        failure,
      });
      if (failFast) break;
      else continue;
    }

    // Generate plan for this target.
    const bundleId = target.platform === "ios" ? meta.iosBundleId : meta.androidApplicationId;
    const plan = generateTestPlan({
      projectGraph: graph,
      featureScope: scope,
      target,
      bundleId,
      ...(opts.fixturesSeed !== undefined ? { fixturesSeed: opts.fixturesSeed } : {}),
      ...(config.testUser ? { testUser: config.testUser } : {}),
    });

    const runResult = await runPlan(plan);

    if (runResult.ok) {
      // Update install fingerprint.
      await updateState(async (s) => {
        s.targets[slot] = s.targets[slot] ?? {};
        s.targets[slot]!.lastInstalledFingerprint = platformFp;
        if (target.udid) s.targets[slot]!.udid = target.udid;
        if (target.serial) s.targets[slot]!.serial = target.serial;
      }, root);
      perTarget.push({
        target: target.id,
        classification: cls,
        actionsTaken,
        planSummary: {
          steps: plan.steps.length,
          inputs: summarizePlanInputs(graph, scope.screensAffected[0] ?? ""),
        },
        result: "pass",
        durationMs: runResult.durationMs,
      });
      continue;
    }

    // Failure path.
    const driverLog = await (async () => {
      try {
        if (target.platform === "ios") {
          const ios = await import("../drivers/ios.js");
          return ios.tailLog(target.udid!, 50);
        }
        const android = await import("../drivers/android.js");
        return android.logcatTail(target.serial!, 50);
      } catch {
        return "";
      }
    })();

    const failure = await analyzeFailure({
      plan,
      graph,
      failedStepIndex: runResult.failedStepIndex ?? 0,
      failureReason: runResult.failureReason ?? "step failed",
      uiAtFailure: runResult.uiAtFailure ?? { children: [] },
      metroLog: await tailMetroLog(root),
      runtimeLog: driverLog,
      root,
    });

    perTarget.push({
      target: target.id,
      classification: cls,
      actionsTaken,
      planSummary: {
        steps: plan.steps.length,
        inputs: summarizePlanInputs(graph, scope.screensAffected[0] ?? ""),
      },
      result: "fail",
      durationMs: runResult.durationMs,
      failure,
    });

    if (failFast) break;
  }

  const converged = perTarget.length > 0 && perTarget.every((r) => r.result === "pass");
  const lastFailure = perTarget.find((r) => r.result === "fail")?.failure;

  await audit(
    {
      tool: "rn.test.feature",
      phase: "info",
      fields: {
        converged,
        targets: perTarget.map((p) => ({ id: p.target, result: p.result })),
      },
    },
    root,
  );

  return {
    converged,
    iterationsUsed: 1,
    perTarget,
    ...(lastFailure?.fixSuggestion ? { nextSuggestion: lastFailure.fixSuggestion } : {}),
  };
}
