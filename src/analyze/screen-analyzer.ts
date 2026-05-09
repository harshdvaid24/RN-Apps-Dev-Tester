// Screen analyzer (§9.4).
// Extracts inputs, actions, navigations, validations, and testIDs from a single
// screen component file.

import type {
  ActionDescriptor,
  InputDescriptor,
  NavigationCall,
  ScreenInfo,
  ValidationDescriptor,
} from "../types.js";
import { walk, lineOf, getStringLiteral, type ParsedFile, type NodePath } from "./babel-utils.js";
import type { Node, JSXOpeningElement, CallExpression } from "@babel/types";

const TEXT_INPUT_NAMES = new Set(["TextInput", "Input", "RNTextInput"]);
const PRESSABLE_NAMES = new Set([
  "Pressable",
  "TouchableOpacity",
  "TouchableHighlight",
  "TouchableWithoutFeedback",
  "Button",
  "RectButton",
  "BorderlessButton",
]);
const SWITCH_NAMES = new Set(["Switch"]);
const PICKER_NAMES = new Set(["Picker"]);

function getJsxAttr(
  opening: import("@babel/types").JSXOpeningElement,
  name: string,
): import("@babel/types").JSXAttribute | undefined {
  for (const a of opening.attributes) {
    if (a.type === "JSXAttribute" && a.name.type === "JSXIdentifier" && a.name.name === name) {
      return a;
    }
  }
  return undefined;
}

function attrStringValue(
  opening: import("@babel/types").JSXOpeningElement,
  name: string,
): string | undefined {
  const a = getJsxAttr(opening, name);
  if (!a?.value) return undefined;
  if (a.value.type === "StringLiteral") return a.value.value;
  if (
    a.value.type === "JSXExpressionContainer" &&
    a.value.expression.type === "StringLiteral"
  ) {
    return a.value.expression.value;
  }
  if (
    a.value.type === "JSXExpressionContainer" &&
    a.value.expression.type === "TemplateLiteral" &&
    a.value.expression.expressions.length === 0
  ) {
    return a.value.expression.quasis.map((q) => q.value.cooked ?? "").join("");
  }
  return undefined;
}

function attrBooleanValue(
  opening: import("@babel/types").JSXOpeningElement,
  name: string,
): boolean | undefined {
  const a = getJsxAttr(opening, name);
  if (!a) return undefined;
  if (!a.value) return true; // bare prop
  if (a.value.type === "JSXExpressionContainer") {
    if (a.value.expression.type === "BooleanLiteral") return a.value.expression.value;
  }
  return undefined;
}

function attrNumberValue(
  opening: import("@babel/types").JSXOpeningElement,
  name: string,
): number | undefined {
  const a = getJsxAttr(opening, name);
  if (!a?.value) return undefined;
  if (
    a.value.type === "JSXExpressionContainer" &&
    a.value.expression.type === "NumericLiteral"
  ) {
    return a.value.expression.value;
  }
  return undefined;
}

