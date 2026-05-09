// MCP tool registrations (§17). Every tool is wrapped in withAudit so failure
// modes are reproducible from .rn-mcp/audit.jsonl.

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { discover } from "../discovery/discover.js";
import { doctor } from "../discovery/doctor.js";
import * as ios from "../drivers/ios.js";
import * as android from "../drivers/android.js";
import * as metro from "../drivers/metro.js";
import { computeFingerprints } from "../fingerprint/fingerprint.js";
import { classifyChanges } from "../classify/classifier.js";
import { buildProjectGraph } from "../analyze/project-graph.js";
import { detectFeatureScope } from "../analyze/feature-scope.js";
import { generateTestPlan } from "../plan/generator.js";
import { runPlan } from "../runner/plan-runner.js";
import { dispatchActions } from "../runner/action-dispatcher.js";
import { testFeature } from "../runner/sequential-runner.js";
import { resolveTarget, ensureBooted, DEFAULT_TARGETS } from "../targets/manager.js";
import { withAudit } from "../state/audit.js";
import { readState } from "../state/store.js";
import { projectRoot } from "../utils/paths.js";

function ok<T>(value: T) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
  };
}

function err(message: string) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: JSON.stringify({ error: message }) }],
  };
}

export function registerAllTools(server: McpServer): void {
  // ─── Discovery & diagnostics ────────────────────────────────────────────

  server.tool(
    "rn.discover",
    "Probe the RN project: package manager, RN version (must be 0.81.4+), iOS scheme, Android applicationId, autolinked native modules, navigation/form/schema libraries.",
    {},
    async () => {
      const root = projectRoot();
      return withAudit("rn.discover", { root }, async () => {
        try {
          const meta = await discover(root);
          return ok(meta);
        } catch (e) {
          return err((e as Error).message);
        }
      });
    },
  );

  server.tool(
    "rn.doctor",
    "Toolchain diagnostics: node, git, xcrun/simctl, adb, idb, watchman.",
    {},
    async () => {
      return withAudit("rn.doctor", {}, async () => ok(await doctor()));
    },
  );

  server.tool(
    "rn.targets.list",
    "Enumerate available iOS simulators and connected Android devices/emulators.",
    {},
    async () => {
      return withAudit("rn.targets.list", {}, async () => {
        const [iosDevices, androidDevices] = await Promise.all([ios.listDevices(), android.listDevices()]);
        return ok({ ios: iosDevices, android: androidDevices });
      });
    },
  );

  server.tool(
    "rn.targets.boot",
    "Boot one or more target slots in sequence (idempotent).",
    {
      slots: z.array(z.string()).optional().describe("Default: iphone-16, ipad-pro-13, pixel-7-api-34"),
    },
    async ({ slots }: { slots?: string[] }) => {
      const root = projectRoot();
      return withAudit("rn.targets.boot", { slots }, async () => {
        const state = await readState(root);
        const list = slots ?? DEFAULT_TARGETS;
        const out = [];
        for (const slot of list) {
          const t = await resolveTarget(slot, state);
          await ensureBooted(t);
          out.push(t);
        }
        return ok(out);
      });
    },
  );

  // ─── Two big tools ─────────────────────────────────────────────────────

  server.tool(
    "rn.run",
    "Smart build/install/reload across targets sequentially. Classifies changes and dispatches the minimum action.",
    {
      targets: z.array(z.string()).optional(),
      gitRef: z.string().optional(),
    },
    async ({ targets, gitRef }: { targets?: string[]; gitRef?: string }) => {
      const root = projectRoot();
      return withAudit("rn.run", { targets, gitRef }, async () => {
        const meta = await discover(root);
        const state = await readState(root);
        const graph = await buildProjectGraph(root);
        const scope = await detectFeatureScope({
          root,
          graph,
          ...(gitRef !== undefined ? { gitRef } : {}),
        });
        const cls = classifyChanges(scope.filesChanged, {
          metroRunning: !!state.metro,
          depsChanged: scope.filesChanged.includes("package.json"),
        });
        const out = [];
        for (const slot of targets ?? DEFAULT_TARGETS) {
          const target = await resolveTarget(slot, state);
          await ensureBooted(target);
          const actions = target.platform === "ios" ? cls.ios : cls.android;
          const r = await dispatchActions(actions, { root, meta, target });
          out.push({ target: target.id, classification: cls, actions: r });
        }
        return ok({ classification: cls, perTarget: out });
      });
    },
  );

  server.tool(
    "rn.test.feature",
    "PRIMARY tool. Derive a test plan from code (git diff + nav tree + screen AST), run it sequentially across iPhone → iPad → Pixel. Returns either converged:true or structured FixContext.",
    {
      description: z.string().optional(),
      gitRef: z.string().optional(),
      targets: z.array(z.string()).optional(),
      maxIterations: z.number().optional(),
      failFast: z.boolean().optional(),
      fixturesSeed: z.string().optional(),
      dryRun: z.boolean().optional().describe("Skip device boot/build/install/launch; execute the plan against a synthetic a11y tree built from the project graph"),
    },
    async (args: {
      description?: string;
      gitRef?: string;
      targets?: string[];
      maxIterations?: number;
      failFast?: boolean;
      fixturesSeed?: string;
      dryRun?: boolean;
    }) => {
      const root = projectRoot();
      return withAudit("rn.test.feature", args, async () => {
        const result = await testFeature({
          root,
          ...(args.description !== undefined ? { description: args.description } : {}),
          ...(args.gitRef !== undefined ? { gitRef: args.gitRef } : {}),
          ...(args.targets !== undefined ? { targets: args.targets } : {}),
          ...(args.maxIterations !== undefined ? { maxIterations: args.maxIterations } : {}),
          ...(args.failFast !== undefined ? { failFast: args.failFast } : {}),
          ...(args.fixturesSeed !== undefined ? { fixturesSeed: args.fixturesSeed } : {}),
          ...(args.dryRun !== undefined ? { dryRun: args.dryRun } : {}),
        });
        return ok(result);
      });
    },
  );

  // ─── Code-analysis tools ───────────────────────────────────────────────

  server.tool(
    "rn.analyze.project",
    "Return the ProjectGraph: navigation tree + screen registry. Cached if no relevant change.",
    {},
    async () => {
      const root = projectRoot();
      return withAudit("rn.analyze.project", {}, async () => ok(await buildProjectGraph(root)));
    },
  );

  server.tool(
    "rn.analyze.scope",
    "Return FeatureScope from git diff (or working tree). Maps changed files to affected screens and the navigation path from rootScreen.",
    {
      gitRef: z.string().optional(),
      description: z.string().optional(),
    },
    async ({ gitRef, description }: { gitRef?: string; description?: string }) => {
      const root = projectRoot();
      return withAudit("rn.analyze.scope", { gitRef, description }, async () => {
        const graph = await buildProjectGraph(root);
        const scope = await detectFeatureScope({
          root,
          graph,
          ...(gitRef !== undefined ? { gitRef } : {}),
          ...(description !== undefined ? { description } : {}),
        });
        return ok(scope);
      });
    },
  );

  server.tool(
    "rn.analyze.plan",
    "Dry-run: produce a TestPlan without executing it. Useful for inspecting selectors/fixtures Claude would use.",
    {
      target: z.string().optional(),
      gitRef: z.string().optional(),
      description: z.string().optional(),
      fixturesSeed: z.string().optional(),
    },
    async ({
      target,
      gitRef,
      description,
      fixturesSeed,
    }: {
      target?: string;
      gitRef?: string;
      description?: string;
      fixturesSeed?: string;
    }) => {
      const root = projectRoot();
      return withAudit("rn.analyze.plan", { target, gitRef }, async () => {
        const meta = await discover(root);
        const state = await readState(root);
        const slot = target ?? "iphone-16";
        const t = await resolveTarget(slot, state).catch(() => ({
          id: slot,
          platform: slot.startsWith("pixel") ? ("android" as const) : ("ios" as const),
        }));
        const graph = await buildProjectGraph(root);
        const scope = await detectFeatureScope({
          root,
          graph,
          ...(gitRef !== undefined ? { gitRef } : {}),
          ...(description !== undefined ? { description } : {}),
        });
        const plan = generateTestPlan({
          projectGraph: graph,
          featureScope: scope,
          target: t,
          bundleId: t.platform === "ios" ? meta.iosBundleId : meta.androidApplicationId,
          ...(fixturesSeed !== undefined ? { fixturesSeed } : {}),
        });
        return ok(plan);
      });
    },
  );

  // ─── Granular escape hatches ───────────────────────────────────────────

  server.tool(
    "rn.fingerprint",
    "Compute native + JS fingerprints for both platforms.",
    {},
    async () => {
      const root = projectRoot();
      return withAudit("rn.fingerprint", {}, async () => ok(await computeFingerprints(root)));
    },
  );

  server.tool(
    "rn.classify",
    "Dry-run classifier. Pass an explicit list of changed files or let it derive from git diff.",
    {
      files: z.array(z.string()).optional(),
      gitRef: z.string().optional(),
      depsChanged: z.boolean().optional(),
      autolinkingChanged: z.boolean().optional(),
    },
    async ({
      files,
      gitRef,
      depsChanged,
      autolinkingChanged,
    }: {
      files?: string[];
      gitRef?: string;
      depsChanged?: boolean;
      autolinkingChanged?: boolean;
    }) => {
      const root = projectRoot();
      return withAudit("rn.classify", { files, gitRef }, async () => {
        let f = files;
        if (!f) {
          const graph = await buildProjectGraph(root);
          const scope = await detectFeatureScope({
            root,
            graph,
            ...(gitRef !== undefined ? { gitRef } : {}),
          });
          f = scope.filesChanged;
        }
        return ok(
          classifyChanges(f, {
            ...(depsChanged !== undefined ? { depsChanged } : {}),
            ...(autolinkingChanged !== undefined ? { autolinkingChanged } : {}),
          }),
        );
      });
    },
  );

  // Metro
  server.tool("rn.metro.status", "Metro packager status.", {}, async () =>
    withAudit("rn.metro.status", {}, async () => ok(await metro.status())),
  );
  server.tool("rn.metro.start", "Start Metro in the background.", {}, async () => {
    const root = projectRoot();
    return withAudit("rn.metro.start", {}, async () => ok(await metro.start(root)));
  });
  server.tool("rn.metro.reload", "Broadcast reload to all connected RN clients via Metro.", {}, async () =>
    withAudit("rn.metro.reload", {}, async () => ok({ ok: await metro.reload() })),
  );

  // Plan exec
  server.tool(
    "rn.plan.run",
    "Run a previously generated TestPlan against a single target.",
    { plan: z.unknown() },
    async ({ plan }: { plan: unknown }) => {
      return withAudit("rn.plan.run", {}, async () => ok(await runPlan(plan as never)));
    },
  );
}
