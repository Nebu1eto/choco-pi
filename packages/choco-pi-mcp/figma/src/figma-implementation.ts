import type { FigmaNodeSummary } from "./figma-summarizer.ts";
import type { FigmaTokenMap } from "./figma-tokens.ts";
import {
  asFigmaRecord,
  figmaString,
  isFigmaRecord,
  isFiniteNumberValue,
  isStringValue,
  type FigmaRecord,
  type FigmaValue,
} from "./figma-values.ts";

export type FigmaFramework = "react" | "html" | "vue" | "angular" | "react-native";
export type FigmaStyling = "css" | "css-modules" | "styled-components" | "tailwind" | "inline";

export interface FigmaImplementationOptions {
  framework?: FigmaFramework;
  styling?: FigmaStyling;
  resolveTokens?: boolean;
  includeCodeSnippets?: boolean;
  tokenMap?: FigmaTokenMap;
}

export function buildCssLayoutHints(node: FigmaValue): FigmaRecord {
  const record = asRecord(node);
  const mode = stringValue(record.layoutMode);
  const css: FigmaRecord = {};
  const notes: string[] = [];
  if (mode === "HORIZONTAL" || mode === "VERTICAL") {
    css.display = "flex";
    css.flexDirection = mode === "HORIZONTAL" ? "row" : "column";
    if (numberValue(record.itemSpacing) !== undefined)
      css.gap = px(numberValue(record.itemSpacing));
    const padding = paddingValue(record);
    if (padding) css.padding = padding;
    const justify = mapPrimary(record.primaryAxisAlignItems);
    const align = mapCounter(record.counterAxisAlignItems);
    if (justify) css.justifyContent = justify;
    if (align) css.alignItems = align;
    if (record.layoutWrap === "WRAP") css.flexWrap = "wrap";
  } else {
    css.position = "relative";
    notes.push(
      "No auto-layout mode detected; absolute positioning may be needed for overlapping/freeform children.",
    );
  }
  const grids = compactLayoutGrids(record.layoutGrids);
  if (grids.length) {
    css.layoutGrids = grids;
    notes.push("Figma layout grids can map to CSS grid columns or container guides.");
  }
  const sizing = compactObject({
    horizontal: record.layoutSizingHorizontal,
    vertical: record.layoutSizingVertical,
    width: numberValue(asRecord(record.absoluteBoundingBox).width),
    height: numberValue(asRecord(record.absoluteBoundingBox).height),
  });
  return (
    compactObject({
      nodeId: record.id,
      nodeName: record.name,
      figma: compactObject({ layoutMode: mode, layoutWrap: record.layoutWrap }),
      css,
      sizing,
      notes,
    }) ?? {}
  );
}

export function buildResponsiveHints(node: FigmaValue): FigmaRecord[] {
  const hints: FigmaRecord[] = [];
  walk(node, (record, path) => {
    const recommendations: string[] = [];
    const constraints = asRecord(record.constraints);
    if (constraints.horizontal === "SCALE" || constraints.horizontal === "LEFT_RIGHT")
      recommendations.push("Use width: 100% or stretch within the parent container.");
    if (constraints.vertical === "SCALE" || constraints.vertical === "TOP_BOTTOM")
      recommendations.push("Let height stretch or derive it from content plus min-height.");
    if (record.layoutGrow === 1) recommendations.push("Use flex: 1 for fill-container sizing.");
    if (record.layoutAlign === "STRETCH" || record.layoutSizingHorizontal === "FILL")
      recommendations.push("Use align-self: stretch or width: 100%.");
    if (record.layoutSizingHorizontal === "HUG" || record.layoutSizingVertical === "HUG")
      recommendations.push(
        "Prefer intrinsic/content sizing; avoid hard-coded dimensions unless necessary.",
      );
    if (record.layoutSizingHorizontal === "FIXED")
      recommendations.push("Fixed width from Figma may need max-width or responsive breakpoints.");
    if (record.layoutWrap === "WRAP")
      recommendations.push("Enable flex-wrap and test narrow container widths.");
    if (numberValue(record.minWidth) !== undefined)
      recommendations.push(`Respect min-width: ${px(numberValue(record.minWidth))}.`);
    if (numberValue(record.maxWidth) !== undefined)
      recommendations.push(`Respect max-width: ${px(numberValue(record.maxWidth))}.`);
    if (recommendations.length) {
      hints.push({
        id: record.id,
        name: record.name,
        type: record.type,
        path,
        constraints: compactObject(constraints),
        recommendations: uniqueStrings(recommendations),
      });
    }
  });
  return hints.slice(0, 60);
}

interface AccessibilityRule {
  matches(haystack: string): boolean;
  role(haystack: string): string;
  tag(haystack: string): string;
  notes(haystack: string): string[];
}

function fixed<T>(value: T): () => T {
  return () => value;
}

function patternRule(
  pattern: RegExp,
  role: string,
  tag: string,
  notes: string[],
): AccessibilityRule {
  return {
    matches: (haystack) => pattern.test(haystack),
    role: fixed(role),
    tag: fixed(tag),
    notes: () => [...notes],
  };
}

