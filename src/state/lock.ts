// Cooperative file lock for state.json (§15: "Concurrent tool calls").
// Implementation: O_EXCL on a sentinel file containing the holder's PID + ts.
// Stale-lock recovery: if the holder PID is dead OR the lock is older than the
// stale threshold, take it over.

import { promises as fs, openSync, closeSync, constants } from "node:fs";
import { dirname } from "node:path";

const STALE_MS = 60_000;
const POLL_MS = 100;

interface LockMeta {
  pid: number;
  startedAt: number;
}

async function ensureDir(p: string) {
  await fs.mkdir(dirname(p), { recursive: true });
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function tryAcquire(lockPath: string): Promise<boolean> {
  await ensureDir(lockPath);
  try {
    const fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o644);
    const meta: LockMeta = { pid: process.pid, startedAt: Date.now() };
    await fs.writeFile(lockPath, JSON.stringify(meta), { flag: "w" });
    closeSync(fd);
    return true;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    // Lock exists. Check if stale.
    try {
      const raw = await fs.readFile(lockPath, "utf8");
      const meta = JSON.parse(raw) as LockMeta;
      const age = Date.now() - meta.startedAt;
      if (age > STALE_MS || !isPidAlive(meta.pid)) {
        await fs.unlink(lockPath).catch(() => {});
        return tryAcquire(lockPath);
      }
    } catch {
      // Corrupt lock; reclaim.
      await fs.unlink(lockPath).catch(() => {});
      return tryAcquire(lockPath);
    }
    return false;
  }
}

export async function withLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  opts: { timeoutMs?: number } = {},
): Promise<T> {
  const deadline = Date.now() + (opts.timeoutMs ?? 30_000);
  while (Date.now() < deadline) {
    if (await tryAcquire(lockPath)) {
      try {
        return await fn();
      } finally {
        await fs.unlink(lockPath).catch(() => {});
      }
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  throw new Error(`Could not acquire ${lockPath} within ${opts.timeoutMs ?? 30_000}ms`);
}
