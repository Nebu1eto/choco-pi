import {
  isBoolean,
  isJsonRecord,
  isNumber,
  isString,
  type JsonRecord,
  type RuntimeValue,
} from "./runtime-values.ts";

const DEFAULT_SEARCH_LIMIT = 8;
const BM25_K1 = 1.2;
const BM25_B = 0.75;
const NAME_WEIGHT = 4;
const LOCAL_NAME_WEIGHT = 0.5;
const DESCRIPTION_WEIGHT = 1.6;
const SCHEMA_WEIGHT = 0.6;
const NAMESPACE_WEIGHT = 0.35;
const CHARS_PER_TOKEN = 4;
const MAX_SIGNATURE_LITERALS = 4;
const MAX_SIGNATURE_LITERAL_LENGTH = 20;
const MAX_COMPACT_PROPERTIES = 6;
const VALID_IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const WORD_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "word" });

const STOP_WORDS: ReadonlySet<string> = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "for",
  "from",
  "in",
  "is",
  "it",
  "of",
  "on",
  "or",
  "that",
  "the",
  "this",
  "to",
  "with",
]);

/** Namespace metadata associated with one or more searchable tools. */
export interface ToolSearchNamespace {
  readonly name: string;
  readonly aliases?: readonly string[];
  readonly description?: string;
  readonly instructions?: string;
}

/** Tool metadata entry indexed for BM25 discovery and description lookup. */
export interface ToolSearchEntry {
  readonly name: string;
  readonly description: string;
  readonly parameters?: RuntimeValue;
  readonly outputSchema?: RuntimeValue;
  readonly promptGuidelines?: readonly string[];
  readonly namespace?: ToolSearchNamespace;
  readonly exposure?: string;
  readonly summary?: string;
}

/** Ranked search result returned by `searchToolIndex`. */
export interface ToolSearchMatch {
  readonly name: string;
  readonly identifier: string;
  readonly description: string;
  readonly score: number;
  readonly namespace?: string;
}

/** Detailed description record returned by `describeIndexedTool`. */
export interface ToolDescriptionRecord {
  readonly name: string;
  readonly identifier: string;
  readonly description: string;
  readonly parameters?: RuntimeValue;
  readonly output_schema?: RuntimeValue;
  readonly prompt_guidelines?: readonly string[];
  readonly namespace?: string;
  readonly usage: string;
}

/** Namespace summary and member tool list returned by `describeIndexedNamespace`. */
export interface NamespaceDescriptionRecord {
  readonly name: string;
  readonly aliases: readonly string[];
  readonly description?: string;
  readonly instructions?: string;
  readonly tools: readonly {
    readonly name: string;
    readonly identifier: string;
    readonly description: string;
  }[];
}

/** Options controlling `searchToolIndex` result limits and namespace filtering. */
export interface ToolSearchOptions {
  readonly limit?: number;
  readonly namespace?: string;
}

/** Result of budget-constrained round-robin tool selection. */
export interface ToolBudgetSelection<T> {
  readonly included: T[];
  readonly omitted: T[];
}

interface TermCounts {
  readonly counts: ReadonlyMap<string, number>;
  readonly length: number;
}

interface MutableToolSearchMatch {
  name: string;
  identifier: string;
  description: string;
  score: number;
  namespace?: string;
}

interface MutableToolDescriptionRecord {
  name: string;
  identifier: string;
  description: string;
  parameters?: RuntimeValue;
  output_schema?: RuntimeValue;
  prompt_guidelines?: readonly string[];
  namespace?: string;
  usage: string;
}

interface NamespaceToolSummary {
  readonly name: string;
  readonly identifier: string;
  readonly description: string;
}

interface MutableNamespaceDescriptionRecord {
  name: string;
  aliases: readonly string[];
  description?: string;
  instructions?: string;
  tools: readonly NamespaceToolSummary[];
}

interface IndexedToolDocument {
  readonly entry: ToolSearchEntry;
  readonly identifier: string;
  readonly nameTerms: ReadonlySet<string>;
  readonly localNameTerms: readonly string[];
  readonly descriptionCounts: ReadonlyMap<string, number>;
  readonly descriptionLength: number;
  readonly schemaCounts: ReadonlyMap<string, number>;
  readonly schemaLength: number;
  readonly namespaceTerms: ReadonlySet<string>;
}

