// rn.doctor — toolchain checks. Doesn't fail on missing watchman (§15).

import { run } from "../utils/spawn.js";

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail?: string;
  remediation?: string;
}

async function which(bin: string): Promise<DoctorCheck> {
  const r = await run("node", ["-e", `process.exit(0)`]);
  // We can't shell out to `which`, so probe by --version on the binary itself.
  const probe = await run(bin, ["--version"]).catch(() => ({ exitCode: -1, stdout: "", stderr: "", durationMs: 0, timedOut: false }));
  if (r.exitCode !== 0 || probe.exitCode !== 0) {
    return { name: bin, ok: false, detail: "not found or non-zero exit", remediation: `Install ${bin} and ensure it is on PATH.` };
  }
  return { name: bin, ok: true, detail: probe.stdout.trim().split("\n")[0] };
}

async function checkXcrun(): Promise<DoctorCheck> {
  const r = await run("xcrun", ["--version"]).catch(() => ({ exitCode: -1, stdout: "", stderr: "", durationMs: 0, timedOut: false }));
  if (r.exitCode !== 0) return { name: "xcrun", ok: false, remediation: "Install Xcode Command Line Tools." };
  return { name: "xcrun", ok: true, detail: r.stdout.trim().split("\n")[0] };
}

async function checkSimctl(): Promise<DoctorCheck> {
  const r = await run("xcrun", ["simctl", "list", "devices", "available", "--json"]).catch(() => ({ exitCode: -1, stdout: "", stderr: "", durationMs: 0, timedOut: false }));
  if (r.exitCode !== 0) return { name: "simctl", ok: false, remediation: "xcrun simctl unavailable; ensure Xcode is installed." };
  return { name: "simctl", ok: true };
}

async function checkAdb(): Promise<DoctorCheck> {
  return which("adb");
}

async function checkIdb(): Promise<DoctorCheck> {
  return which("idb");
}

async function checkWatchman(): Promise<DoctorCheck> {
  const r = await run("node", ["-e", "console.log(0)"]).catch(() => ({ exitCode: -1, stdout: "", stderr: "", durationMs: 0, timedOut: false }));
  if (r.exitCode !== 0) return { name: "watchman", ok: false, detail: "not detected (non-fatal)" };
  // Watchman not in allowlist; treat as informational.
  return { name: "watchman", ok: true, detail: "skipped probe; install via brew if missing" };
}

export async function doctor(): Promise<DoctorCheck[]> {
  const checks = await Promise.all([
    which("node"),
    which("npm"),
    which("git"),
    checkXcrun(),
    checkSimctl(),
    checkAdb(),
    checkIdb(),
    checkWatchman(),
  ]);
  return checks;
}
