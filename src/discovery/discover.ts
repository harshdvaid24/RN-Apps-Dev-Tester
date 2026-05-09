// rn.discover — read project metadata, enforce RN 0.81.4+ floor (§14.1).

import type { ProjectMeta } from "../types.js";
import { probeProjectMeta, compareSemver } from "./meta.js";
import { projectRoot } from "../utils/paths.js";

const MIN_RN_VERSION = "0.81.4";

export class UnsupportedRnVersionError extends Error {
  constructor(found: string) {
    super(
      `rn-cli-orchestrator-mcp requires React Native ${MIN_RN_VERSION}+ (found: ${found}). Upgrade or use a different MCP.`,
    );
    this.name = "UnsupportedRnVersionError";
  }
}

export async function discover(root = projectRoot()): Promise<ProjectMeta> {
  const meta = await probeProjectMeta(root);
  if (compareSemver(meta.rnVersion, MIN_RN_VERSION) < 0) {
    throw new UnsupportedRnVersionError(meta.rnVersion);
  }
  return meta;
}
