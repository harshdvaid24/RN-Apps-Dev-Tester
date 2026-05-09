// Append-only audit log (.rn-mcp/audit.jsonl).
// Secrets-aware redaction (§16.8): scan strings for high-entropy or known
// patterns and replace before writing.

import { promises as fs } from "node:fs";
import { dirname } from "node:path";
import { auditPath } from "../utils/paths.js";

const SECRET_PATTERNS: RegExp[] = [
  /AKIA[0-9A-Z]{16}/g,                    // AWS access key
  /ghp_[A-Za-z0-9]{20,}/g,                // GitHub PAT
  /sk-[A-Za-z0-9]{20,}/g,                 // generic secret
  /xox[baprs]-[A-Za-z0-9-]{10,}/g,        // Slack
  /[A-Za-z0-9_-]{32,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}/g, // JWT-ish
];

function redact(input: unknown): unknown {
  if (input == null) return input;
  if (typeof input === "string") {
    let out = input;
    for (const re of SECRET_PATTERNS) out = out.replace(re, "[REDACTED]");
    return out;
  }
  if (Array.isArray(input)) return input.map(redact);
  if (typeof input === "object") {
    const o: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input)) {
      if (/token|secret|password|api[_-]?key/i.test(k)) {
        o[k] = "[REDACTED]";
      } else {
        o[k] = redact(v);
      }
    }
    return o;
  }
  return input;
}

export interface AuditEvent {
  ts: string;
  tool: string;
  phase: "start" | "end" | "error" | "info";
  durationMs?: number;
  fields?: Record<string, unknown>;
}

export async function audit(event: Omit<AuditEvent, "ts">, root?: string): Promise<void> {
  const path = auditPath(root);
  await fs.mkdir(dirname(path), { recursive: true });
  const out: AuditEvent = {
    ts: new Date().toISOString(),
    ...event,
    fields: redact(event.fields) as Record<string, unknown> | undefined,
  };
  await fs.appendFile(path, JSON.stringify(out) + "\n", "utf8");
}

export async function withAudit<T>(
  tool: string,
  fields: Record<string, unknown>,
  fn: () => Promise<T>,
  root?: string,
): Promise<T> {
  const start = Date.now();
  await audit({ tool, phase: "start", fields }, root);
  try {
    const result = await fn();
    await audit(
      { tool, phase: "end", durationMs: Date.now() - start, fields: { ok: true } },
      root,
    );
    return result;
  } catch (err) {
    await audit(
      {
        tool,
        phase: "error",
        durationMs: Date.now() - start,
        fields: { message: err instanceof Error ? err.message : String(err) },
      },
      root,
    );
    throw err;
  }
}
