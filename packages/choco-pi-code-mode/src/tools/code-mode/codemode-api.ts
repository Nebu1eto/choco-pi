import {
  searchToolIndex,
  toCodemodeIdentifier,
  type ToolSearchIndex,
  type ToolSearchNamespace,
} from "@choco-pi/shared/tool-search-index";
import {
  isBoundaryArray,
  isJsonObject,
  type BoundaryValue,
  type JsonObject,
} from "../../adapter/runtime-values.ts";
import { isFiniteNumber, isString } from "../../value-guards.ts";
import { stringifyJson } from "../boundary.ts";

export interface ApiTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: JsonObject | undefined;
  readonly outputSchema?: BoundaryValue;
  readonly usage?: string | undefined;
  readonly namespace?: ToolSearchNamespace | undefined;
}

export interface ApiCatalog {
  readonly tools: readonly ApiTool[];
  readonly namespaces: readonly ToolSearchNamespace[];
  readonly index: ToolSearchIndex;
}

type SignatureDetail = "full" | "summary" | "hit";
type TypeDetail = "full" | "summary";
type NoteMode = "whole" | "short" | "none";

interface NamedType {
  readonly schema: JsonObject;
  readonly notes: NoteMode;
  readonly text: string;
}

interface RenderContext {
  readonly root: BoundaryValue;
  readonly resolving: Set<string>;
  expansions: number;
  readonly notes: NoteMode;
  readonly depthLimit: number;
}

const API_SEARCH_LIMIT = 6;
const FULL_SEARCH_HITS = 2;
const NAMESPACE_BUDGET = 6000;
const INSTRUCTIONS_CHARS = 400;
const HIT_DESCRIPTION_CHARS = 600;
const MAX_NAME_MATCHES = 5;
const NOTE_CHARS = 120;
const OUTLINE_DEPTH = 2;
const MAX_REF_EXPANSIONS = 32;
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const PRIMITIVE_TYPES: ReadonlyMap<string, string> = new Map([
  ["string", "string"],
  ["number", "number"],
  ["integer", "number"],
  ["boolean", "boolean"],
  ["null", "null"],
]);
const USAGE_HINT =
  "// api() takes tool and namespace names, { query, namespace?, limit? } and { namespace }";

export function answerApi(catalog: ApiCatalog, args: readonly BoundaryValue[]): string {
  const answer = new ApiAnswer(catalog);
  const flattened = args.flatMap((arg) => (isBoundaryArray(arg) ? [...arg] : [arg]));
  if (flattened.length === 0) return USAGE_HINT;
  for (const arg of flattened) {
    if (isJsonObject(arg)) answer.request(arg);
    else answer.name(argumentText(arg));
  }
  return answer.text();
}

function argumentText(arg: BoundaryValue): string {
  return isString(arg) ? arg : (stringifyJson(arg) ?? "");
}

class ApiAnswer {
  private readonly catalog: ApiCatalog;
  private readonly blocks: string[] = [];
  private readonly headers = new Set<string>();
  private readonly types = new TypeWriter();

  constructor(catalog: ApiCatalog) {
    this.catalog = catalog;
  }

  request(arg: JsonObject): void {
    const query = isString(arg.query) ? arg.query.trim() : "";
    const namespace = isString(arg.namespace) ? arg.namespace : undefined;
    const limit =
      isFiniteNumber(arg.limit) && arg.limit > 0 ? Math.ceil(arg.limit) : API_SEARCH_LIMIT;
    if (query !== "") this.search(query, namespace, limit);
    else if (namespace !== undefined) this.namespace(namespace);
    else this.blocks.push(USAGE_HINT);
  }

  name(name: string): void {
    const namespaces = findNamespaces(this.catalog, name);
    if (namespaces.length > 0) {
      for (const namespace of namespaces) this.namespaceView(namespace);
      return;
    }
    const tools = findTools(this.catalog, name);
    if (tools.length > 0) {
      this.toolsView(tools);
      return;
    }
    this.blocks.push(`// no namespace or tool named ${JSON.stringify(name)}; searching instead`);
    this.search(name, undefined, API_SEARCH_LIMIT);
  }

