// Sequential Target Manager (§7).
// Resolves named target slots → concrete UDIDs/serials, boots them, tracks
// per-target install fingerprints in state.

import type { Target, RnMcpState } from "../types.js";
import * as ios from "../drivers/ios.js";
import * as android from "../drivers/android.js";
import { log } from "../utils/logger.js";

export type TargetSlot = "iphone-16" | "ipad-pro-13" | "pixel-7-api-34" | string;

const DEFAULT_FALLBACKS: Record<string, string[]> = {
  "iphone-16": ["iPhone 16", "iPhone 15 Pro", "iPhone 14"],
  "ipad-pro-13": ["iPad Pro 13-inch (M4)", "iPad Pro 12.9-inch (6th generation)", "iPad Air (5th generation)"],
};

export async function resolveTarget(slot: TargetSlot, state: RnMcpState): Promise<Target> {
  // iOS slots
  if (slot.startsWith("iphone") || slot.startsWith("ipad")) {
    const cached = state.targets[slot];
    if (cached?.udid) {
      const all = await ios.listDevices();
      if (all.some((d) => d.udid === cached.udid)) {
        return { id: slot, platform: "ios", udid: cached.udid };
      }
    }
    const candidates = DEFAULT_FALLBACKS[slot] ?? [slot];
    for (const name of candidates) {
      const dev = await ios.findDeviceByName(name);
      if (dev) return { id: slot, platform: "ios", udid: dev.udid, deviceName: dev.name };
    }
    throw new Error(`No iOS simulator available matching slot '${slot}'`);
  }

  // Android slots
  if (slot.startsWith("pixel") || slot.startsWith("android")) {
    const cached = state.targets[slot];
    if (cached?.serial) {
      const devices = await android.listDevices();
      if (devices.some((d) => d.serial === cached.serial && d.state === "device")) {
        return { id: slot, platform: "android", serial: cached.serial };
      }
    }
    // Find any booted emulator first.
    const devices = await android.listDevices();
    const booted = devices.find(
      (d) => d.state === "device" && d.serial.startsWith("emulator-"),
    );
    if (booted) {
      return { id: slot, platform: "android", serial: booted.serial };
    }
    // Auto-start matching AVD. Slot id maps to AVD name with hyphens → underscores
    // (`pixel-7-api-34` → `Pixel_7_API_34`).
    const avdName = slot
      .replace(/-/g, "_")
      .replace(/\bpixel\b/i, "Pixel")
      .replace(/\bapi\b/i, "API");
    const serial = await android.startEmulator(avdName, { noSnapshot: true });
    return { id: slot, platform: "android", serial, avdName };
  }

  throw new Error(`Unknown target slot: ${slot}`);
}

export async function ensureBooted(target: Target): Promise<void> {
  if (target.platform === "ios") {
    if (!target.udid) throw new Error("iOS target missing udid");
    await ios.boot(target.udid);
    return;
  }
  if (!target.serial) throw new Error("Android target missing serial");
  if (!(await android.isEmulatorBooted(target.serial))) {
    throw new Error(
      `Android emulator '${target.serial}' is not fully booted. Wait for it to finish booting or start it manually.`,
    );
  }
}

export const DEFAULT_TARGETS: TargetSlot[] = ["iphone-16", "ipad-pro-13", "pixel-7-api-34"];