function isSelectControl(haystack: string): boolean {
  return /select|dropdown/.test(haystack);
}

const ACCESSIBILITY_RULES: readonly AccessibilityRule[] = [
  patternRule(/button|submit|save|continue|cancel|next|back/, "button", "button", [
    "Ensure it is keyboard-focusable and supports Enter/Space activation.",
  ]),
  patternRule(/link|learn more|view details/, "link", "a", [
    "Use an href when navigation is intended.",
  ]),
  {
    matches: (haystack) => /input|field|placeholder|select|dropdown/.test(haystack),
    role: (haystack) => (isSelectControl(haystack) ? "combobox" : "textbox"),
    tag: (haystack) => (isSelectControl(haystack) ? "select" : "input"),
    notes: () => ["Associate a visible label or aria-label with the control."],
  },
  patternRule(/checkbox|toggle/, "checkbox", "input", [
    "Expose checked state and keyboard toggling.",
  ]),
  patternRule(/radio/, "radio", "input", [
    "Group radios with fieldset/legend or radiogroup labeling.",
  ]),
  patternRule(/modal|dialog/, "dialog", "dialog", [
    "Trap focus, restore focus on close, and label with aria-labelledby.",
  ]),
  patternRule(/tab/, "tab", "button", ["Implement roving tabindex and aria-selected."]),
  {
    matches: (haystack) => /icon|image|avatar|photo/.test(haystack),
    role: fixed("img"),
    tag: fixed("img"),
    notes: (haystack) => [
      haystack.includes("icon")
        ? "Use aria-hidden for decorative icons or provide accessible name when meaningful."
        : "Provide descriptive alt text.",
    ],
  },
  patternRule(/title|heading|header/, "heading", "h2", []),
];

export function buildAccessibilityHints(summary: FigmaNodeSummary): FigmaRecord[] {
  const hints: FigmaRecord[] = [];
  for (const node of flatten(summary)) {
    const text = (node.text ?? []).join(" ");
    const haystack = `${node.name} ${text} ${node.roleGuess ?? ""}`.toLowerCase();
    const rule = ACCESSIBILITY_RULES.find((candidate) => candidate.matches(haystack));
    const role = rule?.role(haystack);
    if (role || node.roleGuess)
      hints.push({
        id: node.id,
        name: node.name,
        role: role ?? node.roleGuess,
        suggestedTag: rule?.tag(haystack),
        labelSource: text ? "visible text" : "node name",
        accessibleName: text || node.name,
        notes: rule?.notes(haystack) ?? [],
      });
  }
  return hints.slice(0, 60);
}

export function buildDesignTokenHints(node: FigmaValue, tokenMap?: FigmaTokenMap): FigmaRecord {
  const resolved: FigmaRecord[] = [];
  const unresolved: string[] = [];
  walk(node, (record, path) => {
    const styles = asRecord(record.styles);
    for (const [property, id] of Object.entries(styles)) {
      const styleId = figmaString(id);
      const name = tokenMap?.styles[styleId]?.name;
      if (name)
        resolved.push({
          path,
          property,
          id: styleId,
          kind: "style",
          name,
          type: tokenMap?.styles[styleId]?.type,
        });
      else unresolved.push(styleId);
    }
    for (const binding of collectVariableBindings(record.boundVariables)) {
      const variable = tokenMap?.variables[binding.id];
      if (variable)
        resolved.push({
          path,
          property: binding.property,
          id: binding.id,
          kind: "variable",
          name: variable.name,
          collection: variable.collectionName,
        });
      else unresolved.push(binding.id);
    }
  });
  return {
    resolved: resolved.slice(0, 80),
    unresolved: uniqueStrings(unresolved).slice(0, 80),
    warnings: tokenMap
      ? []
      : [
          "Token resolution requires Figma styles/variables metadata; unresolved IDs are still reported when present.",
        ],
  };
}

export function buildFrameworkHints(
  summary: FigmaNodeSummary,
  options: FigmaImplementationOptions,
): FigmaRecord | undefined {
  if (!options.framework && !options.styling && !options.includeCodeSnippets) return undefined;
  const framework = options.framework ?? "react";
  const styling = options.styling ?? "css";
  const componentName = toPascalCase(summary.name || "FigmaComponent");
  const className = toKebabCase(summary.name || "figma-component");
  return compactObject({
    framework,
    styling,
    componentName,
    fileHints:
      framework === "react"
        ? [`${componentName}.tsx`, `${componentName}.styles.ts`]
        : [`${className}.html`, `${className}.css`],
    notes: [
      "Starter snippets are heuristic scaffolds, not production-ready generated code.",
      "Map Figma text/layers to semantic elements before final implementation.",
    ],
    snippet: options.includeCodeSnippets
      ? snippetFor(summary, framework, styling, componentName, className)
      : undefined,
  });
}