interface IndexedNamespaceGroup {
  readonly name: string;
  readonly aliases: readonly string[];
  readonly description?: string;
  readonly instructions?: string;
  readonly documents: readonly IndexedToolDocument[];
}

/** Immutable pre-indexed tool catalog created by `createToolSearchIndex`. */
export interface ToolSearchIndex {
  readonly size: number;
  readonly documents: readonly IndexedToolDocument[];
  readonly byName: ReadonlyMap<string, IndexedToolDocument>;
  readonly byIdentifier: ReadonlyMap<string, IndexedToolDocument>;
  readonly namespaces: readonly IndexedNamespaceGroup[];
}

function stem(term: string): string {
  if (term.length > 4 && term.endsWith("ies")) return `${term.slice(0, -3)}y`;
  if (term.length > 4 && /(ches|shes|sses|xes|zes)$/.test(term)) return term.slice(0, -2);
  if (term.length > 3 && term.endsWith("s") && !term.endsWith("ss")) return term.slice(0, -1);
  return term;
}

function tokenize(text: string): string[] {
  const normalized = text
    .normalize("NFC")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ");
  const words = /^[a-z0-9 ]*$/.test(normalized)
    ? normalized.split(" ")
    : Array.from(WORD_SEGMENTER.segment(normalized), (segment) =>
        segment.isWordLike ? segment.segment : "",
      );
  return words
    .filter((word) => word.length > 0 && !STOP_WORDS.has(word))
    .map((word) => (/^[a-z0-9]+$/.test(word) ? stem(word) : word));
}

function countTerms(text: string): TermCounts {
  const counts = new Map<string, number>();
  let length = 0;
  for (const term of tokenize(text)) {
    counts.set(term, (counts.get(term) ?? 0) + 1);
    length += 1;
  }
  return { counts, length };
}

function resolveSchemaRef(ref: string, root: RuntimeValue): JsonRecord | undefined {
  if (ref !== "#" && !ref.startsWith("#/")) return undefined;
  let current: RuntimeValue = root;
  const segments = ref === "#" ? [] : ref.slice(2).split("/").filter(Boolean);
  for (const segment of segments) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return undefined;
    }
    const key = decoded.replaceAll("~1", "/").replaceAll("~0", "~");
    if (!isJsonRecord(current) || !Object.hasOwn(current, key)) return undefined;
    current = current[key];
  }
  return isJsonRecord(current) ? current : undefined;
}

function followSchemaRef(schema: RuntimeValue, root: RuntimeValue): JsonRecord | undefined {
  if (!isJsonRecord(schema)) return undefined;
  const seen = new Set<JsonRecord>();
  let current: JsonRecord = schema;
  while (!seen.has(current)) {
    const ref = current.$ref;
    if (!isString(ref)) break;
    const target = resolveSchemaRef(ref, root);
    if (target === undefined) break;
    seen.add(current);
    current = target;
  }
  return current;
}

function pushScalarText(value: RuntimeValue, parts: string[]): void {
  if (isString(value)) {
    parts.push(value);
    return;
  }
  if (isNumber(value) || isBoolean(value)) {
    parts.push(String(value));
  }
}

function extractSchemaText(
  schema: RuntimeValue,
  root: RuntimeValue,
  parts: string[],
  seen: Set<JsonRecord>,
): void {
  if (!isJsonRecord(schema) || seen.has(schema)) return;
  seen.add(schema);
  if (isString(schema.$ref)) {
    const target = resolveSchemaRef(schema.$ref, root);
    if (target !== undefined) extractSchemaText(target, root, parts, seen);
  }
  if (isString(schema.description)) parts.push(schema.description);
  if (Object.hasOwn(schema, "const")) pushScalarText(schema.const, parts);
  if (Array.isArray(schema.enum)) {
    for (const value of schema.enum) pushScalarText(value, parts);
  }
  if (isJsonRecord(schema.properties)) {
    for (const [name, property] of Object.entries(schema.properties)) {
      parts.push(name);
      extractSchemaText(property, root, parts, seen);
    }
  }
  if (Array.isArray(schema.items)) {
    for (const item of schema.items) extractSchemaText(item, root, parts, seen);
  } else {
    extractSchemaText(schema.items, root, parts, seen);
  }
  for (const key of ["anyOf", "oneOf", "allOf"] as const) {
    const variants = schema[key];
    if (Array.isArray(variants)) {
      for (const variant of variants) extractSchemaText(variant, root, parts, seen);
    }
  }
}

