import {
  asFigmaRecord,
  figmaString,
  isStringValue,
  type FigmaRecord,
  type FigmaValue,
} from "./figma-values.ts";

export interface FigmaFindNodesOptions {
  query: string;
  depth?: number;
  exact?: boolean;
  caseSensitive?: boolean;
  includeHidden?: boolean;
  includeVectors?: boolean;
  includeComponentInternals?: boolean;
  maxResults?: number;
}

export interface FigmaNodeSearchMatch extends FigmaRecord {
  id?: string;
  name: string;
  type: string;
  path: string;
  visible: boolean;
  text?: string;
  parent?: { id?: string; name: string; type: string; path: string };
  roleHint?: string;
}

export interface FigmaNodeSearchResult extends FigmaRecord {
  query: string;
  matchType: "name" | "text";
  matches: FigmaNodeSearchMatch[];
  metadata: {
    truncated: boolean;
    truncatedReasons: string[];
    nextSteps: string[];
  };
}

interface NormalizedSearchOptions extends Required<Omit<FigmaFindNodesOptions, "query">> {
  query: string;
}

const VECTOR_TYPES = new Set([
  "VECTOR",
  "BOOLEAN_OPERATION",
  "STAR",
  "LINE",
  "ELLIPSE",
  "POLYGON",
  "REGULAR_POLYGON",
]);
const DEFAULT_DEPTH = 4;
const DEFAULT_MAX_RESULTS = 50;
const MAX_DEPTH = 12;
const MAX_RESULTS = 200;

export function findNodesByName(
  node: FigmaValue,
  options: FigmaFindNodesOptions,
): FigmaNodeSearchResult {
  return findNodes(node, normalizeOptions(options), "name");
}

export function findNodesByText(
  node: FigmaValue,
  options: FigmaFindNodesOptions,
): FigmaNodeSearchResult {
  return findNodes(node, normalizeOptions(options), "text");
}

interface VisitedNode {
  record: FigmaRecord;
  name: string;
  type: string;
  path: string;
  visible: boolean;
  parent: FigmaNodeSearchMatch["parent"];
}

class NodeSearch {
  readonly matches: FigmaNodeSearchMatch[] = [];
  readonly truncatedReasons: string[] = [];
  skippedInstances = 0;
  private skippedHidden = 0;
  private skippedVectors = 0;
  private readonly options: NormalizedSearchOptions;
  private readonly matchType: "name" | "text";

  constructor(options: NormalizedSearchOptions, matchType: "name" | "text") {
    this.options = options;
    this.matchType = matchType;
  }

  private addReasonOnce(marker: string, reason: string): void {
    if (!this.truncatedReasons.some((existing) => existing.includes(marker))) {
      this.truncatedReasons.push(reason);
    }
  }

  visit(node: FigmaValue, level: number, path: string, parent?: FigmaNodeSearchMatch["parent"]) {
    const record = asFigmaRecord(node);
    if (!Object.keys(record).length) return;
    const visible = record.visible !== false;
    if (!this.options.includeHidden && !visible) {
      this.skippedHidden += 1;
      return;
    }
    const type = figmaString(record.type ?? "UNKNOWN");
    if (VECTOR_TYPES.has(type) && !this.options.includeVectors && level > 0) {
      this.skippedVectors += 1;
      return;
    }
    const name = figmaString(record.name ?? "Unnamed node");
    const nextPath = path ? `${path} > ${name}` : name;
    this.considerMatch({ record, name, type, path: nextPath, visible, parent });
    this.descend(record, type, level, nextPath);
  }

  private considerMatch(node: VisitedNode): void {
    const { record, name, type } = node;
    const candidate = this.matchType === "name" ? name : (normalizeText(record.characters) ?? "");
    if (!candidate || !isMatch(candidate, this.options)) return;
    if (this.matches.length >= this.options.maxResults) {
      this.addReasonOnce(
        "max_results",
        `Reached max_results ${this.options.maxResults}; additional matches were omitted.`,
      );
      return;
    }
    this.matches.push({
      id: stringValue(record.id),
      name,
      type,
      path: node.path,
      visible: node.visible,
      text: this.matchType === "text" ? candidate : normalizeText(record.characters),
      parent: node.parent,
      roleHint: roleHint(name, candidate, type),
    });
  }

  private descend(record: FigmaRecord, type: string, level: number, path: string): void {
    if (level >= this.options.depth) {
      if (getChildren(record).length) {
        this.addReasonOnce(
          "depth limit",
          `Reached depth limit ${this.options.depth}; deeper descendants were not searched.`,
        );
      }
      return;
    }
    const collapsed = type === "INSTANCE" && !this.options.includeComponentInternals && level > 0;
    if (collapsed) this.skippedInstances += 1;
    for (const child of getChildren(record)) {
      if (collapsed && asFigmaRecord(child).type !== "TEXT") continue;
      this.visit(child, level + 1, path, compactParent(record, path));
    }
  }

