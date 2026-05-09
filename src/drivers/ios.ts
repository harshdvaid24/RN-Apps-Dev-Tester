// iOS simulator driver via xcrun simctl + idb.

import type { AccessibilityNode, Selector, Target } from "../types.js";
import { run, runOrThrow } from "../utils/spawn.js";
import { log } from "../utils/logger.js";

export interface SimDevice {
  udid: string;
  name: string;
  state: "Booted" | "Shutdown" | string;
  runtime: string;
}

export async function listDevices(): Promise<SimDevice[]> {
  const r = await run("xcrun", ["simctl", "list", "devices", "available", "--json"]).catch(
    () => null,
  );
  if (!r || r.exitCode !== 0) return [];
  try {
    const parsed = JSON.parse(r.stdout) as {
      devices: Record<string, Array<{ udid: string; name: string; state: string }>>;
    };
    const out: SimDevice[] = [];
    for (const [runtime, devices] of Object.entries(parsed.devices)) {
      for (const d of devices) {
        out.push({
          udid: d.udid,
          name: d.name,
          state: d.state as SimDevice["state"],
          runtime,
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

export async function findDeviceByName(name: string): Promise<SimDevice | undefined> {
  const devices = await listDevices();
  return devices.find((d) => d.name === name) ?? devices.find((d) => d.name.startsWith(name));
}

export async function boot(udid: string): Promise<void> {
  // simctl boot is idempotent if already booted.
  await run("xcrun", ["simctl", "boot", udid]);
  // Wait for booted state.
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const r = await run("xcrun", ["simctl", "list", "devices", "--json"]);
    if (r.exitCode !== 0) break;
    try {
      const parsed = JSON.parse(r.stdout) as {
        devices: Record<string, Array<{ udid: string; state: string }>>;
      };
      const all = Object.values(parsed.devices).flat();
      const dev = all.find((d) => d.udid === udid);
      if (dev?.state === "Booted") return;
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Simulator ${udid} did not boot within 30s`);
}

export async function install(udid: string, appPath: string): Promise<void> {
  await runOrThrow("xcrun", ["simctl", "install", udid, appPath]);
}

export async function launch(udid: string, bundleId: string): Promise<void> {
  await runOrThrow("xcrun", ["simctl", "launch", udid, bundleId]);
}

export async function terminate(udid: string, bundleId: string): Promise<void> {
  await run("xcrun", ["simctl", "terminate", udid, bundleId]);
}

export async function uninstall(udid: string, bundleId: string): Promise<void> {
  await run("xcrun", ["simctl", "uninstall", udid, bundleId]);
}

export async function openUrl(udid: string, url: string): Promise<void> {
  await runOrThrow("xcrun", ["simctl", "openurl", udid, url]);
}

export async function grantPermission(
  udid: string,
  service: "all" | "calendar" | "contacts-limited" | "contacts" | "location" | "location-always" | "photos-add" | "photos" | "media-library" | "microphone" | "motion" | "reminders" | "siri",
  bundleId: string,
): Promise<void> {
  // simctl privacy <udid> grant <service> <bundle>
  await run("xcrun", ["simctl", "privacy", udid, "grant", service, bundleId]);
}

export async function disableAnimations(udid: string): Promise<void> {
  // Reduce-motion via UIKit accessibility setting.
  await run("xcrun", [
    "simctl",
    "spawn",
    udid,
    "defaults",
    "write",
    "com.apple.UIKit",
    "UIAccessibilityIsReduceMotionEnabled",
    "1",
  ]);
}

// ─── UI driver via idb ──────────────────────────────────────────────────────

export async function idbConnect(udid: string): Promise<void> {
  await run("idb", ["connect", udid]).catch(() => {
    /* connect can be a no-op if already connected */
  });
}

export async function idbTap(udid: string, x: number, y: number): Promise<void> {
  await runOrThrow("idb", ["ui", "tap", "--udid", udid, String(x), String(y)]);
}

export async function idbType(udid: string, text: string): Promise<void> {
  await runOrThrow("idb", ["ui", "text", "--udid", udid, text]);
}

export async function idbKey(udid: string, key: string): Promise<void> {
  await runOrThrow("idb", ["ui", "key", "--udid", udid, key]);
}

export async function idbSwipe(
  udid: string,
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
): Promise<void> {
  await runOrThrow("idb", [
    "ui",
    "swipe",
    "--udid",
    udid,
    String(fromX),
    String(fromY),
    String(toX),
    String(toY),
  ]);
}

export async function idbA11yDescribe(udid: string): Promise<AccessibilityNode> {
  const r = await run("idb", ["ui", "describe-all", "--udid", udid, "--json"]);
  if (r.exitCode !== 0) return { children: [] };
  try {
    const parsed = JSON.parse(r.stdout);
    return adaptIdbNode(parsed);
  } catch (err) {
    log.warn("idb describe-all parse failed", { error: (err as Error).message });
    return { children: [] };
  }
}

function adaptIdbNode(raw: unknown): AccessibilityNode {
  if (raw == null || typeof raw !== "object") return {};
  if (Array.isArray(raw)) return { children: raw.map(adaptIdbNode) };
  const o = raw as Record<string, unknown>;
  const node: AccessibilityNode = {};
  if (typeof o.AXLabel === "string") node.label = o.AXLabel;
  if (typeof o.AXValue === "string") node.text = o.AXValue;
  if (typeof o.role === "string") node.role = o.role as string;
  if (typeof o.AXUniqueId === "string") node.testID = o.AXUniqueId;
  // idb returns frame as { x, y, width, height }.
  const frame = o.frame as Record<string, number> | undefined;
  if (frame && typeof frame.x === "number" && typeof frame.y === "number") {
    node.frame = {
      x: frame.x,
      y: frame.y,
      width: frame.width ?? 0,
      height: frame.height ?? 0,
    };
  }
  if (Array.isArray(o.children)) node.children = o.children.map(adaptIdbNode);
  return node;
}

// ─── Find element by selector ───────────────────────────────────────────────

export interface FoundElement {
  testID?: string;
  label?: string;
  text?: string;
  frame?: { x: number; y: number; width: number; height: number };
}

export async function findElement(
  udid: string,
  selector: Selector,
): Promise<FoundElement | null> {
  const tree = await idbA11yDescribe(udid);
  return findInTree(tree, selector);
}

function findInTree(node: AccessibilityNode, selector: Selector): FoundElement | null {
  const match = (n: AccessibilityNode): boolean => {
    if (selector.kind === "testID") return n.testID === selector.value;
    if (selector.kind === "label") return n.label === selector.value;
    if (selector.kind === "text") {
      const hay = `${n.text ?? ""} ${n.label ?? ""}`;
      return selector.partial ? hay.includes(selector.value) : hay === selector.value;
    }
    return false;
  };
  if (match(node)) {
    return {
      testID: node.testID,
      label: node.label,
      text: node.text,
      ...(node.frame ? { frame: node.frame } : {}),
    };
  }
  for (const c of node.children ?? []) {
    const r = findInTree(c, selector);
    if (r) return r;
  }
  return null;
}

export async function tailLog(udid: string, lines = 50): Promise<string> {
  // simctl spawn log show is the canonical way; fall back to nothing on error.
  const r = await run("xcrun", [
    "simctl",
    "spawn",
    udid,
    "log",
    "show",
    "--last",
    "30s",
    "--style",
    "compact",
  ]).catch(() => null);
  if (!r || r.exitCode !== 0) return "";
  return r.stdout.split("\n").slice(-lines).join("\n");
}
