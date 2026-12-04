import { parseJsonValue } from "@choco-pi/shared/json";

export interface RSCExtractResult {
  title: string;
  content: string;
}

type RscNode = null | boolean | number | string | RscNode[] | RscObject;
interface RscObject {
  [key: string]: RscNode | undefined;
}
interface ExtractContext {
  inTable: boolean;
  inCode: boolean;
}
interface RscDocument {
  chunks: Map<string, string>;
  parsedChunks: Map<string, RscNode | null>;
  visitedRefs: Set<string>;
}
interface RscElement {
  doc: RscDocument;
  node: RscNode[];
  props: RscObject;
  ctx: ExtractContext;
}
interface ChunkLine {
  id: string;
  payload: string;
}
interface TableRows {
  rows: string[][];
  headerRowCount: number;
}
type ElementRenderer = (element: RscElement) => string;

const FLIGHT_PUSH_PATTERN = /<script>self\.__next_f\.push\(\[1,"([\s\S]*?)"\]\)<\/script>/g;
const REFERENCE_PATTERN = /^\$L([0-9a-f]+)$/i;
const MAIN_CHUNK_ID = "23";
const DEFAULT_CONTEXT: ExtractContext = { inTable: false, inCode: false };
const TABLE_CELL_CONTEXT: ExtractContext = { inTable: true, inCode: false };
const SKIPPED_TAGS = new Set([
  "script",
  "style",
  "svg",
  "path",
  "circle",
  "link",
  "meta",
  "template",
  "button",
  "input",
  "nav",
  "footer",
  "aside",
]);

function isRscObject(value: RscNode | undefined): value is RscObject {
  return (
    value !== null &&
    value !== undefined &&
    Object.prototype.toString.call(value) === "[object Object]"
  );
}

function isRscString(value: RscNode | undefined): value is string {
  return Object.prototype.toString.call(value) === "[object String]";
}

function isRscNumber(value: RscNode | undefined): value is number {
  return Object.prototype.toString.call(value) === "[object Number]";
}

function nodeProps(node: RscNode[]): RscObject {
  return isRscObject(node[3]) ? node[3] : {};
}

function defaultRscString(value: RscNode | undefined): string {
  if (value === null || value === undefined) return "";
  if (Array.isArray(value)) return value.map(defaultRscString).join(",");
  if (isRscObject(value)) return "[object Object]";
  return String(value);
}