function snippetFor(
  summary: FigmaNodeSummary,
  framework: FigmaFramework,
  styling: FigmaStyling,
  componentName: string,
  className: string,
): string {
  const visibleText = summary.visibleText?.slice(0, 3).join(" / ");
  const text = visibleText === undefined || visibleText === "" ? summary.name : visibleText;
  if (framework === "react-native")
    return `export function ${componentName}() {\n  return <View><Text>${escapeSnippet(text)}</Text></View>;\n}`;
  if (framework === "vue")
    return `<template>\n  <section class="${className}">${escapeSnippet(text)}</section>\n</template>`;
  if (framework === "angular")
    return `<section class="${className}">${escapeSnippet(text)}</section>`;
  if (framework === "html") return `<section class="${className}">${escapeSnippet(text)}</section>`;
  if (styling === "styled-components")
    return `const ${componentName}Root = styled.section\`\n  display: flex;\n\`;\n\nexport function ${componentName}() {\n  return <${componentName}Root>${escapeSnippet(text)}</${componentName}Root>;\n}`;
  return `export function ${componentName}() {\n  return <section className="${className}">${escapeSnippet(text)}</section>;\n}`;
}

export function flatten(summary: FigmaNodeSummary): FigmaNodeSummary[] {
  const out: FigmaNodeSummary[] = [];
  function visit(node: FigmaNodeSummary): void {
    out.push(node);
    for (const child of node.children ?? []) visit(child);
  }
  visit(summary);
  return out;
}

function walk(
  node: FigmaValue,
  visit: (record: FigmaRecord, path: string) => void,
  path = "",
): void {
  const record = asRecord(node);
  const name = figmaString(record.name ?? "Unnamed node");
  const nextPath = path ? `${path} > ${name}` : name;
  visit(record, nextPath);
  for (const child of Array.isArray(record.children) ? record.children : [])
    walk(child, visit, nextPath);
}

function collectVariableBindings(value: FigmaValue): Array<{ property: string; id: string }> {
  const out: Array<{ property: string; id: string }> = [];
  function visit(raw: FigmaValue, property: string): void {
    if (Array.isArray(raw))
      raw.forEach((item, index) => {
        visit(item, `${property}[${index}]`);
      });
    else {
      const record = asRecord(raw);
      if (isStringValue(record.id)) out.push({ property, id: record.id });
      for (const [key, child] of Object.entries(record))
        if (key !== "id" && key !== "type") visit(child, property ? `${property}.${key}` : key);
    }
  }
  visit(value, "");
  return out;
}

function compactLayoutGrids(value: FigmaValue): FigmaRecord[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 4).map((grid) => {
    const record = asRecord(grid);
    return (
      compactObject({
        pattern: record.pattern,
        count: record.count,
        gutterSize: record.gutterSize,
        sectionSize: record.sectionSize,
        alignment: record.alignment,
      }) ?? {}
    );
  });
}

function paddingValue(record: FigmaRecord): string | undefined {
  const top = numberValue(record.paddingTop);
  const right = numberValue(record.paddingRight);
  const bottom = numberValue(record.paddingBottom);
  const left = numberValue(record.paddingLeft);
  if ([top, right, bottom, left].every((value) => value === undefined)) return undefined;
  return [top ?? 0, right ?? 0, bottom ?? 0, left ?? 0].map(px).join(" ");
}

function mapPrimary(value: FigmaValue): string | undefined {
  return alignmentValue(
    { MIN: "flex-start", CENTER: "center", MAX: "flex-end", SPACE_BETWEEN: "space-between" },
    figmaString(value),
  );
}

function mapCounter(value: FigmaValue): string | undefined {
  return alignmentValue(
    {
      MIN: "flex-start",
      CENTER: "center",
      MAX: "flex-end",
      BASELINE: "baseline",
      STRETCH: "stretch",
    },
    figmaString(value),
  );
}

function alignmentValue(mappings: Record<string, string>, key: string): string | undefined {
  return mappings[key];
}

function asRecord(value: FigmaValue): FigmaRecord {
  return asFigmaRecord(value);
}

function numberValue(value: FigmaValue): number | undefined {
  return isFiniteNumberValue(value) ? value : undefined;
}

function stringValue(value: FigmaValue): string | undefined {
  return isStringValue(value) ? value : undefined;
}

function compactObject(value: FigmaRecord): FigmaRecord | undefined {
  const out: FigmaRecord = {};
  for (const [key, raw] of Object.entries(value)) {
    if (raw === undefined || raw === null) continue;
    if (Array.isArray(raw) && raw.length === 0) continue;
    if (isFigmaRecord(raw) && Object.keys(raw).length === 0) continue;
    out[key] = raw;
  }
  return Object.keys(out).length ? out : undefined;
}

function px(value: number | undefined): string {
  return `${value ?? 0}px`;
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values)];
}

export function toPascalCase(value: string): string {
  const result = value
    .replace(/[^a-z0-9]+/gi, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((part) => part[0]?.toUpperCase() + part.slice(1))
    .join("");
  return /^[A-Z]/.test(result) ? result : `Figma${result || "Component"}`;
}

function toKebabCase(value: string): string {
  return (
    value
      .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
      .replace(/[^a-z0-9]+/gi, "-")
      .replace(/^-|-$/g, "")
      .toLowerCase() || "figma-component"
  );
}

function escapeSnippet(value: string): string {
  return value.replace(/[<>]/g, "");
}