function normalizeName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_$]/g, "_");
}

function isExactNameQuery(query: string, name: string): boolean {
  if (query.length === 0) return false;
  const normalized = normalizeName(name);
  return normalized === query || normalized.endsWith(`__${query}`);
}

function matchesNamespaceQuery(namespace: ToolSearchNamespace, query: string): boolean {
  const trimmed = query.trim();
  if (trimmed.length === 0) return false;
  const lower = trimmed.toLowerCase();
  const normalizedId = toCodemodeIdentifier(lower);
  const candidates = [namespace.name, ...(namespace.aliases ?? [])];
  return candidates.some((candidate) => {
    const candidateLower = candidate.trim().toLowerCase();
    return candidateLower === lower || toCodemodeIdentifier(candidateLower) === normalizedId;
  });
}

function buildIndexedDocument(entry: ToolSearchEntry): IndexedToolDocument {
  const descriptionParts: string[] = [entry.description];
  if (entry.summary !== undefined && entry.summary.trim().length > 0) {
    descriptionParts.push(entry.summary);
  }
  if (entry.promptGuidelines !== undefined) {
    for (const guideline of entry.promptGuidelines) {
      if (guideline.trim().length > 0) descriptionParts.push(guideline);
    }
  }
  const descriptionTokens = countTerms(descriptionParts.join(" "));
  const schemaParts: string[] = [];
  extractSchemaText(entry.parameters, entry.parameters, schemaParts, new Set<JsonRecord>());
  const schemaTokens = countTerms(schemaParts.join(" "));
  const namespaceParts: string[] = [];
  if (entry.namespace !== undefined) {
    namespaceParts.push(entry.namespace.name);
    if (entry.namespace.aliases !== undefined) namespaceParts.push(...entry.namespace.aliases);
    if (entry.namespace.description !== undefined) namespaceParts.push(entry.namespace.description);
    if (entry.namespace.instructions !== undefined) {
      namespaceParts.push(entry.namespace.instructions);
    }
  }
  const segments = entry.name.split("__");
  const localSegment = segments[segments.length - 1] ?? entry.name;
  return {
    entry,
    identifier: toCodemodeIdentifier(entry.name),
    nameTerms: new Set(tokenize(entry.name)),
    localNameTerms: [...new Set(tokenize(localSegment))],
    descriptionCounts: descriptionTokens.counts,
    descriptionLength: descriptionTokens.length,
    schemaCounts: schemaTokens.counts,
    schemaLength: schemaTokens.length,
    namespaceTerms: new Set(tokenize(namespaceParts.join(" "))),
  };
}

function formatLiteralList(rendered: readonly string[]): string | undefined {
  if (rendered.length === 0 || rendered.length > MAX_SIGNATURE_LITERALS) return undefined;
  if (rendered.some((value) => value.length > MAX_SIGNATURE_LITERAL_LENGTH)) return undefined;
  return rendered.join("|");
}

function formatPropertyLiterals(property: RuntimeValue, root: RuntimeValue): string | undefined {
  const resolved = followSchemaRef(property, root);
  if (resolved === undefined) return undefined;
  if (Object.hasOwn(resolved, "const")) {
    const serialized = JSON.stringify(resolved.const);
    return serialized === undefined ? undefined : formatLiteralList([serialized]);
  }
  if (Array.isArray(resolved.enum)) {
    const rendered: string[] = [];
    for (const value of resolved.enum) {
      const serialized = JSON.stringify(value);
      if (serialized === undefined) return undefined;
      rendered.push(serialized);
    }
    return formatLiteralList(rendered);
  }
  const variants = Array.isArray(resolved.anyOf)
    ? resolved.anyOf
    : Array.isArray(resolved.oneOf)
      ? resolved.oneOf
      : undefined;
  if (variants === undefined) return undefined;
  const rendered: string[] = [];
  for (const branch of variants) {
    const branchRecord = followSchemaRef(branch, root);
    if (branchRecord === undefined || !Object.hasOwn(branchRecord, "const")) return undefined;
    const serialized = JSON.stringify(branchRecord.const);
    if (serialized === undefined) return undefined;
    rendered.push(serialized);
  }
  return formatLiteralList(rendered);
}