function classifyHandler(
  attrNode: Node | null | undefined,
): { kind: ActionDescriptor["handlerKind"]; target?: string } {
  if (!attrNode) return { kind: "unknown" };
  // onPress={() => navigation.navigate('X')}
  // onPress={() => dispatch(action())}
  // onPress={handleSubmit}
  // onPress={async () => { ... }}
  const fn = attrNode.type === "ArrowFunctionExpression" || attrNode.type === "FunctionExpression"
    ? attrNode
    : null;

  const stringify = (n: Node | null | undefined): string | undefined => {
    if (!n) return undefined;
    if (n.type === "Identifier") return n.name;
    if (n.type === "MemberExpression") {
      const obj = stringify(n.object);
      const prop = n.property.type === "Identifier" ? n.property.name : "?";
      return obj ? `${obj}.${prop}` : prop;
    }
    return undefined;
  };

  if (fn) {
    let kind: ActionDescriptor["handlerKind"] = fn.async ? "async" : "unknown";
    let target: string | undefined;

    const body = fn.body;
    const inspect = (n: Node | null | undefined) => {
      if (!n) return;
      if (n.type === "CallExpression") {
        const callee = n.callee;
        const calleeStr = stringify(callee);
        // Navigation: navigate / push / replace / goBack / popToTop.
        if (calleeStr?.endsWith("navigation.navigate") || calleeStr === "navigate" ||
            calleeStr?.endsWith("navigation.push") || calleeStr === "push") {
          kind = "navigate";
          const arg = n.arguments[0];
          if (arg?.type === "StringLiteral") target = arg.value;
        } else if (calleeStr?.endsWith("navigation.replace") || calleeStr === "replace") {
          kind = "replace";
          const arg = n.arguments[0];
          if (arg?.type === "StringLiteral") target = arg.value;
        } else if (calleeStr?.endsWith("navigation.goBack") || calleeStr === "goBack" ||
                   calleeStr?.endsWith("navigation.popToTop") || calleeStr === "popToTop") {
          kind = "goBack";
        } else if (calleeStr === "dispatch") {
          kind = "dispatch";
        } else if (calleeStr?.endsWith(".mutate") || calleeStr?.endsWith(".mutateAsync")) {
          kind = "mutation";
        }
      }
    };

    if (body.type === "BlockStatement") {
      for (const stmt of body.body) {
        if (stmt.type === "ExpressionStatement") inspect(stmt.expression);
      }
    } else {
      inspect(body);
    }

    return { kind, target };
  }

  // onPress={handlerIdent} → unknown without resolving the binding.
  if (attrNode.type === "Identifier") return { kind: "unknown", target: attrNode.name };
  return { kind: "unknown" };
}

function getJsxName(opening: import("@babel/types").JSXOpeningElement): string | null {
  if (opening.name.type === "JSXIdentifier") return opening.name.name;
  if (opening.name.type === "JSXMemberExpression") {
    const o = opening.name.object;
    const p = opening.name.property;
    if (o.type === "JSXIdentifier" && p.type === "JSXIdentifier") {
      return `${o.name}.${p.name}`;
    }
  }
  return null;
}

function getOnPressNode(
  opening: import("@babel/types").JSXOpeningElement,
): Node | null | undefined {
  const a = getJsxAttr(opening, "onPress");
  if (!a?.value) return undefined;
  if (a.value.type === "JSXExpressionContainer") return a.value.expression as Node;
  return undefined;
}

function extractTextChild(elem: import("@babel/types").JSXElement): string | undefined {
  for (const child of elem.children) {
    if (child.type === "JSXText") {
      const t = child.value.trim();
      if (t.length > 0) return t;
    }
    if (child.type === "JSXElement") {
      const inner = extractTextChild(child);
      if (inner) return inner;
    }
  }
  return undefined;
}

