// .rn-mcp/config.json — user overrides surfaced via env or file.

import { promises as fs } from "node:fs";
import { configPath } from "./paths.js";

export interface RnMcpConfig {
  testUser?: {
    email?: string;
    password?: string;
    emailFieldTestID?: string;     // override input matching, e.g. "loginEmail"
    passwordFieldTestID?: string;  // e.g. "loginPassword"
    submitTestID?: string;         // e.g. "loginSubmit"
  };
  targets?: {
    iphone?: string;     // device name override
    ipad?: string;
    android?: string;    // AVD name override
  };
  permissions?: {
    push?: "grant" | "deny";
    camera?: "grant" | "deny";
    microphone?: "grant" | "deny";
    photos?: "grant" | "deny";
  };
}

export async function loadConfig(root?: string): Promise<RnMcpConfig> {
  let fromFile: RnMcpConfig = {};
  try {
    const raw = await fs.readFile(configPath(root), "utf8");
    fromFile = JSON.parse(raw) as RnMcpConfig;
  } catch {
    /* missing or unreadable; use env-only */
  }
  // Env overrides take priority for credentials so secrets don't have to live
  // on disk inside the repo.
  const envEmail = process.env.TEST_USER_EMAIL;
  const envPwd = process.env.TEST_USER_PASSWORD;
  if (envEmail || envPwd) {
    fromFile.testUser = fromFile.testUser ?? {};
    if (envEmail) fromFile.testUser.email = envEmail;
    if (envPwd) fromFile.testUser.password = envPwd;
  }
  return fromFile;
}
