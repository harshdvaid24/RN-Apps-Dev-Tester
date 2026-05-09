// Unified UI driver — abstracts iOS (idb/simctl) vs Android (adb) so the plan
// runner can be platform-agnostic.

import type { AccessibilityNode, Selector, Target, TestStep } from "../types.js";
import * as ios from "./ios.js";
import * as android from "./android.js";

export interface UiDriver {
  launch(bundleId: string): Promise<void>;
  terminate(bundleId: string): Promise<void>;
  tap(selector: Selector): Promise<{ ok: boolean; reason?: string }>;
  type(selector: Selector, text: string): Promise<{ ok: boolean; reason?: string }>;
  swipe(from: { x: number; y: number }, to: { x: number; y: number }): Promise<void>;
  back(): Promise<void>;
  describe(): Promise<AccessibilityNode>;
  find(selector: Selector): Promise<{ found: boolean; element?: { testID?: string; label?: string; text?: string } }>;
  tailLog(lines?: number): Promise<string>;
  openUrl(url: string): Promise<void>;
  disableAnimations(): Promise<void>;
}

const DEFAULT_DEVICE_BOUNDS = { width: 390, height: 844 };

function centerForSelector(s: Selector): { x: number; y: number } {
  if (s.kind === "coord") return { x: s.x, y: s.y };
  return { x: DEFAULT_DEVICE_BOUNDS.width / 2, y: DEFAULT_DEVICE_BOUNDS.height / 2 };
}

function centerOfFrame(frame: { x: number; y: number; width: number; height: number }): {
  x: number;
  y: number;
} {
  return { x: Math.round(frame.x + frame.width / 2), y: Math.round(frame.y + frame.height / 2) };
}

export function makeIosDriver(target: Target): UiDriver {
  const udid = target.udid!;
  return {
    async launch(bundleId) {
      await ios.launch(udid, bundleId);
    },
    async terminate(bundleId) {
      await ios.terminate(udid, bundleId);
    },
    async tap(selector) {
      if (selector.kind === "coord") {
        await ios.idbTap(udid, selector.x, selector.y);
        return { ok: true };
      }
      const found = await ios.findElement(udid, selector);
      if (!found) return { ok: false, reason: "element not found in a11y tree" };
      const c = found.frame ? centerOfFrame(found.frame) : centerForSelector(selector);
      await ios.idbTap(udid, c.x, c.y);
      return { ok: true };
    },
    async type(selector, text) {
      const found = await ios.findElement(udid, selector);
      if (!found && selector.kind !== "coord") {
        return { ok: false, reason: "input not found in a11y tree" };
      }
      const c = found?.frame ? centerOfFrame(found.frame) : centerForSelector(selector);
      await ios.idbTap(udid, c.x, c.y);
      await ios.idbType(udid, text);
      return { ok: true };
    },
    async swipe(from, to) {
      await ios.idbSwipe(udid, from.x, from.y, to.x, to.y);
    },
    async back() {
      await ios.idbKey(udid, "left"); // iOS: simulate edge-swipe via left arrow on keyboard nav (best-effort)
    },
    async describe() {
      return ios.idbA11yDescribe(udid);
    },
    async find(selector) {
      const r = await ios.findElement(udid, selector);
      return r ? { found: true, element: r } : { found: false };
    },
    async tailLog(lines = 50) {
      return ios.tailLog(udid, lines);
    },
    async openUrl(url) {
      await ios.openUrl(udid, url);
    },
    async disableAnimations() {
      await ios.disableAnimations(udid);
    },
  };
}

export function makeAndroidDriver(target: Target): UiDriver {
  const serial = target.serial!;
  return {
    async launch(bundleId) {
      await android.launch(serial, bundleId);
    },
    async terminate(bundleId) {
      await android.uninstall(serial, bundleId).catch(() => {});
    },
    async tap(selector) {
      if (selector.kind === "coord") {
        await android.tap(serial, selector.x, selector.y);
        return { ok: true };
      }
      const found = await android.findElement(serial, selector);
      if (!found) return { ok: false, reason: "element not found in uiautomator dump" };
      const c = found.frame ? centerOfFrame(found.frame) : centerForSelector(selector);
      await android.tap(serial, c.x, c.y);
      return { ok: true };
    },
    async type(selector, text) {
      const found = await android.findElement(serial, selector);
      if (!found && selector.kind !== "coord") {
        return { ok: false, reason: "input not found in uiautomator dump" };
      }
      const c = found?.frame ? centerOfFrame(found.frame) : centerForSelector(selector);
      await android.tap(serial, c.x, c.y);
      await android.typeText(serial, text);
      return { ok: true };
    },
    async swipe(from, to) {
      await android.swipe(serial, from.x, from.y, to.x, to.y);
    },
    async back() {
      await android.pressKey(serial, "KEYCODE_BACK");
    },
    async describe() {
      return android.dumpA11y(serial);
    },
    async find(selector) {
      const r = await android.findElement(serial, selector);
      return r ? { found: true, element: r } : { found: false };
    },
    async tailLog(lines = 50) {
      return android.logcatTail(serial, lines);
    },
    async openUrl(url) {
      await android.openUrl(serial, url);
    },
    async disableAnimations() {
      await android.disableAnimations(serial);
    },
  };
}

export function driverFor(target: Target): UiDriver {
  return target.platform === "ios" ? makeIosDriver(target) : makeAndroidDriver(target);
}
