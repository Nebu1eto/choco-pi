import {
  isJsonObject,
  isNumber,
  isString,
  type JsonField,
  type JsonObject,
  type JsonValue,
} from "./json.ts";

export interface OutlineRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface OutlineText {
  string: string;
  confidence: number;
  rect?: OutlineRect;
}

export interface OutlineScrollExtent {
  seen: number;
  total: number;
}

export interface OutlineNode {
  ref: string;
  wireRef?: string;
  role: string;
  subrole: string;
  identifier: string;
  title: string;
  description: string;
  value: string;
  actions: string[];
  canPress: boolean;
  canFocus: boolean;
  canSetValue: boolean;
  canScroll: boolean;
  canIncrement: boolean;
  canDecrement: boolean;
  isTextInput: boolean;
  rect?: OutlineRect;
  focused: boolean;
  offscreen: boolean;
  pictureOnly: boolean;
  truncated: boolean;
  scrollExtent?: OutlineScrollExtent;
  text: OutlineText[];
  children: OutlineNode[];
  parent?: OutlineNode;
}

export interface Outline {
  lookId: string;
  root: OutlineNode;
  nodes: OutlineNode[];
  refToWireRef: Map<string, string>;
  wireRefToRef: Map<string, string>;
}

export interface LookImage {
  jpegBase64: string;
  mimeType?: "image/jpeg" | "image/png";
  width: number;
  height: number;
}

export interface LookWindow {
  windowId: number;
  rootRef?: string;
  kind?: string;
  framePoints: OutlineRect;
  scaleFactor: number;
  isModal: boolean;
  metadata?: JsonObject;
  role: string;
  subrole: string;
}

export interface LookResponse {
  lookId: string;
  capturedAt: number;
  window: LookWindow;
  image?: LookImage;
  outline: OutlineNode;
  timings: Record<string, number>;
  readText?: { requested?: "auto" | "always" | "never"; executed: boolean };
  parsedOutline?: Outline;
  offSpace?: { discoveryActivation: boolean; resolvedBy?: string; spacesUnchanged?: boolean };
}

export interface OutlineSearchMatch {
  ref: string;
  role: string;
  label: string;
  actions: string[];
  path: string;
  matchReason?: "exact" | "prefix" | "substring" | "fuzzy" | "filter";
  score?: number;
  node: OutlineNode;
}

export type SerializedOutlineSearchMatch = Omit<OutlineSearchMatch, "node"> & { node?: never };

export interface FoldResult {
  text: string;
  renderedRefs: string[];
  nodeCount: number;
  fullUnfoldLineCount: number;
  truncated: boolean;
}

export type OutlineChange =
  | { type: "added"; ref: string; parent?: string; node: SerializedOutlineNode }
  | {
      type: "updated";
      ref: string;
      path: string[];
      fields: Partial<Omit<SerializedOutlineNode, "children">>;
    }
  | { type: "removed"; ref: string; parent?: string };

export interface OutlineDiff {
  changes: OutlineChange[];
  changedNodeCount: number;
  fullNodeCount: number;
  useFullView: boolean;
  reason?: "root_replaced" | "change_budget_exceeded" | "identity_confidence_low";
}

export type SerializedOutlineNode = Omit<OutlineNode, "parent" | "children"> & {
  children: SerializedOutlineNode[];
};

export interface SerializedOutline {
  lookId: string;
  root: SerializedOutlineNode;
}

const DEFAULT_BUDGET = { maxDepth: 2, maxNodes: 150 };

function toString(value: JsonField): string {
  return isString(value) ? value : "";
}

function toNumber(value: JsonField, fallback = 0): number {
  if (isNumber(value) && Number.isFinite(value)) return value;
  if (isString(value)) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function toBoolean(value: JsonField): boolean {
  return value === true;
}

function parseRect(raw: JsonField): OutlineRect {
  const rect = isJsonObject(raw) ? raw : {};
  return {
    x: toNumber(rect.x),
    y: toNumber(rect.y),
    w: Math.max(0, toNumber(rect.w)),
    h: Math.max(0, toNumber(rect.h)),
  };
}

function parseText(raw: JsonField): OutlineText[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item): OutlineText | undefined => {
      if (!isJsonObject(item)) return undefined;
      const string = toString(item.string);
      if (!string) return undefined;
      return {
        string,
        confidence: Math.max(0, Math.min(1, toNumber(item.confidence))),
        rect: parseRect(item.rect),
      };
    })
    .filter((item): item is OutlineText => Boolean(item));
}