function decodeFlightPayload(raw: string): string | null {
  try {
    const parsed = parseJsonValue('"' + raw + '"');
    return isRscString(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseChunkLine(line: string): ChunkLine | null {
  if (!line.trim()) return null;
  const colonIdx = line.indexOf(":");
  if (colonIdx <= 0 || colonIdx > 4) return null;
  const id = line.slice(0, colonIdx);
  if (!/^[0-9a-f]+$/i.test(id)) return null;
  const payload = line.slice(colonIdx + 1);
  return payload ? { id, payload } : null;
}

function recordLongestChunk(chunks: Map<string, string>, line: string): void {
  const entry = parseChunkLine(line);
  if (!entry) return;
  const existing = chunks.get(entry.id);
  if (!existing || entry.payload.length > existing.length) {
    chunks.set(entry.id, entry.payload);
  }
}

function collectFlightChunks(html: string): Map<string, string> {
  const chunks = new Map<string, string>();
  for (const match of html.matchAll(FLIGHT_PUSH_PATTERN)) {
    const content = decodeFlightPayload(match[1]);
    if (content === null) continue;
    for (const line of content.split("\n")) recordLongestChunk(chunks, line);
  }
  return chunks;
}

function extractTitle(html: string): string {
  const titleMatch = /<title[^>]*>([^<]+)<\/title>/.exec(html);
  return titleMatch?.[1]?.split("|")[0]?.trim() ?? "";
}

function parseChunk(chunk: string | undefined): RscNode | null {
  if (!chunk || !chunk.startsWith("[")) return null;
  try {
    return parseJsonValue(chunk);
  } catch {
    return null;
  }
}

function getParsedChunk(doc: RscDocument, id: string): RscNode | null {
  if (doc.parsedChunks.has(id)) return doc.parsedChunks.get(id) ?? null;
  const parsed = parseChunk(doc.chunks.get(id));
  doc.parsedChunks.set(id, parsed);
  return parsed;
}

function referenceId(value: string): string | undefined {
  return REFERENCE_PATTERN.exec(value)?.[1];
}

function visitReference<T>(
  doc: RscDocument,
  refId: string,
  whenVisited: T,
  visit: (refNode: RscNode | null) => T,
): T {
  if (doc.visitedRefs.has(refId)) return whenVisited;
  doc.visitedRefs.add(refId);
  const result = visit(getParsedChunk(doc, refId));
  doc.visitedRefs.delete(refId);
  return result;
}

function walkReference(doc: RscDocument, refId: string, walk: (refNode: RscNode) => void): void {
  visitReference(doc, refId, undefined, (refNode) => {
    if (refNode) walk(refNode);
  });
}

function isDirectiveString(value: string): boolean {
  return value === "$undefined" || value === "$" || /^\$[A-Z]/.test(value);
}

function extractString(doc: RscDocument, value: string, ctx: ExtractContext): string {
  const refId = referenceId(value);
  if (refId !== undefined) {
    return visitReference(doc, refId, "", (refNode) =>
      refNode ? extractNode(doc, refNode, ctx) : "",
    );
  }
  if (!ctx.inCode && isDirectiveString(value)) return "";
  return value.trim() ? value : "";
}

function extractNode(
  doc: RscDocument,
  node: RscNode | undefined,
  ctx: ExtractContext = DEFAULT_CONTEXT,
): string {
  if (node === null || node === undefined) return "";
  if (isRscString(node)) return extractString(doc, node, ctx);
  if (isRscNumber(node)) return String(node);
  if (!Array.isArray(node)) return "";
  if (node[0] === "$" && isRscString(node[1])) return extractElement(doc, node, node[1], ctx);
  return node.map((child) => extractNode(doc, child, ctx)).join("");
}

function extractElement(
  doc: RscDocument,
  node: RscNode[],
  tag: string,
  ctx: ExtractContext,
): string {
  if (SKIPPED_TAGS.has(tag)) return "";
  const props = nodeProps(node);
  if (tag.startsWith("$L")) return extractReferencedElement(doc, tag.slice(2), props, ctx);
  const render = ELEMENT_RENDERERS.get(tag) ?? childText;
  return render({ doc, node, props, ctx });
}

function extractReferencedElement(
  doc: RscDocument,
  refId: string,
  props: RscObject,
  ctx: ExtractContext,
): string {
  if (doc.visitedRefs.has(refId)) return "";
  if (props.baseId && props.children) {
    return `## ${defaultRscString(props.children)}\n\n`;
  }
  return visitReference(doc, refId, "", (refNode) => {
    if (refNode) return extractNode(doc, refNode, ctx);
    return props.children ? extractNode(doc, props.children, ctx) : "";
  });
}

function childText({ doc, props, ctx }: RscElement): string {
  return props.children ? extractNode(doc, props.children, ctx) : "";
}

function codeText({ doc, props, ctx }: RscElement): string {
  return props.children ? extractNode(doc, props.children, { ...ctx, inCode: true }) : "";
}

function renderHeading(level: number): ElementRenderer {
  const marker = "#".repeat(level);
  return (element) => `${marker} ${childText(element).trim()}\n\n`;
}

function renderParagraph(element: RscElement): string {
  const content = childText(element);
  return element.ctx.inTable ? content : `${content.trim()}\n\n`;
}

function renderInlineCode(element: RscElement): string {
  const code = codeText(element);
  return element.ctx.inCode ? code : `\`${code}\``;
}

function renderCodeBlock(element: RscElement): string {
  return "```\n" + codeText(element) + "\n```\n\n";
}

function renderBold(element: RscElement): string {
  return `**${childText(element)}**`;
}

function renderItalic(element: RscElement): string {
  return `*${childText(element)}*`;
}

function renderListItem(element: RscElement): string {
  return `- ${childText(element).trim()}\n`;
}

function renderList(element: RscElement): string {
  return childText(element) + "\n";
}

function renderQuote(element: RscElement): string {
  return `> ${childText(element).trim()}\n\n`;
}

function renderDiv(element: RscElement): string {
  const { props } = element;
  const isAlert = props.role === "alert" || props["data-slot"] === "alert";
  return isAlert ? renderQuote(element) : childText(element);
}

function renderLink(element: RscElement): string {
  const content = childText(element);
  const href = isRscString(element.props.href) ? element.props.href : undefined;
  return href && !href.startsWith("#") ? `[${content}](${href})` : content;
}

function renderTable(element: RscElement): string {
  return extractTable(element.doc, element.node) + "\n";
}

const ELEMENT_RENDERERS = new Map<string, ElementRenderer>([
  ["h1", renderHeading(1)],
  ["h2", renderHeading(2)],
  ["h3", renderHeading(3)],
  ["h4", renderHeading(4)],
  ["h5", renderHeading(5)],
  ["h6", renderHeading(6)],
  ["p", renderParagraph],
  ["code", renderInlineCode],
  ["pre", renderCodeBlock],
  ["strong", renderBold],
  ["b", renderBold],
  ["em", renderItalic],
  ["i", renderItalic],
  ["li", renderListItem],
  ["ul", renderList],
  ["ol", renderList],
  ["blockquote", renderQuote],
  ["table", renderTable],
  ["div", renderDiv],
  ["a", renderLink],
]);

function extractTable(doc: RscDocument, tableNode: RscNode[]): string {
  const table: TableRows = { rows: [], headerRowCount: 0 };
  walkTable(doc, table, nodeProps(tableNode).children, false);
  return renderMarkdownTable(table);
}

function walkTable(
  doc: RscDocument,
  table: TableRows,
  node: RscNode | undefined,
  isHeader: boolean,
): void {
  if (node === null || node === undefined) return;
  const walkChild = (child: RscNode | undefined): void => {
    walkTable(doc, table, child, isHeader);
  };
  if (isRscString(node)) {
    walkStringReference(doc, node, walkChild);
    return;
  }
  if (!Array.isArray(node)) return;
  if (node[0] !== "$") {
    for (const child of node) walkChild(child);
    return;
  }
  if (!isRscString(node[1])) return;
  walkTableElement(doc, table, node, isHeader);
}

function walkTableElement(
  doc: RscDocument,
  table: TableRows,
  node: RscNode[],
  isHeader: boolean,
): void {
  const tag = defaultRscString(node[1]);
  const children = nodeProps(node).children;
  if (tag.startsWith("$L")) {
    walkReference(doc, tag.slice(2), (refNode) => {
      walkTable(doc, table, refNode, isHeader);
    });
    return;
  }
  if (tag === "tr") {
    collectTableRow(doc, table, children, isHeader);
    return;
  }
  walkTable(doc, table, children, sectionHeaderState(tag, isHeader));
}

function sectionHeaderState(tag: string, inheritedIsHeader: boolean): boolean {
  if (tag === "thead") return true;
  if (tag === "tbody") return false;
  return inheritedIsHeader;
}

function collectTableRow(
  doc: RscDocument,
  table: TableRows,
  children: RscNode | undefined,
  isHeader: boolean,
): void {
  const cells: string[] = [];
  walkCells(doc, children, cells);
  if (cells.length === 0) return;
  table.rows.push(cells);
  if (isHeader) table.headerRowCount++;
}

function walkStringReference(
  doc: RscDocument,
  value: string,
  walk: (refNode: RscNode) => void,
): void {
  const refId = referenceId(value);
  if (refId !== undefined) walkReference(doc, refId, walk);
}

function isTableCell(node: RscNode[]): boolean {
  return node[0] === "$" && (node[1] === "td" || node[1] === "th");
}

function elementReferenceId(node: RscNode[]): string | undefined {
  const tag = node[1];
  if (node[0] !== "$" || !isRscString(tag) || !tag.startsWith("$L")) return undefined;
  return tag.slice(2);
}

function tableCellText(doc: RscDocument, cell: RscNode[]): string {
  return extractNode(doc, nodeProps(cell).children, TABLE_CELL_CONTEXT)
    .trim()
    .replace(/\n/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|");
}

function walkCells(doc: RscDocument, node: RscNode | undefined, cells: string[]): void {
  if (node === null || node === undefined) return;
  const walkChild = (child: RscNode | undefined): void => {
    walkCells(doc, child, cells);
  };
  if (isRscString(node)) {
    walkStringReference(doc, node, walkChild);
    return;
  }
  if (!Array.isArray(node)) return;
  if (isTableCell(node)) {
    cells.push(tableCellText(doc, node));
    return;
  }
  const refId = elementReferenceId(node);
  if (refId !== undefined) {
    walkReference(doc, refId, walkChild);
    return;
  }
  for (const child of node) walkChild(child);
}

function renderMarkdownTable({ rows, headerRowCount }: TableRows): string {
  if (rows.length === 0) return "";
  const colCount = rows.reduce((widest, row) => Math.max(widest, row.length), 0);
  const separatorIndex = Math.max(headerRowCount - 1, 0);
  const separator = "| " + Array(colCount).fill("---").join(" | ") + " |\n";
  let md = "";
  for (const [index, cells] of rows.entries()) {
    const row = cells.concat(Array(colCount - cells.length).fill(""));
    md += "| " + row.join(" | ") + " |\n";
    if (index === separatorIndex) md += separator;
  }
  return md;
}

function extractMainChunk(doc: RscDocument, title: string): RSCExtractResult | null {
  const mainChunk = getParsedChunk(doc, MAIN_CHUNK_ID);
  if (!mainChunk) return null;
  const content = extractNode(doc, mainChunk);
  if (content.trim().length <= 100) return null;
  return { title, content: content.replace(/\n{3,}/g, "\n\n").trim() };
}

function isUsableFallbackText(text: string): boolean {
  return text.trim().length > 50 && !text.includes("page was not found") && !text.includes("404");
}

function collectFallbackParts(doc: RscDocument): { order: number; text: string }[] {
  const parts: { order: number; text: string }[] = [];
  for (const id of doc.chunks.keys()) {
    if (id === MAIN_CHUNK_ID) continue;
    const parsed = getParsedChunk(doc, id);
    if (!parsed) continue;
    doc.visitedRefs.clear();
    const text = extractNode(doc, parsed);
    if (isUsableFallbackText(text)) parts.push({ order: parseInt(id, 16), text: text.trim() });
  }
  return parts.sort((a, b) => a.order - b.order);
}

function uniqueByPrefix(texts: string[]): string[] {
  const seen = new Set<string>();
  return texts.filter((text) => {
    const key = text.slice(0, 150);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function extractFallbackChunks(doc: RscDocument, title: string): RSCExtractResult | null {
  const parts = collectFallbackParts(doc);
  if (parts.length === 0) return null;
  const content = uniqueByPrefix(parts.map((part) => part.text))
    .join("\n\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return content.length > 100 ? { title, content } : null;
}

export function extractRSCContent(html: string): RSCExtractResult | null {
  if (!html.includes("self.__next_f.push")) return null;
  const chunks = collectFlightChunks(html);
  if (chunks.size === 0) return null;
  const title = extractTitle(html);
  const doc: RscDocument = { chunks, parsedChunks: new Map(), visitedRefs: new Set() };
  return extractMainChunk(doc, title) ?? extractFallbackChunks(doc, title);
}
