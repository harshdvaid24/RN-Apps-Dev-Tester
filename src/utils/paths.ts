import { resolve, join } from "node:path";

export function projectRoot(): string {
  const env = process.env.RN_PROJECT_ROOT;
  if (env && env.length > 0) return resolve(env);
  return resolve(process.cwd());
}

export function mcpDir(root = projectRoot()): string {
  return join(root, ".rn-mcp");
}

export function statePath(root = projectRoot()): string {
  return join(mcpDir(root), "state.json");
}

export function auditPath(root = projectRoot()): string {
  return join(mcpDir(root), "audit.jsonl");
}

export function lockPath(root = projectRoot()): string {
  return join(mcpDir(root), "state.lock");
}

export function configPath(root = projectRoot()): string {
  return join(mcpDir(root), "config.json");
}