function parseNode(raw: JsonField, parent?: OutlineNode): OutlineNode {
  const record = isJsonObject(raw) ? raw : {};
  const wireRef = toString(record.ref) || undefined;
  const node: OutlineNode = {
    ref: "",
    wireRef,
    role: toString(record.role),
    subrole: toString(record.subrole),
    identifier: toString(record.identifier),
    title: toString(record.title),
    description: toString(record.description),
    value: toString(record.value),
    actions: Array.isArray(record.actions) ? record.actions.filter(isString) : [],
    canPress: toBoolean(record.canPress),
    canFocus: toBoolean(record.canFocus),
    canSetValue: toBoolean(record.canSetValue),
    canScroll: toBoolean(record.canScroll),
    canIncrement: toBoolean(record.canIncrement),
    canDecrement: toBoolean(record.canDecrement),
    isTextInput: toBoolean(record.isTextInput),
    rect: parseRect(record.rect),
    focused: toBoolean(record.focused),
    offscreen: toBoolean(record.offscreen),
    pictureOnly: toBoolean(record.pictureOnly),
    truncated: toBoolean(record.truncated),
    scrollExtent: isJsonObject(record.scrollExtent)
      ? {
          seen: Math.max(0, Math.trunc(toNumber(record.scrollExtent.seen))),
          total: Math.max(0, Math.trunc(toNumber(record.scrollExtent.total))),
        }
      : undefined,
    text: parseText(record.text),
    children: [],
    parent,
  };
  node.children = (Array.isArray(record.children) ? record.children : []).map((child) =>
    parseNode(child, node),
  );
  return node;
}

function parseLookWindow(raw: JsonField): LookWindow {
  const window = isJsonObject(raw) ? raw : {};
  return {
    windowId: Math.trunc(toNumber(window.windowId)),
    rootRef: toString(window.rootRef) || undefined,
    kind: toString(window.kind) || undefined,
    framePoints: parseRect(window.framePoints),
    scaleFactor: Math.max(1, toNumber(window.scaleFactor, 1)),
    isModal: toBoolean(window.isModal),
    metadata: isJsonObject(window.metadata) ? window.metadata : undefined,
    role: toString(window.role),
    subrole: toString(window.subrole),
  };
}

function parseLookImage(raw: JsonField): LookImage | undefined {
  if (!isJsonObject(raw)) return undefined;
  return {
    jpegBase64: toString(raw.jpegBase64),
    mimeType: raw.mimeType === "image/png" ? "image/png" : "image/jpeg",
    width: Math.max(1, Math.trunc(toNumber(raw.width, 1))),
    height: Math.max(1, Math.trunc(toNumber(raw.height, 1))),
  };
}

function parseLookTimings(raw: JsonField): Record<string, number> {
  if (!isJsonObject(raw)) return {};
  return Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, toNumber(value)]));
}

function parseLookReadText(raw: JsonField): LookResponse["readText"] {
  if (!isJsonObject(raw)) return undefined;
  const requested =
    raw.requested === "auto" || raw.requested === "always" || raw.requested === "never"
      ? raw.requested
      : undefined;
  return { requested, executed: toBoolean(raw.executed) };
}

function parseLookOffSpace(raw: JsonField): LookResponse["offSpace"] {
  if (!isJsonObject(raw)) return undefined;
  const offSpace: NonNullable<LookResponse["offSpace"]> = {
    discoveryActivation: raw.discoveryActivation === true,
  };
  const resolvedBy = toString(raw.resolvedBy);
  if (resolvedBy) offSpace.resolvedBy = resolvedBy;
  if (raw.spacesUnchanged === true || raw.spacesUnchanged === false)
    offSpace.spacesUnchanged = raw.spacesUnchanged;
  return offSpace;
}

