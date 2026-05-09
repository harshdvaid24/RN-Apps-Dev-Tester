// Atomic, locked state.json read/write.

import { promises as fs } from "node:fs";
import { dirname } from "node:path";
import type { RnMcpState } from "../types.js";
import { lockPath, statePath } from "../utils/paths.js";
import { withLock } from "./lock.js";

const EMPTY: RnMcpState = {
  version: 2,
  rnVersion: "0.0.0",
  lastBuild: {},
  targets: {},
};

async function readRaw(path: string): Promise<RnMcpState> {
  try {
    const raw = await fs.readFile(path, "utf8");
    const parsed = JSON.parse(raw) as RnMcpState;
    if (parsed.version !== 2) {
      // Migration: keep what we can, reset the rest.
      return { ...EMPTY, rnVersion: parsed.rnVersion ?? "0.0.0" };
    }
    return parsed;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { ...EMPTY };
    throw err;
  }
}

export async function readState(root?: string): Promise<RnMcpState> {
  return readRaw(statePath(root));
}

export async function writeState(state: RnMcpState, root?: string): Promise<void> {
  const path = statePath(root);
  await fs.mkdir(dirname(path), { recursive: true });
  const tmp = path + ".tmp";
  await fs.writeFile(tmp, JSON.stringify(state, null, 2), "utf8");
  await fs.rename(tmp, path);
}

export async function updateState<T>(
  mutator: (s: RnMcpState) => Promise<T> | T,
  root?: string,
): Promise<T> {
  return withLock(lockPath(root), async () => {
    const state = await readState(root);
    const result = await mutator(state);
    await writeState(state, root);
    return result;
  });
}