/** Convert a tool name into a valid JavaScript identifier matching Pi 1.7.0 codemode rules. */
export function toCodemodeIdentifier(name: string): string {
  let identifier = "";
  for (const char of name) {
    const valid = identifier === "" ? /^[A-Za-z_$]$/.test(char) : /^[A-Za-z0-9_$]$/.test(char);
    identifier += valid ? char : "_";
  }
  return identifier === "" ? "_" : identifier;
}

/** Format a compact JavaScript call signature using dot access for valid identifiers or bracket access otherwise. */
export function formatToolUsageSignature(name: string, parameters: RuntimeValue): string {
  const access = VALID_IDENTIFIER.test(name) ? `tools.${name}` : `tools[${JSON.stringify(name)}]`;
  const resolved = followSchemaRef(parameters, parameters);
  if (resolved === undefined || !isJsonRecord(resolved.properties)) {
    return `${access}()`;
  }
  const required = new Set<string>(
    Array.isArray(resolved.required)
      ? resolved.required.filter((item): item is string => isString(item))
      : [],
  );
  const entries = Object.entries(resolved.properties).map(([propName, property]) => {
    const literals = formatPropertyLiterals(property, parameters);
    const isRequired = required.has(propName);
    const label = isRequired ? propName : `${propName}?`;
    return {
      required: isRequired,
      text: literals !== undefined ? `${label}:${literals}` : label,
    };
  });
  if (entries.length === 0) return `${access}()`;
  if (entries.length <= MAX_COMPACT_PROPERTIES) {
    return `${access}({ ${entries.map((entry) => entry.text).join(", ")} })`;
  }
  const compact = [...entries.filter((entry) => entry.required).map((entry) => entry.text), "…"];
  return `${access}({ ${compact.join(", ")} })`;
}

/** Build an immutable, stateless BM25 search and description index over tool entries. */
export function createToolSearchIndex(entries: readonly ToolSearchEntry[]): ToolSearchIndex {
  const documents: IndexedToolDocument[] = [];
  const byName = new Map<string, IndexedToolDocument>();
  const byIdentifier = new Map<string, IndexedToolDocument>();
  interface MutableNamespaceGroup {
    readonly name: string;
    readonly aliases: Set<string>;
    description?: string;
    instructions?: string;
    readonly documents: IndexedToolDocument[];
  }
  const namespaceGroups = new Map<string, MutableNamespaceGroup>();
  for (const entry of entries) {
    const doc = buildIndexedDocument(entry);
    documents.push(doc);
    if (!byName.has(entry.name)) byName.set(entry.name, doc);
    if (!byIdentifier.has(doc.identifier)) byIdentifier.set(doc.identifier, doc);
    if (entry.namespace !== undefined) {
      const key = entry.namespace.name.trim().toLowerCase();
      let group = namespaceGroups.get(key);
      if (group === undefined) {
        group = {
          name: entry.namespace.name,
          aliases: new Set<string>(),
          documents: [],
        };
        namespaceGroups.set(key, group);
      }
      if (group.description === undefined && entry.namespace.description !== undefined) {
        group.description = entry.namespace.description;
      }
      if (group.instructions === undefined && entry.namespace.instructions !== undefined) {
        group.instructions = entry.namespace.instructions;
      }
      if (entry.namespace.aliases !== undefined) {
        for (const alias of entry.namespace.aliases) group.aliases.add(alias);
      }
      group.documents.push(doc);
    }
  }
  const namespaces: IndexedNamespaceGroup[] = [];
  interface BuiltNamespaceGroup {
    name: string;
    aliases: readonly string[];
    description?: string;
    instructions?: string;
    documents: readonly IndexedToolDocument[];
  }
  for (const group of namespaceGroups.values()) {
    const built: BuiltNamespaceGroup = {
      name: group.name,
      aliases: [...group.aliases],
      documents: group.documents,
    };
    if (group.description !== undefined) built.description = group.description;
    if (group.instructions !== undefined) built.instructions = group.instructions;
    namespaces.push(built);
  }
  return {
    size: documents.length,
    documents,
    byName,
    byIdentifier,
    namespaces,
  };
}