export function parseLookResponse(raw: JsonValue): LookResponse {
  const record = isJsonObject(raw) ? raw : {};
  const outline = buildOutline(toString(record.lookId), parseNode(record.outline));
  const look: LookResponse = {
    lookId: toString(record.lookId),
    capturedAt: toNumber(record.capturedAt, Date.now() / 1000),
    window: parseLookWindow(record.window),
    image: parseLookImage(record.image),
    outline: outline.root,
    timings: parseLookTimings(record.timings),
    readText: parseLookReadText(record.readText),
    parsedOutline: outline,
  };
  if (!look.lookId) throw new Error("Helper returned a look without lookId.");
  const offSpace = parseLookOffSpace(record.offSpace);
  if (offSpace) look.offSpace = offSpace;
  return look;
}

function buildOutline(lookId: string, root: OutlineNode): Outline {
  const nodes: OutlineNode[] = [];
  const refToWireRef = new Map<string, string>();
  const wireRefToRef = new Map<string, string>();
  const queue = [root];
  let index = 0;
  while (index < queue.length) {
    const node = queue[index++];
    node.ref = `@e${nodes.length + 1}`;
    nodes.push(node);
    if (node.wireRef) {
      refToWireRef.set(node.ref, node.wireRef);
      wireRefToRef.set(node.wireRef, node.ref);
    }
    queue.push(...node.children);
  }
  return { lookId, root, nodes, refToWireRef, wireRefToRef };
}

export function nodeByRef(outline: Outline, ref: string): OutlineNode | undefined {
  return outline.nodes.find((node) => node.ref === ref || node.wireRef === ref);
}

export function outlineNodeLabel(node: OutlineNode): string {
  return (
    node.title ||
    node.description ||
    node.value ||
    node.identifier ||
    node.text
      .map((item) => item.string)
      .join(" ")
      .trim()
  );
}

function displayName(node: OutlineNode): string {
  const label = outlineNodeLabel(node);
  return `${node.role || "AXUnknown"}${node.subrole ? `/${node.subrole}` : ""}${label ? ` ${JSON.stringify(label)}` : ""}`;
}

export function outlineNodePath(node: OutlineNode): string {
  const parts: string[] = [];
  let current: OutlineNode | undefined = node;
  while (current) {
    parts.unshift(displayName(current));
    current = current.parent;
  }
  return parts.join(" ▸ ");
}

interface DescendantCounts {
  total: number;
  roles: Map<string, number>;
  pictureOnly: number;
}

function countDescendants(node: OutlineNode): DescendantCounts {
  const roles = new Map<string, number>();
  let total = 0;
  let pictureOnly = 0;
  const visit = (current: OutlineNode) => {
    for (const child of current.children) {
      total += 1;
      if (child.pictureOnly) pictureOnly += 1;
      const role = child.pictureOnly ? "picture-only" : roleName(child.role);
      roles.set(role, (roles.get(role) ?? 0) + 1);
      visit(child);
    }
  };
  visit(node);
  return { total, roles, pictureOnly };
}

function roleName(role: string): string {
  const stripped = role.replace(/^AX/, "").toLowerCase();
  return stripped || "nodes";
}

function plural(count: number, singular: string): string {
  if (singular === "picture-only") return "picture-only";
  return `${singular}${count === 1 ? "" : "s"}`;
}

function foldedSummary(node: OutlineNode): string {
  const counts = countDescendants(node);
  const roleCounts = [...counts.roles.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 4)
    .map(([role, count]) => `${count} ${plural(count, role)}`);
  const countText = `${counts.total}: ${roleCounts.join(", ") || "0 children"}`;
  const scroll = node.scrollExtent
    ? ` [scrollable ${node.scrollExtent.seen}/${node.scrollExtent.total}]`
    : "";
  return ` ▸ (${countText})${scroll}`;
}

function annotationText(node: OutlineNode): string {
  const annotations = [
    node.offscreen ? "offscreen" : undefined,
    node.pictureOnly ? "picture_only" : undefined,
    node.truncated ? "truncated" : undefined,
    node.scrollExtent
      ? `scrollable ${node.scrollExtent.seen}/${node.scrollExtent.total}`
      : undefined,
  ].filter((item): item is string => Boolean(item));
  return annotations.length ? ` [${annotations.join(", ")}]` : "";
}

