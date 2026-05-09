// Fixture generation (§10.4). Deterministic per fixturesSeed.

import { createHash } from "node:crypto";
import type { InputDescriptor } from "../types.js";

function seedRng(seed: string): () => number {
  let state = parseInt(createHash("sha256").update(seed).digest("hex").slice(0, 8), 16);
  if (state === 0) state = 1;
  return () => {
    // xorshift32
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return ((state >>> 0) % 1_000_000) / 1_000_000;
  };
}

function uniqSuffix(rng: () => number, len = 4): string {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  let s = "";
  for (let i = 0; i < len; i++) s += chars[Math.floor(rng() * chars.length)];
  return s;
}

function generateString(rng: () => number, length: number): string {
  const chars = "abcdefghijklmnopqrstuvwxyz";
  let s = "";
  for (let i = 0; i < length; i++) s += chars[Math.floor(rng() * chars.length)];
  return s;
}

function looksLikeEmail(input: InputDescriptor): boolean {
  if (input.keyboardType?.toLowerCase().includes("email")) return true;
  const hints = `${input.testID ?? ""} ${input.accessibilityLabel ?? ""} ${input.placeholder ?? ""} ${input.fieldName ?? ""}`.toLowerCase();
  return /email|e-mail/.test(hints);
}

function looksLikePhone(input: InputDescriptor): boolean {
  if (input.keyboardType?.toLowerCase().includes("phone")) return true;
  const hints = `${input.testID ?? ""} ${input.accessibilityLabel ?? ""} ${input.placeholder ?? ""} ${input.fieldName ?? ""}`.toLowerCase();
  return /phone|tel|mobile/.test(hints);
}

function looksLikePassword(input: InputDescriptor): boolean {
  if (input.secureTextEntry) return true;
  const hints = `${input.testID ?? ""} ${input.accessibilityLabel ?? ""} ${input.placeholder ?? ""} ${input.fieldName ?? ""}`.toLowerCase();
  return /pass|pwd/.test(hints);
}

function looksLikeNumeric(input: InputDescriptor): boolean {
  return /numeric|number-pad|decimal-pad/.test(input.keyboardType?.toLowerCase() ?? "");
}

function looksLikeName(input: InputDescriptor): boolean {
  const hints = `${input.testID ?? ""} ${input.accessibilityLabel ?? ""} ${input.placeholder ?? ""} ${input.fieldName ?? ""}`.toLowerCase();
  return /\bname\b|first|last|full/.test(hints);
}

export interface FixtureRule {
  field: string;
  value: string;
  source: "schema" | "type" | "placeholder" | "name" | "fallback";
}

export interface FixtureBundle {
  byInput: Map<InputDescriptor, FixtureRule>;
  byField: Record<string, string>;
}

export function generateFixtures(
  inputs: InputDescriptor[],
  seed = "rn-mcp-default",
): FixtureBundle {
  const rng = seedRng(seed);
  const byInput = new Map<InputDescriptor, FixtureRule>();
  const byField: Record<string, string> = {};

  for (const input of inputs) {
    const fieldKey =
      input.testID ??
      input.accessibilityLabel ??
      input.fieldName ??
      input.placeholder ??
      `input_${byInput.size}`;

    let value = "";
    let source: FixtureRule["source"] = "fallback";

    if (looksLikeEmail(input)) {
      value = `test.user+${uniqSuffix(rng)}@example.com`;
      source = "type";
    } else if (looksLikePassword(input)) {
      value = `Pw_${uniqSuffix(rng, 6)}!9aZ`;
      source = "type";
    } else if (looksLikePhone(input)) {
      const digits = Array.from({ length: 10 }, () => Math.floor(rng() * 10)).join("");
      value = `555${digits.slice(0, 7)}`;
      source = "type";
    } else if (looksLikeNumeric(input)) {
      const max = input.maxLength && input.maxLength > 0 ? input.maxLength : 4;
      const limit = Math.min(max, 6);
      value = String(Math.floor(rng() * Math.pow(10, limit)));
      source = "type";
    } else if (looksLikeName(input)) {
      const first = generateString(rng, 5);
      value = first[0]?.toUpperCase() + first.slice(1);
      source = "name";
    } else if (input.placeholder) {
      // Echo a value loosely matching the placeholder.
      value = `${input.placeholder.slice(0, 12)} ${uniqSuffix(rng)}`.trim();
      source = "placeholder";
    } else {
      value = `t_${uniqSuffix(rng, 6)}`;
      source = "fallback";
    }

    if (input.maxLength && input.maxLength > 0 && value.length > input.maxLength) {
      value = value.slice(0, input.maxLength);
    }

    const rule: FixtureRule = { field: fieldKey, value, source };
    byInput.set(input, rule);
    byField[fieldKey] = value;
  }
  return { byInput, byField };
}