export function analyzeScreen(
  file: ParsedFile,
  componentName: string,
  relPath: string,
): ScreenInfo {
  const inputs: InputDescriptor[] = [];
  const actions: ActionDescriptor[] = [];
  const navigations: NavigationCall[] = [];
  const validations: ValidationDescriptor[] = [];
  const testIds = new Set<string>();

  walk(file, {
    JSXOpeningElement(path: NodePath<JSXOpeningElement>) {
      const node = path.node;
      const name = getJsxName(node);
      if (!name) return;

      const testID = attrStringValue(node, "testID");
      const accessibilityLabel = attrStringValue(node, "accessibilityLabel");
      if (testID) testIds.add(testID);

      if (TEXT_INPUT_NAMES.has(name)) {
        const placeholder = attrStringValue(node, "placeholder");
        const keyboardType = attrStringValue(node, "keyboardType");
        const secureTextEntry = attrBooleanValue(node, "secureTextEntry");
        const maxLength = attrNumberValue(node, "maxLength");
        const inputDesc: InputDescriptor = {
          kind: "TextInput",
          loc: { file: relPath, line: lineOf(node) },
        };
        if (testID) inputDesc.testID = testID;
        if (accessibilityLabel) inputDesc.accessibilityLabel = accessibilityLabel;
        if (placeholder) inputDesc.placeholder = placeholder;
        if (keyboardType) inputDesc.keyboardType = keyboardType;
        if (secureTextEntry !== undefined) inputDesc.secureTextEntry = secureTextEntry;
        if (maxLength !== undefined) inputDesc.maxLength = maxLength;
        inputs.push(inputDesc);
      } else if (SWITCH_NAMES.has(name)) {
        inputs.push({
          kind: "Switch",
          ...(testID ? { testID } : {}),
          ...(accessibilityLabel ? { accessibilityLabel } : {}),
          loc: { file: relPath, line: lineOf(node) },
        });
      } else if (PICKER_NAMES.has(name)) {
        inputs.push({
          kind: "Picker",
          ...(testID ? { testID } : {}),
          ...(accessibilityLabel ? { accessibilityLabel } : {}),
          loc: { file: relPath, line: lineOf(node) },
        });
      } else if (PRESSABLE_NAMES.has(name)) {
        const onPressNode = getOnPressNode(node);
        const handler = classifyHandler(onPressNode);
        const text = (() => {
          const parent = path.parentPath?.node;
          if (parent?.type === "JSXElement") return extractTextChild(parent);
          return undefined;
        })();
        const buttonTitle = name === "Button" ? attrStringValue(node, "title") : undefined;
        const aDesc: ActionDescriptor = {
          kind: name === "Button" ? "Button" : name === "Pressable" ? "Pressable" : "TouchableOpacity",
          handlerKind: handler.kind,
          loc: { file: relPath, line: lineOf(node) },
        };
        if (testID) aDesc.testID = testID;
        if (accessibilityLabel) aDesc.accessibilityLabel = accessibilityLabel;
        if (text ?? buttonTitle) aDesc.text = text ?? buttonTitle;
        // handler.target is a string literal IFF the handler is navigate/replace
        // — store it in navigationTarget so the trigger picker can match exactly.
        if (handler.target && (handler.kind === "navigate" || handler.kind === "replace")) {
          aDesc.navigationTarget = handler.target;
        } else if (handler.target) {
          aDesc.handlerTarget = handler.target;
        }
        actions.push(aDesc);
      }
    },

    CallExpression(path: NodePath<CallExpression>) {
      // navigation.navigate('Profile') / push / replace / goBack / popToTop
      const callee = path.node.callee;
      if (callee.type !== "MemberExpression") return;
      const obj = callee.object;
      const prop = callee.property;
      if (prop.type !== "Identifier") return;
      const objIdent =
        obj.type === "Identifier"
          ? obj.name
          : obj.type === "MemberExpression" && obj.property.type === "Identifier"
            ? obj.property.name
            : "";
      if (!/(^|\.)navigation$/i.test(objIdent) && objIdent !== "nav") return;
      if (!["navigate", "push", "replace", "goBack", "popToTop"].includes(prop.name)) return;
      const target = getStringLiteral(path.node.arguments[0]);
      const navCall: NavigationCall = {
        method: prop.name as NavigationCall["method"],
        loc: { file: relPath, line: lineOf(path.node) },
      };
      if (target) navCall.target = target;
      navigations.push(navCall);
    },
  });

  // Validation extraction: top-level zod/yup schemas.
  walk(file, {
    CallExpression(path: NodePath<CallExpression>) {
      const callee = path.node.callee;
      // z.object({...}) / yup.object({...})
      if (callee.type !== "MemberExpression") return;
      if (callee.property.type !== "Identifier") return;
      if (callee.property.name !== "object") return;
      const obj = callee.object;
      const objName =
        obj.type === "Identifier"
          ? obj.name
          : obj.type === "MemberExpression" && obj.property.type === "Identifier"
            ? obj.property.name
            : "";
      if (objName !== "z" && objName !== "yup") return;
      const arg = path.node.arguments[0];
      if (arg?.type !== "ObjectExpression") return;
      for (const p of arg.properties) {
        if (p.type !== "ObjectProperty") continue;
        const key = p.key.type === "Identifier" ? p.key.name : getStringLiteral(p.key);
        if (!key) continue;
        // Stringify the rule chain shallowly.
        let rule = "schema";
        if (p.value.type === "CallExpression") {
          const c = p.value.callee;
          if (c.type === "MemberExpression" && c.property.type === "Identifier") {
            rule = c.property.name;
          }
        }
        validations.push({
          source: objName === "z" ? "zod" : "yup",
          fieldName: key,
          rule,
          loc: { file: relPath, line: lineOf(p) },
        });
      }
    },
  });

  return {
    path: relPath,
    componentName,
    inputs,
    actions,
    navigations,
    validations,
    testIds: [...testIds],
  };
}