function lineForNode(node: OutlineNode, depth: number, folded: boolean): string {
  const actions = node.actions.length ? ` {${node.actions.join(",")}}` : "";
  return `${"  ".repeat(depth)}${node.ref} ${displayName(node)}${actions}${annotationText(node)}${folded ? foldedSummary(node) : ""}`;
}

function pathRefs(node: OutlineNode): string[] {
  const refs: string[] = [];
  let current: OutlineNode | undefined = node;
  while (current) {
    refs.unshift(current.ref);
    current = current.parent;
  }
  return refs;
}

function defaultUnfoldRefs(outline: Outline): Set<string> {
  const refs = new Set<string>([outline.root.ref]);
  for (const node of outline.nodes) {
    if (
      node.truncated ||
      node.parent?.role === "AXSheet" ||
      node.role === "AXSheet" ||
      node.role === "AXDialog"
    ) {
      for (const ref of pathRefs(node)) refs.add(ref);
    }
    if (node.focused) {
      for (const ref of pathRefs(node)) refs.add(ref);
      for (const child of node.children) refs.add(child.ref);
    }
  }
  return refs;
}

export function foldToBudget(
  outline: Outline,
  budget: Partial<typeof DEFAULT_BUDGET> = {},
  unfoldPaths: string[] = [],
): FoldResult {
  const maxDepth = Math.max(0, Math.trunc(budget.maxDepth ?? DEFAULT_BUDGET.maxDepth));
  const maxNodes = Math.max(1, Math.trunc(budget.maxNodes ?? DEFAULT_BUDGET.maxNodes));
  const unfolded = defaultUnfoldRefs(outline);
  for (const ref of unfoldPaths) {
    const node = nodeByRef(outline, ref);
    if (!node) continue;
    for (const pathRef of pathRefs(node)) unfolded.add(pathRef);
    for (const child of node.children) unfolded.add(child.ref);
  }

  const lines: string[] = [];
  const renderedRefs: string[] = [];
  let truncated = false;
  const render = (node: OutlineNode, depth: number) => {
    if (lines.length >= maxNodes) {
      truncated = true;
      return;
    }
    const shouldUnfold = depth < maxDepth || unfolded.has(node.ref);
    const folded = node.children.length > 0 && !shouldUnfold;
    lines.push(lineForNode(node, depth, folded));
    renderedRefs.push(node.ref);
    if (folded) return;
    for (const child of node.children) render(child, depth + 1);
  };
  render(outline.root, 0);
  if (truncated) {
    const remaining = Math.max(0, outline.nodes.length - renderedRefs.length);
    lines.push(
      `… render budget reached: ${remaining} more nodes not shown; use search_ui or expand_ui(@eN)`,
    );
  }
  return {
    text: lines.join("\n"),
    renderedRefs,
    nodeCount: outline.nodes.length,
    fullUnfoldLineCount: outline.nodes.length,
    truncated,
  };
}

const CAPABILITY_FLAGS = new Map<string, (node: OutlineNode) => boolean>([
  ["press", (node) => node.canPress],
  ["focus", (node) => node.canFocus],
  ["set_value", (node) => node.canSetValue],
  ["set_text", (node) => node.canSetValue],
  ["text_input", (node) => node.isTextInput],
  ["scroll", (node) => node.canScroll],
  ["increment", (node) => node.canIncrement],
  ["decrement", (node) => node.canDecrement],
]);

function actionMatches(node: OutlineNode, action: string): boolean {
  const query = action.toLowerCase();
  if (CAPABILITY_FLAGS.get(query)?.(node)) return true;
  return node.actions.some((candidate) => candidate.toLowerCase().includes(query));
}

function normalizedSearchRole(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/^ax/, "")
    .replace(/[ _-]+/g, "");
}

function initialEditDistance(row: number, col: number): number {
  if (row === 0) return col;
  if (col === 0) return row;
  return 0;
}