  text(): string {
    return [...this.types.declarations(), ...this.blocks].join("\n\n");
  }

  private namespace(name: string): void {
    const namespaces = findNamespaces(this.catalog, name);
    if (namespaces.length === 0) this.blocks.push(`// no namespace named ${JSON.stringify(name)}`);
    for (const namespace of namespaces) this.namespaceView(namespace);
  }

  private namespaceView(namespace: ToolSearchNamespace): void {
    if (this.fitting(namespace, "full") || this.fitting(namespace, "summary")) return;
    const tools = toolsOf(this.catalog, namespace);
    const prefix = `${namespace.name}__`;
    const names = tools.map((tool) =>
      tool.name.startsWith(prefix) ? tool.name.slice(prefix.length) : tool.name,
    );
    const called = tools.every((tool) => tool.name.startsWith(prefix))
      ? `, called as tools.${toCodemodeIdentifier(prefix)}<name>(args)`
      : "";
    const examples = names.slice(0, 2).map((name) => JSON.stringify(name));
    this.blocks.push(
      [
        this.header(namespace.name),
        `// ${tools.length} tools${called}. Signatures, several names at once: api(${examples.join(", ")}); search: api({ query: "what you want to do", namespace: ${JSON.stringify(namespace.name)} }).`,
        names.join(", "),
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }

  private fitting(namespace: ToolSearchNamespace, detail: TypeDetail): boolean {
    const types = this.types.fork();
    const shown = this.headers.has(namespace.name);
    const signatures = toolsOf(this.catalog, namespace).map((tool) =>
      signature(tool, detail, types),
    );
    const text = [this.header(namespace.name), ...signatures].filter(Boolean).join("\n");
    if (text.length > NAMESPACE_BUDGET) {
      if (!shown) this.headers.delete(namespace.name);
      return false;
    }
    this.types.adopt(types);
    this.blocks.push(text);
    return true;
  }

  private toolsView(tools: readonly ApiTool[]): void {
    this.blocks.push(
      tools
        .map((tool) =>
          [this.header(tool.namespace?.name), signature(tool, "full", this.types)]
            .filter(Boolean)
            .join("\n"),
        )
        .join("\n"),
    );
  }

  private search(query: string, namespace: string | undefined, limit: number): void {
    const within = namespace === undefined ? undefined : findNamespaces(this.catalog, namespace);
    if (within !== undefined && namespace !== undefined) {
      if (within.length === 0) {
        this.blocks.push(`// no namespace named ${JSON.stringify(namespace)}`);
        return;
      }
      if (this.fitsWhole(within)) {
        for (const candidate of within) this.fitting(candidate, "full");
        return;
      }
    }
    const where = namespace === undefined ? "" : ` in ${namespace}`;
    const found = searchCatalog(this.catalog, query, limit, within);
    if (found.length === 0) {
      this.blocks.push(`// nothing matches ${JSON.stringify(query)}${where}`);
      return;
    }
    this.blocks.push(this.hits(query, where, found));
  }

  private fitsWhole(namespaces: readonly ToolSearchNamespace[]): boolean {
    const probe = new ApiAnswer(this.catalog);
    return namespaces.every((candidate) => probe.fitting(candidate, "full"));
  }

  private hits(query: string, where: string, found: readonly ApiTool[]): string {
    const lines = [`// best matches for ${JSON.stringify(query)}${where}`];
    for (const [index, tool] of found.entries()) {
      if (index >= FULL_SEARCH_HITS) {
        lines.push(brief(tool));
        continue;
      }
      const header = this.header(tool.namespace?.name);
      if (header !== "") lines.push(header);
      lines.push(signature(tool, "hit", this.types));
    }
    if (found.length > FULL_SEARCH_HITS) lines.push('// full signatures: api("<name>")');
    return lines.join("\n");
  }

  private header(name: string | undefined): string {
    if (name === undefined || this.headers.has(name)) return "";
    this.headers.add(name);
    const instructions = this.catalog.namespaces.find(
      (namespace) => namespace.name === name,
    )?.instructions;
    const text = instructions?.replace(/\s+/g, " ").trim() ?? "";
    if (text === "") return `// ${name}`;
    if (text.length > INSTRUCTIONS_CHARS)
      return `// ${name} (instructions: describeNamespace(${JSON.stringify(name)}))`;
    return `// ${name}\n// ${comment(text)}`;
  }
}

function looseName(name: string): string {
  return toCodemodeIdentifier(name.trim().replace(/[./]/g, "__"))
    .toLowerCase()
    .replace(/^mcp__/, "");
}

function findNamespaces(catalog: ApiCatalog, name: string): ToolSearchNamespace[] {
  const wanted = looseName(name);
  return catalog.namespaces.filter((namespace) =>
    [namespace.name, ...(namespace.aliases ?? [])].some((alias) => looseName(alias) === wanted),
  );
}

function findTools(catalog: ApiCatalog, name: string): ApiTool[] {
  const wanted = looseName(name);
  const named = catalog.tools.filter((tool) => looseName(tool.name) === wanted);
  if (named.length > 0) return named;
  const prefixed = catalog.tools.filter(
    (tool) =>
      tool.namespace !== undefined &&
      wanted === `${looseName(tool.namespace.name)}__${looseName(tool.name)}`,
  );
  if (prefixed.length > 0) return prefixed;
  return catalog.tools
    .filter((tool) => looseName(tool.name).endsWith(`__${wanted}`))
    .slice(0, MAX_NAME_MATCHES);
}

function toolsOf(catalog: ApiCatalog, namespace: ToolSearchNamespace): ApiTool[] {
  return catalog.tools.filter((tool) => tool.namespace?.name === namespace.name);
}

function searchCatalog(
  catalog: ApiCatalog,
  query: string,
  limit: number,
  within: readonly ToolSearchNamespace[] | undefined,
): ApiTool[] {
  const byName = new Map(catalog.tools.map((tool) => [tool.name, tool]));
  const scopes = within === undefined ? [undefined] : within.map((namespace) => namespace.name);
  const names = scopes.flatMap((scope) =>
    searchToolIndex(
      catalog.index,
      query,
      scope === undefined ? { limit } : { limit, namespace: scope },
    ).map((match) => match.name),
  );
  return [...new Set(names)].slice(0, limit).flatMap((name) => {
    const tool = byName.get(name);
    return tool === undefined ? [] : [tool];
  });
}

function signature(tool: ApiTool, detail: SignatureDetail, types: TypeWriter): string {
  const description = tool.description.trim();
  const first = firstSentence(description);
  const whole =
    detail === "full" || (detail === "hit" && description.length <= HIT_DESCRIPTION_CHARS);
  const lines = whole
    ? description.split(/\r?\n/)
    : [first.length < description.length ? `${first} …` : first];
  const comments = lines.filter((line) => line.trim() !== "").map((line) => `// ${comment(line)}`);
  return [...comments, callLine(tool, detail === "full" ? "full" : "summary", types)].join("\n");
}

function callLine(tool: ApiTool, detail: TypeDetail, types: TypeWriter): string {
  const access = IDENTIFIER.test(tool.name)
    ? `tools.${tool.name}`
    : `tools[${JSON.stringify(tool.name)}]`;
  if (tool.inputSchema === undefined) {
    const usage = tool.usage?.trim() ?? "";
    return usage === "" ? `${access}(input?: unknown): Promise<unknown>;` : usage;
  }
  const input = types.render(tool.inputSchema, detail, "input");
  const output =
    tool.outputSchema === undefined ? "unknown" : types.render(tool.outputSchema, detail, "output");
  return `${access}(args: ${input}): Promise<${output}>;`;
}

function brief(tool: ApiTool): string {
  const schema = tool.inputSchema;
  const required = new Set(
    schema !== undefined && isBoundaryArray(schema.required)
      ? schema.required.filter(isString)
      : [],
  );
  const properties =
    schema !== undefined && isJsonObject(schema.properties) ? Object.keys(schema.properties) : [];
  const params = properties.map((name) => (required.has(name) ? name : `${name}?`));
  return `${toCodemodeIdentifier(tool.name)}(${params.join(", ")}) — ${firstSentence(tool.description.trim())}`;
}

function firstSentence(text: string): string {
  return (/^(?:[^.\n]|\.(?=\S))*\.?/.exec(text)?.[0] ?? text).trim();
}

function comment(text: string): string {
  return text.replaceAll("*/", "*\\/");
}

function noteMode(detail: TypeDetail, role: "input" | "output"): NoteMode {
  if (detail === "full") return "whole";
  return role === "input" ? "short" : "none";
}

function variantsOf(schema: JsonObject): readonly BoundaryValue[] | undefined {
  if (isBoundaryArray(schema.anyOf)) return schema.anyOf;
  return isBoundaryArray(schema.oneOf) ? schema.oneOf : undefined;
}

class TypeWriter {
  private named = new Map<string, NamedType>();

  fork(): TypeWriter {
    const copy = new TypeWriter();
    copy.named = new Map(this.named);
    return copy;
  }

  adopt(other: TypeWriter): void {
    this.named = other.named;
  }

  declarations(): string[] {
    return [...this.named].map(([name, entry]) => `type ${name} = ${entry.text};`);
  }

  render(schema: BoundaryValue, detail: TypeDetail, role: "input" | "output"): string {
    const context: RenderContext = {
      root: schema,
      resolving: new Set(),
      expansions: 0,
      notes: noteMode(detail, role),
      depthLimit:
        role === "output" && detail === "summary" ? OUTLINE_DEPTH : Number.POSITIVE_INFINITY,
    };
    return this.type(schema, 0, context);
  }

  private type(schema: BoundaryValue, depth: number, context: RenderContext): string {
    if (schema === true || schema === undefined) return "unknown";
    if (schema === false) return "never";
    if (!isJsonObject(schema)) return "unknown";
    if (isString(schema.$ref)) return this.reference(schema.$ref, depth, context);
    if ("const" in schema) return stringifyJson(schema.const) ?? "unknown";
    if (isBoundaryArray(schema.enum))
      return union(schema.enum.map((value) => stringifyJson(value) ?? "unknown"));
    const variants = variantsOf(schema);
    if (variants !== undefined)
      return union(variants.map((variant) => this.type(variant, depth, context)));
    if (isBoundaryArray(schema.allOf)) return this.intersection(schema.allOf, depth, context);
    return this.typed(schema, depth, context);
  }

  private typed(schema: JsonObject, depth: number, context: RenderContext): string {
    const type = schema.type;
    if (isBoundaryArray(type))
      return union(type.map((entry) => this.type({ ...schema, type: entry }, depth, context)));
    if (type === undefined) return this.untyped(schema, depth, context);
    if (type === "array") return this.array(schema, depth, context);
    if (type === "object") return this.object(schema, depth, context);
    return (isString(type) ? PRIMITIVE_TYPES.get(type) : undefined) ?? "unknown";
  }

  private untyped(schema: JsonObject, depth: number, context: RenderContext): string {
    if (isJsonObject(schema.properties) || "additionalProperties" in schema)
      return this.object(schema, depth, context);
    return "items" in schema ? this.array(schema, depth, context) : "unknown";
  }

  private array(schema: JsonObject, depth: number, context: RenderContext): string {
    const item = this.type(
      isBoundaryArray(schema.items) ? undefined : schema.items,
      depth,
      context,
    );
    return isCompound(item) ? `(${item})[]` : `${item}[]`;
  }

  private intersection(
    parts: readonly BoundaryValue[],
    depth: number,
    context: RenderContext,
  ): string {
    const rendered = parts
      .map((part) => this.type(part, depth, context))
      .filter((part) => part !== "unknown");
    if (rendered.length === 0) return "unknown";
    return rendered.map((part) => (part.includes(" | ") ? `(${part})` : part)).join(" & ");
  }

  private reference(ref: string, depth: number, context: RenderContext): string {
    if (context.resolving.has(ref) || context.expansions >= MAX_REF_EXPANSIONS) return "unknown";
    const target = resolveSchemaRef(ref, context.root);
    if (target === undefined) return "unknown";
    context.expansions += 1;
    context.resolving.add(ref);
    try {
      return this.type(target, depth, context);
    } finally {
      context.resolving.delete(ref);
    }
  }

  private object(schema: JsonObject, depth: number, context: RenderContext): string {
    const properties = isJsonObject(schema.properties) ? Object.entries(schema.properties) : [];
    if (properties.length === 0) return this.emptyObject(schema, depth, context);
    if (depth >= context.depthLimit) return "{…}";
    const title = declarableTitle(schema, depth, context);
    const declared = title === undefined ? undefined : this.named.get(title);
    if (title !== undefined && declared?.schema === schema && declared.notes === context.notes)
      return title;
    const required = new Set(
      isBoundaryArray(schema.required) ? schema.required.filter(isString) : [],
    );
    const members = properties.map(([name, property]) => {
      const key = IDENTIFIER.test(name) ? name : JSON.stringify(name);
      const optional = required.has(name) ? "" : "?";
      return `${key}${optional}: ${this.type(property, depth + 1, context)}${note(property, context)}`;
    });
    const text = `{ ${members.join("; ")} }`;
    if (title === undefined || declared !== undefined) return text;
    this.named.set(title, { schema, notes: context.notes, text });
    return title;
  }

  private emptyObject(schema: JsonObject, depth: number, context: RenderContext): string {
    const additional = schema.additionalProperties;
    if (isJsonObject(additional))
      return `Record<string, ${this.type(additional, depth + 1, context)}>`;
    return isJsonObject(schema.properties) && additional !== true ? "{}" : "object";
  }
}

function declarableTitle(
  schema: JsonObject,
  depth: number,
  context: RenderContext,
): string | undefined {
  if (depth === 0 || context.depthLimit !== Number.POSITIVE_INFINITY) return undefined;
  return isString(schema.title) && IDENTIFIER.test(schema.title) ? schema.title : undefined;
}

function resolveSchemaRef(ref: string, root: BoundaryValue): BoundaryValue {
  if (ref !== "#" && !ref.startsWith("#/")) return undefined;
  let current: BoundaryValue = root;
  for (const segment of ref.slice(2).split("/").filter(Boolean)) {
    const key = decodePointerSegment(segment);
    if (key === undefined || !isJsonObject(current) || !(key in current)) return undefined;
    current = current[key];
  }
  if (current === true || current === false) return current;
  return isJsonObject(current) ? current : undefined;
}

function decodePointerSegment(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment).replaceAll("~1", "/").replaceAll("~0", "~");
  } catch {
    return undefined;
  }
}

