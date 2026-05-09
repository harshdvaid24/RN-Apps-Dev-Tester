// Source-map back-resolution for JS errors. We try to convert a Hermes/Metro
// stack frame at <bundlePath>:<line>:<col> into a source-mapped frame.

import { promises as fs } from "node:fs";
import { join } from "node:path";
import { SourceMapConsumer } from "source-map";

export interface ResolvedFrame {
  source: string;
  line: number;
  column: number;
  name?: string;
}

interface StackFrame {
  bundlePath: string;
  line: number;
  column: number;
}

const FRAME_RE = /at\s+([^\s]+)\s*\(([^):]+):(\d+):(\d+)\)/;
const FRAME_BARE_RE = /([^\s()]+):(\d+):(\d+)/;

export function parseFirstFrame(stack: string): StackFrame | undefined {
  for (const line of stack.split("\n")) {
    const m = line.match(FRAME_RE) ?? line.match(FRAME_BARE_RE);
    if (!m) continue;
    if (m.length === 5 && m[2] && m[3] && m[4]) {
      return { bundlePath: m[2], line: parseInt(m[3], 10), column: parseInt(m[4], 10) };
    }
    if (m.length === 4 && m[1] && m[2] && m[3]) {
      return { bundlePath: m[1], line: parseInt(m[2], 10), column: parseInt(m[3], 10) };
    }
  }
  return undefined;
}

export async function resolveStack(stack: string, root: string): Promise<ResolvedFrame | null> {
  const frame = parseFirstFrame(stack);
  if (!frame) return null;
  // Look for a sibling .map file. Metro typically serves the bundle from
  // localhost:8081; in offline mode we look for a generated map under
  // android/app/build/intermediates or ios/build/.
  const candidates = [
    `${frame.bundlePath}.map`,
    join(root, "android", "app", "build", "generated", "assets", "react", "release", "index.android.bundle.map"),
    join(root, "ios", "build", "main.jsbundle.map"),
  ];
  for (const c of candidates) {
    try {
      const raw = await fs.readFile(c, "utf8");
      const consumer = await new SourceMapConsumer(raw);
      const pos = consumer.originalPositionFor({ line: frame.line, column: frame.column });
      consumer.destroy();
      if (pos.source && pos.line) {
        return {
          source: pos.source,
          line: pos.line,
          column: pos.column ?? 0,
          ...(pos.name ? { name: pos.name } : {}),
        };
      }
    } catch {
      /* keep trying */
    }
  }
  return null;
}