/** Rank indexed tools for a query using Okapi BM25, field weights, and optional namespace filtering. */
export function searchToolIndex(
  index: ToolSearchIndex,
  query: string,
  options?: ToolSearchOptions,
): ToolSearchMatch[] {
  const limit = options?.limit ?? DEFAULT_SEARCH_LIMIT;
  if (!Number.isFinite(limit) || limit <= 0) return [];
  const queryTerms = new Set(tokenize(query));
  if (queryTerms.size === 0 || index.documents.length === 0) return [];
  const namespaceFilter = options?.namespace;
  let candidates = index.documents;
  if (namespaceFilter !== undefined && namespaceFilter.trim().length > 0) {
    const matchedDocs: IndexedToolDocument[] = [];
    for (const group of index.namespaces) {
      if (matchesNamespaceQuery(group, namespaceFilter)) {
        matchedDocs.push(...group.documents);
      }
    }
    candidates = matchedDocs;
  }
  if (candidates.length === 0) return [];
  let descriptionLengthSum = 0;
  let descriptionDocs = 0;
  let schemaLengthSum = 0;
  let schemaDocs = 0;
  for (const doc of candidates) {
    if (doc.descriptionLength > 0) {
      descriptionLengthSum += doc.descriptionLength;
      descriptionDocs += 1;
    }
    if (doc.schemaLength > 0) {
      schemaLengthSum += doc.schemaLength;
      schemaDocs += 1;
    }
  }
  const averageDescriptionLength = descriptionDocs > 0 ? descriptionLengthSum / descriptionDocs : 1;
  const averageSchemaLength = schemaDocs > 0 ? schemaLengthSum / schemaDocs : 1;
  const idf = new Map<string, number>();
  for (const term of queryTerms) {
    let frequency = 0;
    for (const doc of candidates) {
      if (
        doc.nameTerms.has(term) ||
        doc.descriptionCounts.has(term) ||
        doc.schemaCounts.has(term) ||
        doc.namespaceTerms.has(term)
      ) {
        frequency += 1;
      }
    }
    idf.set(term, Math.log(1 + (candidates.length - frequency + 0.5) / (frequency + 0.5)));
  }
  let fullNameBonus = 0;
  for (const value of idf.values()) fullNameBonus += value;
  const exactQuery = normalizeName(query);
  const matches: Array<{
    doc: IndexedToolDocument;
    score: number;
    covered: number;
    exact: boolean;
  }> = [];
  for (const doc of candidates) {
    const descriptionNorm =
      BM25_K1 * (1 - BM25_B + (BM25_B * doc.descriptionLength) / averageDescriptionLength);
    const schemaNorm = BM25_K1 * (1 - BM25_B + (BM25_B * doc.schemaLength) / averageSchemaLength);
    let score = 0;
    let covered = 0;
    for (const term of queryTerms) {
      const descriptionCount = doc.descriptionCounts.get(term) ?? 0;
      const schemaCount = doc.schemaCounts.get(term) ?? 0;
      const descriptionScore =
        descriptionCount > 0
          ? (DESCRIPTION_WEIGHT * descriptionCount * (BM25_K1 + 1)) /
            (descriptionCount + descriptionNorm)
          : 0;
      const schemaScore =
        schemaCount > 0
          ? (SCHEMA_WEIGHT * schemaCount * (BM25_K1 + 1)) / (schemaCount + schemaNorm)
          : 0;
      const nameScore =
        (doc.nameTerms.has(term) ? NAME_WEIGHT : 0) +
        (doc.localNameTerms.includes(term) ? LOCAL_NAME_WEIGHT : 0);
      const namespaceScore = doc.namespaceTerms.has(term) ? NAMESPACE_WEIGHT : 0;
      const weight = nameScore + descriptionScore + schemaScore + namespaceScore;
      if (weight > 0) covered += 1;
      score += (idf.get(term) ?? 0) * weight;
    }
    if (score === 0) continue;
    if (doc.localNameTerms.length > 0 && doc.localNameTerms.every((term) => queryTerms.has(term))) {
      score += fullNameBonus;
    }
    matches.push({
      doc,
      score,
      covered,
      exact: isExactNameQuery(exactQuery, doc.entry.name),
    });
  }
  matches.sort(
    (left, right) =>
      Number(right.exact) - Number(left.exact) ||
      right.covered - left.covered ||
      right.score - left.score ||
      left.doc.entry.name.localeCompare(right.doc.entry.name),
  );
  return matches.slice(0, Math.floor(limit)).map(({ doc, score }) => {
    const result: MutableToolSearchMatch = {
      name: doc.entry.name,
      identifier: doc.identifier,
      description: doc.entry.description,
      score,
    };
    if (doc.entry.namespace !== undefined) result.namespace = doc.entry.namespace.name;
    return result;
  });
}