function note(property: BoundaryValue, context: RenderContext): string {
  if (context.notes === "none" || !isJsonObject(property) || !isString(property.description))
    return "";
  const text = property.description.replace(/\s+/g, " ").trim().replace(/\.$/, "");
  if (text === "") return "";
  const bounded =
    context.notes === "short" && text.length > NOTE_CHARS
      ? `${text.slice(0, NOTE_CHARS - 1).trimEnd()}…`
      : text;
  return ` /* ${comment(bounded)} */`;
}

function skipStringLiteral(type: string, start: number): number {
  let index = start + 1;
  while (index < type.length && type[index] !== '"') index += type[index] === "\\" ? 2 : 1;
  return index;
}

function isCompound(type: string): boolean {
  let depth = 0;
  for (let index = 0; index < type.length; index += 1) {
    const char = type.charAt(index);
    if (char === '"') index = skipStringLiteral(type, index);
    else if ("{([<".includes(char)) depth += 1;
    else if ("})]>".includes(char)) depth -= 1;
    else if (depth === 0 && (char === "|" || char === "&")) return true;
  }
  return false;
}

function union(types: readonly string[]): string {
  const unique = [...new Set(types)];
  if (unique.includes("unknown")) return "unknown";
  return unique.length === 0 ? "never" : unique.join(" | ");
}
