// Android emulator driver via adb.

import type { AccessibilityNode, Selector } from "../types.js";
import { run, runOrThrow } from "../utils/spawn.js";
import { log } from "../utils/logger.js";

export async function listDevices(): Promise<{ serial: string; state: string }[]> {
  const r = await run("adb", ["devices"]).catch(() => null);
  if (!r || r.exitCode !== 0) return [];
  const lines = r.stdout.split("\n").slice(1);
  const out: { serial: string; state: string }[] = [];
  for (const l of lines) {
    const parts = l.trim().split(/\s+/);
    if (parts.length >= 2 && parts[0] && parts[1]) {
      out.push({ serial: parts[0], state: parts[1] });
    }
  }
  return out;
}

export async function isEmulatorBooted(serial: string): Promise<boolean> {
  const r = await run("adb", ["-s", serial, "shell", "getprop", "sys.boot_completed"]).catch(
    () => null,
  );
  return r?.exitCode === 0 && r.stdout.trim() === "1";
}

export async function startEmulator(avdName: string): Promise<string> {
  // Best-effort start via emulator binary (not in allowlist); we expect the
  // user to have an emulator already booted in v2 milestone 4. If not, advise.
  // Returns the serial of an emulator after boot.
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const devices = await listDevices();
    const booted = devices.find((d) => d.state === "device" && d.serial.startsWith("emulator-"));
    if (booted) return booted.serial;
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error(
    `No Android emulator booted within 90s. Start one matching '${avdName}' manually (emulator -avd ${avdName}).`,
  );
}

export async function install(serial: string, apkPath: string): Promise<void> {
  await runOrThrow("adb", ["-s", serial, "install", "-r", "-d", apkPath]);
}

export async function uninstall(serial: string, applicationId: string): Promise<void> {
  await run("adb", ["-s", serial, "uninstall", applicationId]);
}

export async function launch(serial: string, applicationId: string): Promise<void> {
  await runOrThrow("adb", [
    "-s",
    serial,
    "shell",
    "monkey",
    "-p",
    applicationId,
    "-c",
    "android.intent.category.LAUNCHER",
    "1",
  ]);
}

export async function reload(serial: string, applicationId: string): Promise<void> {
  await run("adb", [
    "-s",
    serial,
    "shell",
    "am",
    "broadcast",
    "-a",
    "com.facebook.react.devsupport.RELOAD",
    "-p",
    applicationId,
  ]);
}

export async function disableAnimations(serial: string): Promise<void> {
  for (const k of [
    "window_animation_scale",
    "transition_animation_scale",
    "animator_duration_scale",
  ]) {
    await run("adb", ["-s", serial, "shell", "settings", "put", "global", k, "0"]);
  }
}

export async function openUrl(serial: string, url: string): Promise<void> {
  await runOrThrow("adb", [
    "-s",
    serial,
    "shell",
    "am",
    "start",
    "-a",
    "android.intent.action.VIEW",
    "-d",
    url,
  ]);
}

// ─── UI input ──────────────────────────────────────────────────────────────

export async function tap(serial: string, x: number, y: number): Promise<void> {
  await runOrThrow("adb", ["-s", serial, "shell", "input", "tap", String(x), String(y)]);
}

export async function typeText(serial: string, text: string): Promise<void> {
  // adb shell input text doesn't handle spaces; replace with %s.
  const safe = text.replace(/ /g, "%s");
  await runOrThrow("adb", ["-s", serial, "shell", "input", "text", safe]);
}

export async function pressKey(serial: string, keycode: string): Promise<void> {
  await runOrThrow("adb", ["-s", serial, "shell", "input", "keyevent", keycode]);
}

export async function swipe(
  serial: string,
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
  durationMs = 200,
): Promise<void> {
  await runOrThrow("adb", [
    "-s",
    serial,
    "shell",
    "input",
    "swipe",
    String(fromX),
    String(fromY),
    String(toX),
    String(toY),
    String(durationMs),
  ]);
}

// ─── A11y tree via uiautomator ──────────────────────────────────────────────

export async function dumpA11y(serial: string): Promise<AccessibilityNode> {
  // uiautomator dump writes XML to /sdcard/window_dump.xml then we cat it.
  const dump = await run("adb", [
    "-s",
    serial,
    "shell",
    "uiautomator",
    "dump",
    "/sdcard/window_dump.xml",
  ]).catch(() => null);
  if (!dump || dump.exitCode !== 0) return { children: [] };

  const cat = await run("adb", ["-s", serial, "shell", "cat", "/sdcard/window_dump.xml"]).catch(
    () => null,
  );
  if (!cat || cat.exitCode !== 0) return { children: [] };

  return parseUiautomatorXml(cat.stdout);
}

// Lightweight XML walker — uiautomator output is regular and shallow enough
// that a string-based extraction is reliable without a full parser dep.
function parseUiautomatorXml(xml: string): AccessibilityNode {
  const root: AccessibilityNode = { children: [] };
  const stack: AccessibilityNode[] = [root];
  const tagRegex = /<node\s+([^>]*?)(\/?)>|<\/node>/g;
  let m: RegExpExecArray | null;
  while ((m = tagRegex.exec(xml)) !== null) {
    if (m[0] === "</node>") {
      stack.pop();
      continue;
    }
    const attrs = m[1] ?? "";
    const selfClosing = m[2] === "/";
    const node: AccessibilityNode = {};
    const get = (name: string): string | undefined => {
      const r = new RegExp(`${name}="([^"]*)"`).exec(attrs);
      return r?.[1];
    };
    const text = get("text");
    const cls = get("class");
    const desc = get("content-desc");
    const resourceId = get("resource-id");
    if (text) node.text = text;
    if (desc) node.label = desc;
    if (resourceId) {
      const last = resourceId.split("/").pop();
      if (last) node.testID = last;
    }
    if (cls) node.role = cls;
    node.children = [];
    const parent = stack[stack.length - 1];
    parent?.children?.push(node);
    if (!selfClosing) stack.push(node);
  }
  return root;
}

export interface FoundElement {
  testID?: string;
  label?: string;
  text?: string;
}

export async function findElement(
  serial: string,
  selector: Selector,
): Promise<FoundElement | null> {
  const tree = await dumpA11y(serial);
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
  if (match(node) && (node.text || node.label || node.testID)) {
    return { testID: node.testID, label: node.label, text: node.text };
  }
  for (const c of node.children ?? []) {
    const r = findInTree(c, selector);
    if (r) return r;
  }
  return null;
}

export async function logcatTail(serial: string, lines = 50): Promise<string> {
  const r = await run("adb", ["-s", serial, "logcat", "-d", "-t", String(lines)]).catch(() => null);
  if (!r || r.exitCode !== 0) return "";
  return r.stdout;
}
