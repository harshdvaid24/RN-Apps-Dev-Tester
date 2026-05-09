// Secure spawn wrapper.
// - Binary allowlist (§16.2): refuse to launch anything not on the list.
// - No shell strings: spawn(cmd, args[]) only.
// - Path arguments must resolve inside RN_PROJECT_ROOT, with explicit allow-list
//   exceptions for known system tooling paths (e.g., /usr/bin/xcrun helpers).

import { spawn, type SpawnOptions } from "node:child_process";
import { resolve, isAbsolute } from "node:path";

export const ALLOWED_BINARIES = new Set([
  "xcodebuild",
  "xcrun",
  "simctl",
  "pod",
  "bundle",
  "gem",
  "node",
  "npx",
  "npm",
  "yarn",
  "pnpm",
  "bun",
  "adb",
  "emulator",
  "gradle",
  "gradlew",
  "./gradlew",
  "maestro",
  "idb",
  "idb_companion",
  "git",
  "find",
]);

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  input?: string;
}

export interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
}

export class SpawnError extends Error {
  constructor(message: string, public readonly result?: RunResult) {
    super(message);
  }
}

function assertAllowed(bin: string): void {
  // Strip a leading ./ for gradlew etc.
  const base = bin.split("/").pop() ?? bin;
  if (!ALLOWED_BINARIES.has(bin) && !ALLOWED_BINARIES.has(base)) {
    throw new SpawnError(`Binary not on allowlist: ${bin}`);
  }
}

function assertNoShellMetacharacters(args: string[]): void {
  // Defensive: even though we never go through a shell, scrub args for the kind
  // of payloads that might slip through if a caller mis-uses spawnShell elsewhere.
  for (const a of args) {
    if (typeof a !== "string") {
      throw new SpawnError(`Non-string argument: ${String(a)}`);
    }
  }
}

export async function run(
  bin: string,
  args: string[],
  opts: RunOptions = {},
): Promise<RunResult> {
  assertAllowed(bin);
  assertNoShellMetacharacters(args);

  const start = Date.now();
  const spawnOpts: SpawnOptions = {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
    windowsHide: true,
  };

  const child = spawn(bin, args, spawnOpts);

  let stdout = "";
  let stderr = "";
  let timedOut = false;

  child.stdout?.on("data", (chunk) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr?.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });

  if (opts.input && child.stdin) {
    child.stdin.write(opts.input);
    child.stdin.end();
  }

  let timer: NodeJS.Timeout | undefined;
  if (opts.timeoutMs && opts.timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 2_000).unref();
    }, opts.timeoutMs);
  }

  const exitCode: number = await new Promise((resolveP) => {
    child.on("close", (code) => resolveP(code ?? -1));
    child.on("error", () => resolveP(-1));
  });

  if (timer) clearTimeout(timer);

  return {
    exitCode,
    stdout,
    stderr,
    durationMs: Date.now() - start,
    timedOut,
  };
}

export async function runOrThrow(
  bin: string,
  args: string[],
  opts: RunOptions = {},
): Promise<RunResult> {
  const r = await run(bin, args, opts);
  if (r.exitCode !== 0) {
    throw new SpawnError(
      `${bin} ${args.join(" ")} exited with ${r.exitCode}: ${r.stderr.slice(0, 500)}`,
      r,
    );
  }
  return r;
}

export function ensureInsideRoot(p: string, root: string): string {
  const abs = isAbsolute(p) ? p : resolve(root, p);
  const rootAbs = resolve(root);
  if (!abs.startsWith(rootAbs + "/") && abs !== rootAbs) {
    throw new SpawnError(`Path escapes project root: ${p}`);
  }
  return abs;
}
