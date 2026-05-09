// Metro lifecycle. Starts/stops/reloads the bundler.

import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { run } from "../utils/spawn.js";
import { log } from "../utils/logger.js";

const METRO_PORT = 8081;

interface MetroStatus {
  running: boolean;
  port?: number;
  pid?: number;
  projectRoot?: string;
}

async function fetchOk(url: string, timeoutMs = 1500): Promise<{ ok: boolean; body?: string }> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    const body = await res.text();
    return { ok: res.ok, body };
  } catch {
    return { ok: false };
  } finally {
    clearTimeout(t);
  }
}

export async function status(): Promise<MetroStatus> {
  const r = await fetchOk(`http://localhost:${METRO_PORT}/status`);
  if (!r.ok) return { running: false };
  // Metro responds "packager-status:running" when alive.
  return { running: r.body?.includes("running") ?? false, port: METRO_PORT };
}

export async function reload(): Promise<boolean> {
  const r = await fetchOk(`http://localhost:${METRO_PORT}/reload`);
  return r.ok;
}

export async function start(root: string): Promise<{ pid: number }> {
  const existing = await status();
  if (existing.running) {
    log.info("metro already running", { port: METRO_PORT });
    return { pid: -1 };
  }
  // Detached background process; stdout/stderr go to .rn-mcp/metro.log.
  const logDir = join(root, ".rn-mcp");
  await fs.mkdir(logDir, { recursive: true });
  const logFile = await fs.open(join(logDir, "metro.log"), "a");
  const child = spawn("npx", ["react-native", "start"], {
    cwd: root,
    detached: true,
    stdio: ["ignore", logFile.fd, logFile.fd],
    env: { ...process.env, RCT_METRO_PORT: String(METRO_PORT) },
  });
  child.unref();
  await logFile.close();

  // Wait up to 30s for /status to come up.
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const s = await status();
    if (s.running) return { pid: child.pid ?? -1 };
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("Metro did not become ready within 30s");
}

export async function stopByPid(pid: number): Promise<void> {
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    /* already gone */
  }
}

export async function tailMetroLog(root: string, lines = 50): Promise<string> {
  try {
    const raw = await fs.readFile(join(root, ".rn-mcp", "metro.log"), "utf8");
    return raw.split("\n").slice(-lines).join("\n");
  } catch {
    return "";
  }
}