function damerauLevenshtein(a: string, b: string): number {
  const rows = a.length + 1;
  const cols = b.length + 1;
  const matrix = Array.from({ length: rows }, (_, i) =>
    Array.from({ length: cols }, (_, j) => initialEditDistance(i, j)),
  );
  for (let i = 1; i < rows; i += 1) {
    for (let j = 1; j < cols; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      matrix[i][j] = Math.min(
        matrix[i - 1][j] + 1,
        matrix[i][j - 1] + 1,
        matrix[i - 1][j - 1] + cost,
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        matrix[i][j] = Math.min(matrix[i][j], matrix[i - 2][j - 2] + 1);
    }
  }
  return matrix[a.length][b.length];
}

export function rankedTextMatch(
  values: string[],
  text: string,
): { reason: "exact" | "prefix" | "substring" | "fuzzy"; score: number } | undefined {
  const query = text.toLowerCase().replace(/\s+/g, " ").trim().slice(0, 256);
  if (!query) return undefined;
  const candidates = values
    .map((value) => value.toLowerCase().replace(/\s+/g, " ").trim().slice(0, 512))
    .filter(Boolean);
  if (candidates.some((value) => value === query)) return { reason: "exact", score: 1 };
  if (
    candidates.some(
      (value) =>
        value.startsWith(query) || value.split(/\W+/).some((token) => token.startsWith(query)),
    )
  )
    return { reason: "prefix", score: 0.95 };
  if (candidates.some((value) => value.includes(query))) return { reason: "substring", score: 0.9 };
  let score = 0;
  for (const value of candidates) {
    for (const candidate of [value, ...value.split(/\W+/)]) {
      if (!candidate || candidate.length > 256) continue;
      score = Math.max(
        score,
        1 - damerauLevenshtein(query, candidate) / Math.max(query.length, candidate.length),
      );
    }
  }
  return score >= 0.72 ? { reason: "fuzzy", score } : undefined;
}

export interface RankedOutlineMatches {
  matches: OutlineSearchMatch[];
  totalMatches: number;
}

type SearchMatchReason = NonNullable<OutlineSearchMatch["matchReason"]>;

interface OrderedSearchMatch extends OutlineSearchMatch {
  matchReason: SearchMatchReason;
  score: number;
  order: number;
}

interface OutlineSearchQuery {
  text: string | undefined;
  role: string | undefined;
  capability: string | undefined;
}

const MATCH_REASON_RANK = { exact: 0, prefix: 1, substring: 2, filter: 3, fuzzy: 4 } as const;

function passesSearchFilters(node: OutlineNode, query: OutlineSearchQuery): boolean {
  if (query.role && normalizedSearchRole(node.role) !== query.role) return false;
  if (query.capability && !actionMatches(node, query.capability)) return false;
  return true;
}

function searchableValues(node: OutlineNode, label: string): string[] {
  return [
    label,
    node.identifier,
    node.title,
    node.description,
    node.value,
    ...node.text.map((item) => item.string),
  ];
}

function orderedSearchMatch(
  node: OutlineNode,
  order: number,
  query: OutlineSearchQuery,
): OrderedSearchMatch | undefined {
  if (!passesSearchFilters(node, query)) return undefined;
  const label = outlineNodeLabel(node);
  const match = query.text ? rankedTextMatch(searchableValues(node, label), query.text) : undefined;
  if (query.text && !match) return undefined;
  return {
    ref: node.ref,
    role: node.role,
    label,
    actions: node.actions,
    path: outlineNodePath(node),
    matchReason: match?.reason ?? "filter",
    score: match?.score ?? 1,
    node,
    order,
  };
}

function byRankThenScore(a: OrderedSearchMatch, b: OrderedSearchMatch): number {
  return MATCH_REASON_RANK[a.matchReason] - MATCH_REASON_RANK[b.matchReason] || byScore(a, b);
}

function byScore(a: OrderedSearchMatch, b: OrderedSearchMatch): number {
  return b.score - a.score || a.order - b.order;
}

export function searchOutlineRanked(
  outline: Outline,
  text?: string,
  role?: string,
  capability?: string,
  limit = 12,
): RankedOutlineMatches {
  const query: OutlineSearchQuery = {
    text: text?.trim(),
    role: role ? normalizedSearchRole(role) : undefined,
    capability: capability?.trim(),
  };
  const strong: OrderedSearchMatch[] = [];
  const fuzzy: OrderedSearchMatch[] = [];
  for (const [order, node] of outline.nodes.entries()) {
    const match = orderedSearchMatch(node, order, query);
    if (match) (match.matchReason === "fuzzy" ? fuzzy : strong).push(match);
  }
  const sorted = [...strong.sort(byRankThenScore)];
  const useFuzzy = sorted.length < limit;
  if (useFuzzy) sorted.push(...fuzzy.sort(byScore));
  return {
    matches: sorted.slice(0, limit).map(({ order: _order, ...match }) => match),
    totalMatches: strong.length + (useFuzzy ? fuzzy.length : 0),
  };
}

export function searchOutline(
  outline: Outline,
  text?: string,
  role?: string,
  action?: string,
  limit = 50,
): OutlineSearchMatch[] {
  const query = text?.trim().toLowerCase();
  const roleQuery = role?.trim();
  const actionQuery = action?.trim();
  const matches: OutlineSearchMatch[] = [];
  for (const node of outline.nodes) {
    const label = outlineNodeLabel(node);
    const haystack = [
      label,
      node.role,
      node.subrole,
      node.identifier,
      node.title,
      node.description,
      node.value,
      ...node.text.map((item) => item.string),
    ]
      .join(" ")
      .toLowerCase();
    if (query && !haystack.includes(query)) continue;
    if (roleQuery && node.role !== roleQuery) continue;
    if (actionQuery && !actionMatches(node, actionQuery)) continue;
    matches.push({
      ref: node.ref,
      role: node.role,
      label,
      actions: node.actions,
      path: outlineNodePath(node),
      node,
    });
    if (matches.length >= limit) break;
  }
  return matches;
}

export function serializeOutlineSearchMatch(
  match: OutlineSearchMatch,
): SerializedOutlineSearchMatch {
  const { node: _node, ...serialized } = match;
  return serialized;
}

export function countOutlineNodes(root: OutlineNode): number {
  let count = 1;
  for (const child of root.children) count += countOutlineNodes(child);
  return count;
}

export function serializeOutline(outline: Outline): SerializedOutline {
  return { lookId: outline.lookId, root: serializeOutlineNode(outline.root) };
}

export function serializeOutlineNode(node: OutlineNode): SerializedOutlineNode {
  const { parent: _parent, children, ...rest } = node;
  return { ...rest, children: children.map(serializeOutlineNode) };
}

export function serializeOutlineNodeShallow(node: OutlineNode): SerializedOutlineNode {
  const { parent: _parent, children: _children, ...rest } = node;
  return { ...rest, children: [] };
}

export function restoreOutline(serialized: SerializedOutline): Outline {
  const nodes: OutlineNode[] = [];
  const refToWireRef = new Map<string, string>();
  const wireRefToRef = new Map<string, string>();
  const restoreNode = (raw: SerializedOutlineNode, parent?: OutlineNode): OutlineNode => {
    const node: OutlineNode = { ...raw, children: [], parent };
    nodes.push(node);
    if (node.wireRef) {
      refToWireRef.set(node.ref, node.wireRef);
      wireRefToRef.set(node.wireRef, node.ref);
    }
    node.children = raw.children.map((child) => restoreNode(child, node));
    return node;
  };
  const root = restoreNode(serialized.root);
  return { lookId: serialized.lookId, root, nodes, refToWireRef, wireRefToRef };
}

function outlineRefNumber(ref: string): number {
  const match = /^@e(\d+)$/.exec(ref);
  return match ? Number(match[1]) : 0;
}

function clearScopedRects(node: OutlineNode): void {
  node.rect = undefined;
  for (const text of node.text) text.rect = undefined;
  for (const child of node.children) clearScopedRects(child);
}

function rebuildIndexes(outline: Outline): void {
  outline.nodes = [];
  outline.refToWireRef = new Map();
  outline.wireRefToRef = new Map();
  const queue = [outline.root];
  let index = 0;
  while (index < queue.length) {
    const node = queue[index++];
    outline.nodes.push(node);
    if (node.wireRef) {
      outline.refToWireRef.set(node.ref, node.wireRef);
      outline.wireRefToRef.set(node.wireRef, node.ref);
    }
    queue.push(...node.children);
  }
}

function copyNodeFields(target: OutlineNode, source: OutlineNode, preserveWireRef = false): void {
  if (!preserveWireRef) target.wireRef = source.wireRef;
  target.role = source.role;
  target.subrole = source.subrole;
  target.identifier = source.identifier;
  target.title = source.title;
  target.description = source.description;
  target.value = source.value;
  target.actions = [...source.actions];
  target.canPress = source.canPress;
  target.canFocus = source.canFocus;
  target.canSetValue = source.canSetValue;
  target.canScroll = source.canScroll;
  target.canIncrement = source.canIncrement;
  target.canDecrement = source.canDecrement;
  target.isTextInput = source.isTextInput;
  target.rect = source.rect;
  target.focused = source.focused;
  target.offscreen = source.offscreen;
  target.pictureOnly = source.pictureOnly;
  target.truncated = false;
  target.scrollExtent = source.scrollExtent ? { ...source.scrollExtent } : undefined;
  target.text = source.text.map((text) => ({
    ...text,
    rect: text.rect ? { ...text.rect } : undefined,
  }));
}

function preserveUnreused(
  node: OutlineNode,
  parent: OutlineNode,
  used: Set<OutlineNode>,
): OutlineNode | undefined {
  if (used.has(node)) return undefined;
  node.parent = parent;
  node.children = node.children
    .map((child) => preserveUnreused(child, node, used))
    .filter((child): child is OutlineNode => Boolean(child));
  return node;
}

function cloneForGraft(
  source: OutlineNode,
  parent: OutlineNode,
  nextRef: () => string,
  reusableByWireRef: Map<string, OutlineNode>,
  used: Set<OutlineNode>,
): OutlineNode {
  const existing = source.wireRef ? reusableByWireRef.get(source.wireRef) : undefined;
  if (existing) used.add(existing);
  const oldChildren = existing?.children ?? [];
  const node: OutlineNode = existing ?? {
    ...source,
    ref: nextRef(),
    children: [],
    parent,
    text: [],
    actions: [],
    scrollExtent: undefined,
  };
  copyNodeFields(node, source, Boolean(existing));
  node.parent = parent;
  const graftedChildren = source.children.map((child) =>
    cloneForGraft(child, node, nextRef, reusableByWireRef, used),
  );
  const preservedChildren = oldChildren
    .map((child) => preserveUnreused(child, node, used))
    .filter((child): child is OutlineNode => Boolean(child));
  node.children = [...graftedChildren, ...preservedChildren];
  return node;
}

export function graftScopedOutline(
  outline: Outline,
  targetRef: string,
  scoped: Outline,
): OutlineNode {
  const target = nodeByRef(outline, targetRef);
  if (!target)
    throw new Error(
      `Cannot graft scoped outline: target ${targetRef} is not in the current outline.`,
    );
  const targetRect = target.rect ? { ...target.rect } : undefined;
  const reusableByWireRef = new Map<string, OutlineNode>();
  const collect = (node: OutlineNode) => {
    if (node.wireRef) reusableByWireRef.set(node.wireRef, node);
    for (const child of node.children) collect(child);
  };
  collect(target);
  let nextNumber = Math.max(...outline.nodes.map((node) => outlineRefNumber(node.ref)), 0) + 1;
  const nextRef = () => `@e${nextNumber++}`;
  const oldChildren = target.children;
  const used = new Set<OutlineNode>([target]);
  copyNodeFields(target, scoped.root, true);
  target.ref = targetRef;
  target.rect = targetRect;
  const graftedChildren = scoped.root.children.map((child) =>
    cloneForGraft(child, target, nextRef, reusableByWireRef, used),
  );
  const preservedChildren = oldChildren
    .map((child) => preserveUnreused(child, target, used))
    .filter((child): child is OutlineNode => Boolean(child));
  target.children = [...graftedChildren, ...preservedChildren];
  for (const child of target.children) clearScopedRects(child);
  rebuildIndexes(outline);
  return target;
}
