import type { Component, StackEntry, StackEntryOptions } from "@earendil-works/pi-tui";
import { ScrollView, VStack } from "@earendil-works/pi-tui";
import { isNumber, isObject, isRuntimeArray, type RuntimeValue } from "../../lib/runtime-values.ts";

export type DockableLayout = {
  root: VStack;
  transcript: ScrollView;
  entries: readonly [StackEntry, StackEntry];
};

export function readLayoutRoot(tui: RuntimeValue): RuntimeValue {
  if (!isObject(tui) || tui === null) return undefined;
  return "layoutRoot" in tui ? tui.layoutRoot : undefined;
}

function optionalNumber(value: RuntimeValue): number | undefined | false {
  if (value === undefined) return undefined;
  return isNumber(value) ? value : false;
}

type StackSizes = Pick<StackEntryOptions, "grow" | "shrink" | "minSize" | "maxSize">;

type RawStackSizes = Record<keyof StackSizes, RuntimeValue>;

function stackBasis(basis: RuntimeValue): StackEntryOptions["basis"] | null {
  if (basis === undefined) return undefined;
  if (basis === "auto") return "auto";
  return isNumber(basis) ? basis : null;
}

function stackSizes(raw: RawStackSizes): StackSizes | undefined {
  const grow = optionalNumber(raw.grow);
  const shrink = optionalNumber(raw.shrink);
  const minSize = optionalNumber(raw.minSize);
  const maxSize = optionalNumber(raw.maxSize);
  if (grow === false || shrink === false || minSize === false || maxSize === false) {
    return undefined;
  }
  const sizes: StackSizes = {};
  if (grow !== undefined) sizes.grow = grow;
  if (shrink !== undefined) sizes.shrink = shrink;
  if (minSize !== undefined) sizes.minSize = minSize;
  if (maxSize !== undefined) sizes.maxSize = maxSize;
  return sizes;
}

function stackEntryOf(value: RuntimeValue, component: Component): StackEntry | undefined {
  if (!isObject(value) || value === null) return undefined;
  if (!("component" in value) || value.component !== component) return undefined;
  const basis = stackBasis("basis" in value ? value.basis : undefined);
  if (basis === null) return undefined;
  const sizes = stackSizes({
    grow: "grow" in value ? value.grow : undefined,
    shrink: "shrink" in value ? value.shrink : undefined,
    minSize: "minSize" in value ? value.minSize : undefined,
    maxSize: "maxSize" in value ? value.maxSize : undefined,
  });
  if (!sizes) return undefined;
  if ("visible" in value && value.visible !== undefined) return undefined;
  const options: StackEntryOptions = basis === undefined ? sizes : { basis, ...sizes };
  return { component, ...options };
}

function readStackEntries(stack: Component): RuntimeValue {
  return "entries" in stack ? stack.entries : undefined;
}

export function inspectHostRoot(root: RuntimeValue): DockableLayout | undefined {
  if (!(root instanceof VStack)) return undefined;
  if (root.children.length !== 2) return undefined;
  const [first, second] = root.children;
  if (!(first instanceof ScrollView) || second === undefined) return undefined;
  const rawEntries = readStackEntries(root);
  if (!isRuntimeArray(rawEntries) || rawEntries.length !== 2) return undefined;
  const transcriptEntry = stackEntryOf(rawEntries[0], first);
  const dockEntry = stackEntryOf(rawEntries[1], second);
  if (!transcriptEntry || !dockEntry) return undefined;
  return { root, transcript: first, entries: [transcriptEntry, dockEntry] };
}