/** Look up a tool description record by exact tool name or codemode identifier. */
export function describeIndexedTool(
  index: ToolSearchIndex,
  name: string,
): ToolDescriptionRecord | undefined {
  const doc = index.byName.get(name) ?? index.byIdentifier.get(name);
  if (doc === undefined) return undefined;
  const { entry } = doc;
  const record: MutableToolDescriptionRecord = {
    name: entry.name,
    identifier: doc.identifier,
    description: entry.description,
    usage: formatToolUsageSignature(entry.name, entry.parameters),
  };
  if (entry.parameters !== undefined) record.parameters = entry.parameters;
  if (entry.outputSchema !== undefined) record.output_schema = entry.outputSchema;
  if (entry.promptGuidelines !== undefined && entry.promptGuidelines.length > 0) {
    record.prompt_guidelines = [...entry.promptGuidelines];
  }
  if (entry.namespace !== undefined) record.namespace = entry.namespace.name;
  return record;
}

/** Look up a namespace and its member tools by namespace name or alias (case-insensitive). */
export function describeIndexedNamespace(
  index: ToolSearchIndex,
  name: string,
): NamespaceDescriptionRecord | undefined {
  const group = index.namespaces.find((candidate) => matchesNamespaceQuery(candidate, name));
  if (group === undefined) return undefined;
  const tools: NamespaceToolSummary[] = group.documents.map((doc) => ({
    name: doc.entry.name,
    identifier: doc.identifier,
    description: doc.entry.description,
  }));
  const record: MutableNamespaceDescriptionRecord = {
    name: group.name,
    aliases: [...group.aliases],
    tools,
  };
  if (group.description !== undefined) record.description = group.description;
  if (group.instructions !== undefined) record.instructions = group.instructions;
  return record;
}

/** Select tools within a token budget using deterministic round-robin fairness across namespaces. */
export function selectToolsWithinBudget<
  T extends { readonly name: string; readonly namespace?: ToolSearchNamespace },
>(
  tools: readonly T[],
  renderEntry: (tool: T) => string,
  tokenBudget: number,
): ToolBudgetSelection<T> {
  if (tools.length === 0) return { included: [], omitted: [] };
  if (Number.isNaN(tokenBudget) || tokenBudget <= 0) {
    return { included: [], omitted: [...tools] };
  }
  interface BudgetItem {
    readonly index: number;
    readonly tool: T;
    readonly cost: number;
  }
  const groups = new Map<
    string,
    { readonly key: string | undefined; readonly items: BudgetItem[] }
  >();
  for (let index = 0; index < tools.length; index += 1) {
    const tool = tools[index];
    if (tool === undefined) continue;
    const key = tool.namespace?.name;
    const mapKey = key === undefined ? "" : `ns:${key}`;
    let group = groups.get(mapKey);
    if (group === undefined) {
      group = { key, items: [] };
      groups.set(mapKey, group);
    }
    const rendered = renderEntry(tool);
    const cost = Math.ceil(rendered.length / CHARS_PER_TOKEN);
    group.items.push({ index, tool, cost });
  }
  const orderedGroups = [...groups.values()].sort((left, right) => {
    if (left.key === undefined && right.key === undefined) return 0;
    if (left.key === undefined) return -1;
    if (right.key === undefined) return 1;
    return left.key.localeCompare(right.key);
  });
  let activeQueues = orderedGroups
    .map((group) =>
      [...group.items].sort(
        (left, right) => left.cost - right.cost || left.tool.name.localeCompare(right.tool.name),
      ),
    )
    .filter((queue) => queue.length > 0);
  let remaining = tokenBudget;
  const included: T[] = [];
  const selectedIndices = new Set<number>();
  while (activeQueues.length > 0) {
    const nextActive: BudgetItem[][] = [];
    for (const queue of activeQueues) {
      const next = queue[0];
      if (next === undefined || next.cost > remaining) continue;
      remaining -= next.cost;
      included.push(next.tool);
      selectedIndices.add(next.index);
      queue.shift();
      if (queue.length > 0) nextActive.push(queue);
    }
    activeQueues = nextActive;
  }
  const omitted = tools.filter((_tool, index) => !selectedIndices.has(index));
  return { included, omitted };
}