  noteSkippedNodes(): void {
    if (this.skippedHidden)
      this.truncatedReasons.push(
        `Skipped ${this.skippedHidden} hidden node(s). Set include_hidden=true to include them.`,
      );
    if (this.skippedVectors)
      this.truncatedReasons.push(
        `Skipped ${this.skippedVectors} vector/icon node(s). Set include_vectors=true to include them.`,
      );
    if (this.skippedInstances)
      this.truncatedReasons.push(
        `Collapsed ${this.skippedInstances} component instance subtree/subtrees. Set include_component_internals=true for internals.`,
      );
  }
}

function searchNextSteps(search: NodeSearch, options: NormalizedSearchOptions): string[] {
  const reasons = search.truncatedReasons;
  const nextSteps = new Set<string>();
  if (!search.matches.length)
    nextSteps.add(
      "Try a broader query, disable exact matching, or search visible text instead of names.",
    );
  if (reasons.some((reason) => reason.includes("max_results")))
    nextSteps.add("Raise max_results or narrow the search with node_id/depth.");
  if (reasons.some((reason) => reason.includes("depth limit")) && options.depth < MAX_DEPTH)
    nextSteps.add(
      `Increase depth to ${options.depth + 1} or search within a more specific node_id.`,
    );
  if (search.skippedInstances)
    nextSteps.add(
      "Set include_component_internals=true only for a focused component instance if internal layer matches matter.",
    );
  return [...nextSteps];
}

function findNodes(
  root: FigmaValue,
  options: NormalizedSearchOptions,
  matchType: "name" | "text",
): FigmaNodeSearchResult {
  const search = new NodeSearch(options, matchType);
  search.visit(root, 0, "");
  search.noteSkippedNodes();
  const { matches, truncatedReasons } = search;
  return {
    query: options.query,
    matchType,
    matches,
    metadata: {
      truncated:
        truncatedReasons.some((reason) => !reason.startsWith("Skipped")) ||
        matches.length >= options.maxResults,
      truncatedReasons: uniqueStrings(truncatedReasons),
      nextSteps: searchNextSteps(search, options),
    },
  };
}

function normalizeOptions(options: FigmaFindNodesOptions): NormalizedSearchOptions {
  return {
    query: options.query,
    depth: clampInteger(options.depth ?? DEFAULT_DEPTH, 1, MAX_DEPTH),
    exact: options.exact ?? false,
    caseSensitive: options.caseSensitive ?? false,
    includeHidden: options.includeHidden ?? false,
    includeVectors: options.includeVectors ?? false,
    includeComponentInternals: options.includeComponentInternals ?? false,
    maxResults: clampInteger(options.maxResults ?? DEFAULT_MAX_RESULTS, 1, MAX_RESULTS),
  };
}

function isMatch(candidate: string, options: NormalizedSearchOptions): boolean {
  const haystack = options.caseSensitive ? candidate : candidate.toLowerCase();
  const needle = options.caseSensitive ? options.query : options.query.toLowerCase();
  return options.exact ? haystack === needle : haystack.includes(needle);
}

function compactParent(record: FigmaRecord, path: string): FigmaNodeSearchMatch["parent"] {
  return {
    id: stringValue(record.id),
    name: figmaString(record.name ?? "Unnamed node"),
    type: figmaString(record.type ?? "UNKNOWN"),
    path,
  };
}

function roleHint(name: string, text: string, type: string): string | undefined {
  const haystack = `${name} ${text}`.toLowerCase();
  if (/button|submit|save|continue|cancel|next|back/.test(haystack)) return "button";
  if (/input|field|placeholder|select|dropdown/.test(haystack)) return "form-control";
  if (/modal|dialog/.test(haystack)) return "dialog";
  if (haystack.includes("icon") || VECTOR_TYPES.has(type)) return "icon";
  if (/title|heading|header/.test(haystack)) return "heading";
  return undefined;
}

function getChildren(record: FigmaRecord): FigmaValue[] {
  return Array.isArray(record.children) ? record.children : [];
}

function normalizeText(value: FigmaValue): string | undefined {
  if (!isStringValue(value)) return undefined;
  const text = value.replace(/\s+/g, " ").trim();
  return text || undefined;
}

function stringValue(value: FigmaValue): string | undefined {
  return isStringValue(value) ? value : undefined;
}

function clampInteger(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values)];
}
