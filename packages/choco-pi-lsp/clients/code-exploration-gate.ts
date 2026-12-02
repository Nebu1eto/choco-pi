import { glob, open } from "node:fs/promises";
import path from "node:path";
import {
  arr,
  bool,
  compile,
  num,
  obj,
  opt,
  str,
  unknown,
  type Static,
} from "@earendil-works/pi-schema";
import { detectFileKind, isCodeKindFile } from "./file-kinds.ts";
import { isObjectRecord, type LspBoundaryValue } from "./runtime-guards.ts";

/** Enforcement level for the semantic-first code exploration gate. */
export type CodeExplorationGateMode = "off" | "warn" | "block";

/** Session facts the gate reads on every decision. */
export interface CodeExplorationGateHost {
  isEnabled(): boolean;
  getTurn(): number;
  getActiveTools(): readonly string[];
  getRegisteredTools(): readonly string[];
  getMode?(): CodeExplorationGateMode;
}

/** One direct or nested tool invocation submitted to the gate. */
export interface CodeExplorationCall {
  readonly toolName: string;
  readonly input: LspBoundaryValue;
  readonly cwd: string;
}

/** Gate decision; `warn` lets the call run and carries an advisory. */
export type CodeExplorationVerdict =
  | { readonly action: "allow" }
  | { readonly action: "block" | "warn"; readonly reason: string };

/** Classified result of a semantic tool invocation. */
export type SemanticOutcome = "success" | "empty" | "failure";

/** Minimal event bus used for the Code Mode nested-tool preflight protocol. */
export interface PreflightEventBus {
  on(channel: string, handler: (data: LspBoundaryValue) => void): () => void;
  emit(channel: string, data: LspBoundaryValue): void;
}

export const CODE_EXPLORATION_GATE_ENV = "CHOCO_PI_CODE_EXPLORATION_GATE";
export const CODE_EXPLORATION_GATE_MARKER = Symbol.for("choco-pi.code-exploration-gate");
const PREFLIGHT_PROTOCOL = "@howaboua/pi-codex-conversion/code-mode-preflight/v1";
export const PREFLIGHT_REQUEST_CHANNEL = `${PREFLIGHT_PROTOCOL}/request`;
export const PREFLIGHT_AVAILABLE_CHANNEL = `${PREFLIGHT_PROTOCOL}/available`;

const MAX_UNGATED_LINES = 150;
const MAX_SLICE_LINES = 80;
const READ_CHUNK_BYTES = 64 * 1024;
const MAX_COUNT_BYTES = 2 * 1024 * 1024;
const MAX_GLOB_MATCHES = 500;
const SEARCH_UNLOCK_TURNS = 1;
const READ_TOOLS = ["ast_grep_outline", "module_report", "read_symbol", "read_enclosing"];
const SEARCH_TOOLS = ["symbol_search", "ast_grep_search"];
const FILE_TOOLS = new Set([...READ_TOOLS, "lsp_navigation"]);
const VENDOR_SEGMENTS = new Set([
  "node_modules",
  "vendor",
  "vendors",
  "third_party",
  "third-party",
]);
const NON_CODE_DIRS = new Set(["docs", "doc", "logs", "log", ".git"]);
const FUNCTION_KEYWORDS = "function\\*?|def|fn|func";
const TYPE_DECLARATION_KEYWORDS =
  "class|interface|type|const|let|var|struct|enum|impl|trait|namespace|module";
const DECLARATION_PATTERN = new RegExp(
  [
    "^\\s*(?:(?:export|default|pub(?:\\([^)]*\\))?|async|static|public|private|protected|abstract|unsafe|extern|declare|readonly)\\s+)*",
    `(?:(?:${FUNCTION_KEYWORDS})\\s+[A-Za-z_$]`,
    `|(?:${TYPE_DECLARATION_KEYWORDS})\\s+[A-Za-z_$][\\w$]*(?:\\s*(?:$|[=:<({;,])|\\s+(?:extends|implements|for|where)\\b)`,
    "|import\\s+(?:[*{\"'(]|type\\b|[\\w$.]+\\s*(?:$|,|from\\b|as\\b))",
    "|from\\s+(?:[\"']|[\\w.]+\\s+import\\b))",
  ].join(""),
);
const DECLARATION_NAME = new RegExp(
  `(?:${FUNCTION_KEYWORDS}|${TYPE_DECLARATION_KEYWORDS})\\s+([A-Za-z_$][\\w$]*)`,
);
const DUMP_COMMANDS = new Set(["cat", "head", "tail", "less", "more", "nl", "bat", "sed"]);
const SEARCH_COMMANDS = new Set(["rg", "grep", "egrep", "fgrep", "ag", "ack"]);
const CODE_TYPES = new Set([
  "ts",
  "typescript",
  "tsx",
  "js",
  "javascript",
  "jsx",
  "py",
  "python",
  "rust",
  "rs",
  "go",
  "java",
  "c",
  "cpp",
  "cxx",
  "cs",
  "csharp",
  "rb",
  "ruby",
  "kotlin",
  "swift",
  "php",
  "lua",
  "sh",
  "shell",
  "zig",
  "dart",
  "elixir",
  "haskell",
  "scala",
  "ocaml",
]);
const TYPE_LANGS = new Map([
  ["ts", "typescript"],
  ["typescript", "typescript"],
  ["tsx", "tsx"],
  ["js", "javascript"],
  ["javascript", "javascript"],
  ["jsx", "javascript"],
  ["py", "python"],
  ["python", "python"],
  ["rust", "rust"],
  ["rs", "rust"],
  ["go", "go"],
  ["java", "java"],
  ["c", "c"],
  ["cpp", "cpp"],
]);
const RG_VALUE_FLAGS = new Set([
  "-e",
  "--regexp",
  "-f",
  "--file",
  "-g",
  "--glob",
  "--iglob",
  "-t",
  "--type",
  "-T",
  "--type-not",
  "-A",
  "-B",
  "-C",
  "--after-context",
  "--before-context",
  "--context",
  "-m",
  "--max-count",
  "-j",
  "--threads",
  "-M",
  "--max-columns",
  "-E",
  "--encoding",
  "-d",
  "--max-depth",
  "--type-add",
  "--sort",
  "--sortr",
  "--color",
  "--colors",
  "--include",
  "--exclude",
  "-D",
]);

interface ShellSegment {
  readonly tokens: string[];
  readonly piped: boolean;
}

interface ReadRequest {
  readonly filePath: string;
  readonly root: string;
  readonly cwd: string;
  readonly sliceLines: number | undefined;
}

interface SearchRequest {
  readonly pattern: string;
  readonly root: string;
  readonly cwd: string;
  readonly targets: readonly string[];
  readonly globs: readonly string[];
  readonly types: readonly string[];
  readonly fixed: boolean;
}

/** Code Mode preflight verdict: a block with a reason, or undefined to allow. */
export type CodeExplorationPreflightResult = { block: true; reason: string } | undefined;

/** Code Mode nested-tool preflight callback registered with the broker. */
export type CodeExplorationPreflight = (
  call: CodeExplorationCall,
) => Promise<CodeExplorationPreflightResult>;

interface PreflightBroker {
  isActive(): boolean;
  register(preflight: CodeExplorationPreflight): () => void;
}

interface HeadTailSlice {
  readonly files: string[];
  readonly count: number;
}

interface LineCount {
  readonly lines: number;
  readonly exact: boolean;
}

interface Redirections {
  readonly args: string[];
  readonly inputs: string[];
}

const ToolInputSchema = obj(
  {
    path: opt(str()),
    file_path: opt(str()),
    paths: opt(arr(str())),
    offset: opt(num()),
    limit: opt(num()),
    pattern: opt(str()),
    glob: opt(str()),
    literal: opt(bool()),
    command: opt(str()),
    cmd: opt(str()),
    workdir: opt(str()),
    cwd: opt(str()),
  },
  { open: true },
);
type ToolInput = Static<typeof ToolInputSchema>;
const isToolInput = compile(ToolInputSchema).check;
const isSemanticResult = compile(
  obj(
    {
      isError: opt(bool()),
      content: opt(arr(obj({ text: opt(str()) }, { open: true }))),
      details: opt(unknown()),
    },
    { open: true },
  ),
).check;
const isOutlineResult = compile(
  obj(
    { outline: arr(obj({ path: str(), items: arr(unknown()) }, { open: true })) },
    { open: true },
  ),
).check;
const isExecContext = compile(obj({ cwd: opt(str()) }, { open: true })).check;

function parseToolInput(value: LspBoundaryValue): ToolInput {
  return isToolInput(value) ? value : {};
}

function present(value: string | undefined): string | undefined {
  return value?.trim() ? value : undefined;
}

export function resolveCodeExplorationGateMode(
  env: NodeJS.ProcessEnv = process.env,
): CodeExplorationGateMode {
  const value = env[CODE_EXPLORATION_GATE_ENV]?.trim().toLowerCase();
  return value === "off" || value === "warn" ? value : "block";
}

function workspaceRelative(filePath: string, cwd: string): string | undefined {
  const relative = path.relative(path.resolve(cwd), filePath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
  if (relative.split(path.sep).some((segment) => VENDOR_SEGMENTS.has(segment))) return undefined;
  return relative;
}

function hasGlobSyntax(value: string): boolean {
  return /[*?[\]{}]/.test(value);
}

function isCodePattern(pattern: string): boolean {
  return /\w/.test(pattern) && /^[\w$.:#<>()[\]{}|\\^*+?!&,=-]+$/.test(pattern);
}

function codeSearchToken(pattern: string, fixed: boolean): string | undefined {
  if (/\s/.test(pattern))
    return DECLARATION_PATTERN.test(pattern)
      ? (DECLARATION_NAME.exec(pattern)?.[1] ?? pattern.trim())
      : undefined;
  if (!isCodePattern(pattern) || (fixed && !/^[\w$]+$/.test(pattern))) return undefined;
  return pattern;
}

function stripAtPrefix(filePath: string): string {
  return filePath.startsWith("@") ? filePath.slice(1) : filePath;
}

async function countLines(filePath: string): Promise<LineCount | undefined> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(filePath, "r");
    const buffer = Buffer.alloc(READ_CHUNK_BYTES);
    let lines = 0;
    let last = 10;
    for (let position = 0; ; position += READ_CHUNK_BYTES) {
      const { bytesRead } = await handle.read(buffer, 0, READ_CHUNK_BYTES, position);
      for (let index = 0; index < bytesRead; index += 1) if (buffer[index] === 10) lines += 1;
      if (bytesRead > 0) last = buffer[bytesRead - 1] ?? 10;
      if (bytesRead < READ_CHUNK_BYTES)
        return { lines: last === 10 ? lines : lines + 1, exact: true };
      if (lines > MAX_UNGATED_LINES || position + bytesRead >= MAX_COUNT_BYTES)
        return { lines, exact: false };
    }
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export function splitShellSegments(command: string): ShellSegment[] {
  const segments: ShellSegment[] = [];
  let tokens: string[] = [];
  let token = "";
  let quoted = false;
  let piped = false;
  let quote: string | undefined;
  const heredocs: Array<{ delimiter: string; strip: boolean }> = [];
  const endToken = (): void => {
    if (token || quoted) tokens.push(token);
    token = "";
    quoted = false;
  };
  const endSegment = (nextPiped: boolean): void => {
    endToken();
    if (tokens.length) segments.push({ tokens, piped });
    tokens = [];
    piped = nextPiped;
  };
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index] ?? "";
    if (quote) {
      if (char === quote) quote = undefined;
      else if (char === "\\" && quote === '"' && index + 1 < command.length) {
        index += 1;
        token += command[index] ?? "";
      } else token += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      quoted = true;
    } else if (char === "<" && command[index + 1] === "<" && command[index + 2] !== "<") {
      const heredoc = /^<<(-?)\s*(['"]?)([\w.-]+)\2/.exec(command.slice(index));
      if (heredoc) {
        endToken();
        heredocs.push({ delimiter: heredoc[3] ?? "", strip: heredoc[1] === "-" });
        index += heredoc[0].length - 1;
      } else token += char;
    } else if (char === "\\" && index + 1 < command.length) {
      index += 1;
      if (command[index] !== "\n") token += command[index] ?? "";
    } else if (char === "|") {
      const double = command[index + 1] === "|";
      if (double) index += 1;
      endSegment(!double);
    } else if (char === ";" || char === "&" || char === "\n" || char === "(" || char === ")") {
      endSegment(false);
      if (char === "\n") index = skipHeredocBodies(command, index + 1, heredocs.splice(0)) - 1;
    } else if (/\s/.test(char)) endToken();
    else token += char;
  }
  endSegment(false);
  return segments;
}

function skipHeredocBodies(
  command: string,
  start: number,
  heredocs: ReadonlyArray<{ delimiter: string; strip: boolean }>,
): number {
  let cursor = start;
  for (const { delimiter, strip } of heredocs) {
    while (cursor < command.length) {
      const end = command.indexOf("\n", cursor);
      const lineEnd = end === -1 ? command.length : end;
      const line = command.slice(cursor, lineEnd);
      cursor = lineEnd + 1;
      if ((strip ? line.replace(/^\t+/, "") : line) === delimiter) break;
    }
  }
  return Math.min(cursor, command.length);
}

function splitRedirections(tokens: readonly string[]): Redirections {
  const args: string[] = [];
  const inputs: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] ?? "";
    const input = /^\d*<(?![<>&])(.*)$/s.exec(token);
    if (input) {
      const inline = input[1] ?? "";
      const target = inline || tokens[index + 1];
      if (!inline) index += 1;
      if (target) inputs.push(target);
    } else if (/^(?:\d*|&)(?:>>?|<<<|<)$/.test(token)) index += 1;
    else if (!/^(?:\d*|&)(?:>>?|<)/.test(token)) args.push(token);
  }
  return { args, inputs };
}

function headTailCount(args: readonly string[]): HeadTailSlice {
  const files: string[] = [];
  let count = 10;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    const inline =
      /^-[nc]([+-]?\d+)$/.exec(arg) ??
      /^-(\d+)$/.exec(arg) ??
      /^--(?:lines|bytes)=([+-]?\d+)$/.exec(arg);
    if (inline) {
      const value = inline[1] ?? "";
      count =
        arg.startsWith("-c") || arg.startsWith("--bytes") || /^[+-]/.test(value)
          ? Infinity
          : Number(value);
    } else if (arg === "-n" || arg === "-c" || arg === "--lines" || arg === "--bytes") {
      const value = args[index + 1] ?? "";
      count = arg === "-c" || arg === "--bytes" || /^[+-]/.test(value) ? Infinity : Number(value);
      index += 1;
    } else if (!arg.startsWith("-")) files.push(arg);
  }
  return { files, count: Number.isFinite(count) ? count : Infinity };
}

function dumpRequests(
  name: string,
  args: readonly string[],
  inputs: readonly string[],
  root: string,
  cwd: string,
): ReadRequest[] {
  const files = (operands: readonly string[]): readonly string[] =>
    operands.length ? operands : inputs;
  if (name === "head" || name === "tail") {
    const slice = headTailCount(args);
    return files(slice.files).map((file) => ({
      filePath: file,
      root,
      cwd,
      sliceLines: slice.count,
    }));
  }
  if (name === "sed") {
    const inPlace = args.some(
      (arg) => arg === "--in-place" || arg.startsWith("--in-place=") || /^-[A-Za-z]*i/.test(arg),
    );
    if (inPlace) return [];
    const quiet = args.some(
      (arg) => arg === "--quiet" || arg === "--silent" || /^-[A-Za-z]*n[A-Za-z]*$/.test(arg),
    );
    const operands = args.filter((arg) => !arg.startsWith("-"));
    const range = /^(\d+)(?:,(\d+))?p$/.exec(operands[0] ?? "");
    const sliceLines =
      quiet && range ? Number(range[2] ?? range[1]) - Number(range[1]) + 1 : undefined;
    return files(operands.slice(1)).map((file) => ({ filePath: file, root, cwd, sliceLines }));
  }
  return files(args.filter((arg) => !arg.startsWith("-"))).map((file) => ({
    filePath: file,
    root,
    cwd,
    sliceLines: undefined,
  }));
}

function searchRequest(
  segment: ShellSegment,
  name: string,
  root: string,
  cwd: string,
): SearchRequest | undefined {
  const args = segment.tokens.slice(1);
  const positional: string[] = [];
  const globs: string[] = [];
  const types: string[] = [];
  let pattern: string | undefined;
  let fixed = name === "fgrep";
  let recursive = name !== "grep" && name !== "egrep" && name !== "fgrep";
  let afterDashes = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (afterDashes || !arg.startsWith("-") || arg === "-") {
      positional.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDashes = true;
      continue;
    }
    if (arg === "--files") return undefined;
    const [flag = arg, inlineValue] = arg.startsWith("--") ? arg.split(/=(.*)/s, 2) : [arg];
    if (flag === "-F" || flag === "--fixed-strings") fixed = true;
    if (flag === "-r" || flag === "-R" || flag === "--recursive") recursive = true;
    if (!flag.startsWith("--") && /^-[a-zA-Z]*[rR]/.test(flag)) recursive = true;
    if (!flag.startsWith("--") && /^-[a-zA-Z]*F/.test(flag)) fixed = true;
    if (!RG_VALUE_FLAGS.has(flag)) continue;
    const value = inlineValue ?? args[index + 1] ?? "";
    if (inlineValue === undefined) index += 1;
    if (flag === "-e" || flag === "--regexp") pattern ??= value;
    else if (flag === "-g" || flag === "--glob" || flag === "--iglob" || flag === "--include")
      globs.push(value);
    else if (flag === "-t" || flag === "--type") types.push(value);
  }
  pattern ??= positional.shift();
  if (pattern === undefined) return undefined;
  if (positional.length === 0) {
    if (segment.piped || !recursive) return undefined;
    positional.push(".");
  }
  return { pattern, root, cwd, targets: positional, globs, types, fixed };
}

function codeGlob(pattern: string): boolean | undefined {
  if (pattern.startsWith("!")) return undefined;
  const plain = pattern.replace(/[{}]/g, "");
  if (detectFileKind(plain) !== undefined) return isCodeKindFile(plain);
  if (/\.\{[^}]*\b(?:ts|js|py|rs|go)\b/.test(pattern)) return true;
  const ext = path.extname(plain).slice(1);
  return ext && !hasGlobSyntax(ext) ? false : undefined;
}

function globTargetsCode(relative: string): boolean {
  const verdict = codeGlob(path.basename(relative));
  return verdict ?? !relative.split(path.sep).some((segment) => NON_CODE_DIRS.has(segment));
}

function isExcludedGlobEntry(name: string): boolean {
  const base = path.basename(name);
  return VENDOR_SEGMENTS.has(base) || base === ".git";
}

function languageHint(request: SearchRequest): string {
  for (const type of request.types) {
    const lang = TYPE_LANGS.get(type.toLowerCase());
    if (lang) return lang;
  }
  const sample = [...request.globs, ...request.targets].find((value) => path.extname(value));
  const ext = sample ? path.extname(sample).slice(1).toLowerCase() : "";
  return TYPE_LANGS.get(ext) ?? "typescript";
}

function quoted(value: string): string {
  return JSON.stringify(value);
}

function resultText(result: LspBoundaryValue): string {
  if (!isSemanticResult(result)) return "";
  return (result.content ?? [])
    .map((item) => item.text ?? "")
    .join("\n")
    .trim();
}

function detailsOutcome(details: LspBoundaryValue): SemanticOutcome | undefined {
  if (!isObjectRecord(details)) return undefined;
  if ([details["available"], details["supported"], details["found"]].includes(false))
    return "failure";
  return ["count", "matchCount", "items", "resultCount"].some((key) => details[key] === 0)
    ? "empty"
    : undefined;
}

export function classifySemanticResult(result: LspBoundaryValue): SemanticOutcome {
  if (!isSemanticResult(result)) return "success";
  if (result.isError === true) return "failure";
  const fromDetails = detailsOutcome(result.details);
  if (fromDetails) return fromDetails;
  const text = resultText(result);
  if (!text) return "empty";
  return /^(?:No results for|No files matched|No outline items found|No matches)/.test(text)
    ? "empty"
    : "success";
}

function outlineFileOutcomes(
  result: LspBoundaryValue,
  cwd: string,
): Map<string, boolean> | undefined {
  try {
    const parsed: LspBoundaryValue = JSON.parse(resultText(result));
    if (!isOutlineResult(parsed)) return undefined;
    return new Map(
      parsed.outline.map((file) => [path.resolve(cwd, file.path), file.items.length > 0]),
    );
  } catch {
    return undefined;
  }
}

function isPreflightBroker(value: LspBoundaryValue): value is PreflightBroker {
  return (
    isObjectRecord(value) &&
    value["protocol"] === PREFLIGHT_PROTOCOL &&
    value["isActive"] instanceof Function &&
    value["register"] instanceof Function
  );
}

export class CodeExplorationGate {
  readonly #host: CodeExplorationGateHost;
  readonly #explored = new Set<string>();
  readonly #fallbackFiles = new Map<string, string>();
  readonly #editUnlocked = new Set<string>();
  #searchUnlockedUntilTurn: number | undefined;
  #generation = 0;

  constructor(host: CodeExplorationGateHost) {
    this.#host = host;
  }

  get mode(): CodeExplorationGateMode {
    return this.#host.getMode?.() ?? resolveCodeExplorationGateMode();
  }

  get generation(): number {
    return this.#generation;
  }

  isActive(): boolean {
    return this.mode !== "off" && this.#host.isEnabled();
  }

  reset(): void {
    this.#generation += 1;
    this.#explored.clear();
    this.#fallbackFiles.clear();
    this.#editUnlocked.clear();
    this.#searchUnlockedUntilTurn = undefined;
  }

  recordSemanticOutcome(
    toolName: string,
    input: LspBoundaryValue,
    cwd: string,
    outcome: SemanticOutcome,
    result?: LspBoundaryValue,
  ): void {
    if (SEARCH_TOOLS.includes(toolName)) {
      if (outcome !== "success")
        this.#searchUnlockedUntilTurn = this.#host.getTurn() + SEARCH_UNLOCK_TURNS;
      return;
    }
    if (!FILE_TOOLS.has(toolName)) return;
    const parsed = parseToolInput(input);
    const single = present(parsed.path) ?? present(parsed.file_path);
    const files = [...(parsed.paths ?? []), ...(single ? [single] : [])]
      .filter((file) => file.trim() !== "")
      .map((file) => path.resolve(cwd, file));
    const perFile = toolName === "ast_grep_outline" ? outlineFileOutcomes(result, cwd) : undefined;
    for (const file of files) {
      const explored = perFile?.get(file) ?? outcome === "success";
      if (explored) this.#explored.add(file);
      else this.#fallbackFiles.set(file, `${toolName} ${outcome}`);
    }
    for (const [outlinedFile, explored] of perFile ?? [])
      if (explored) this.#explored.add(outlinedFile);
  }

  recordEditBlocked(
    toolName: string,
    input: LspBoundaryValue,
    cwd: string,
    generation = this.#generation,
  ): void {
    if (generation !== this.#generation || (toolName !== "edit" && toolName !== "write")) return;
    const parsed = parseToolInput(input);
    const filePath = present(parsed.path) ?? present(parsed.file_path);
    if (filePath) this.#editUnlocked.add(path.resolve(cwd, filePath));
  }

  instrument(tool: {
    readonly name: string;
    execute(...args: never[]): Promise<LspBoundaryValue>;
  }): void {
    const toolName = tool.name;
    if (!FILE_TOOLS.has(toolName) && !SEARCH_TOOLS.includes(toolName)) return;
    const execute = tool.execute.bind(tool);
    const wrapped = async (...args: never[]): Promise<LspBoundaryValue> => {
      const generation = this.#generation;
      const input: LspBoundaryValue = args[1];
      const context: LspBoundaryValue = args[4];
      const cwd = (isExecContext(context) ? present(context.cwd) : undefined) ?? process.cwd();
      const record = (outcome: SemanticOutcome, result?: LspBoundaryValue): void => {
        if (generation === this.#generation)
          this.recordSemanticOutcome(toolName, input, cwd, outcome, result);
      };
      let result: LspBoundaryValue;
      try {
        result = await execute(...args);
      } catch (error) {
        record("failure");
        throw error;
      }
      record(classifySemanticResult(result), result);
      return result;
    };
    Object.defineProperty(tool, "execute", {
      value: wrapped,
      configurable: true,
      enumerable: true,
      writable: true,
    });
  }

  async check(call: CodeExplorationCall): Promise<CodeExplorationVerdict> {
    const mode = this.mode;
    if (mode === "off" || !this.#host.isEnabled()) return { action: "allow" };
    const reason = await this.#blockReason(call).catch(() => undefined);
    if (!reason) return { action: "allow" };
    return { action: mode, reason };
  }

  #availableTools(names: readonly string[]): string[] {
    let active: Set<string>;
    let registered: Set<string>;
    try {
      active = new Set(this.#host.getActiveTools());
      registered = new Set(this.#host.getRegisteredTools());
    } catch {
      return [];
    }
    return names.filter((name) => active.has(name) || (active.has("exec") && registered.has(name)));
  }

  async #blockReason(call: CodeExplorationCall): Promise<string | undefined> {
    const { toolName, cwd } = call;
    const input = parseToolInput(call.input);
    if (toolName === "read") {
      const filePath = present(input.path) ?? present(input.file_path);
      if (!filePath) return undefined;
      const sliceLines =
        input.offset !== undefined && input.limit !== undefined ? input.limit : undefined;
      return this.#fileReadBlock({ filePath: stripAtPrefix(filePath), root: cwd, cwd, sliceLines });
    }
    if (toolName === "grep") {
      const pattern = present(input.pattern);
      if (!pattern) return undefined;
      const target = present(input.path);
      return this.#searchBlock({
        pattern,
        root: cwd,
        cwd,
        targets: [target ? stripAtPrefix(target) : "."],
        globs: present(input.glob) ? [input.glob ?? ""] : [],
        types: [],
        fixed: input.literal === true,
      });
    }
    const command =
      toolName === "bash" || toolName === "shell_start"
        ? present(input.command)
        : toolName === "exec_command"
          ? present(input.cmd)
          : undefined;
    if (!command) return undefined;
    const workdir = present(toolName === "shell_start" ? input.cwd : input.workdir);
    return this.#shellBlock(command, cwd, path.resolve(cwd, workdir ?? "."));
  }

  async #shellBlock(command: string, root: string, cwd: string): Promise<string | undefined> {
    let base = cwd;
    for (const segment of splitShellSegments(command)) {
      const { args: tokens, inputs } = splitRedirections(segment.tokens);
      while (tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0] ?? "")) tokens.shift();
      const name = path.basename(tokens[0] ?? "");
      if (name === "cd") {
        const target = tokens[1];
        if (target && !target.startsWith("-") && !target.startsWith("~"))
          base = path.resolve(base, target);
        continue;
      }
      if (DUMP_COMMANDS.has(name)) {
        for (const request of dumpRequests(name, tokens.slice(1), inputs, root, base)) {
          const reason = await this.#readBlock(request);
          if (reason) return reason;
        }
      } else if (SEARCH_COMMANDS.has(name)) {
        const request = searchRequest({ tokens, piped: segment.piped }, name, root, base);
        const reason = request ? await this.#searchBlock(request) : undefined;
        if (reason) return reason;
      }
    }
    return undefined;
  }

  async #readBlock(request: ReadRequest): Promise<string | undefined> {
    if (request.filePath.startsWith("~")) return undefined;
    return hasGlobSyntax(request.filePath)
      ? this.#globReadBlock(request)
      : this.#fileReadBlock(request);
  }

  async #globReadBlock(request: ReadRequest): Promise<string | undefined> {
    const literal = await this.#fileReadBlock(request);
    if (literal) return literal;
    const relative = workspaceRelative(path.resolve(request.cwd, request.filePath), request.root);
    if (relative === undefined || !globTargetsCode(relative)) return undefined;
    const tools = this.#availableTools(READ_TOOLS);
    if (tools.length === 0) return undefined;
    let matches = 0;
    try {
      for await (const match of glob(request.filePath, {
        cwd: request.cwd,
        exclude: isExcludedGlobEntry,
      })) {
        matches += 1;
        if (matches > MAX_GLOB_MATCHES) break;
        const reason = await this.#fileReadBlock({
          ...request,
          filePath: path.resolve(request.cwd, match),
        });
        if (reason) return reason;
      }
    } catch {
      matches = MAX_GLOB_MATCHES + 1;
    }
    if (matches <= MAX_GLOB_MATCHES) return undefined;
    return [
      `Code exploration gate: ${quoted(request.filePath)} expands to more workspace source files than the gate can check.`,
      `Explore them with ${tools.join(" / ")} or name each file explicitly.`,
    ].join(" ");
  }

  async #fileReadBlock(request: ReadRequest): Promise<string | undefined> {
    const filePath = path.resolve(request.cwd, request.filePath);
    if (!isCodeKindFile(filePath)) return undefined;
    const relative = workspaceRelative(filePath, request.root);
    if (relative === undefined || this.#fallbackFiles.has(filePath)) return undefined;
    const tools = this.#availableTools(READ_TOOLS);
    if (tools.length === 0) return undefined;
    const slice = request.sliceLines !== undefined && request.sliceLines <= MAX_SLICE_LINES;
    if (slice && (this.#explored.has(filePath) || this.#editUnlocked.has(filePath)))
      return undefined;
    const count = await countLines(filePath);
    if (!count || (count.exact && count.lines <= MAX_UNGATED_LINES)) return undefined;
    const size = count.exact
      ? `a ${count.lines}-line`
      : count.lines > MAX_UNGATED_LINES
        ? `a ${MAX_UNGATED_LINES}+-line`
        : `an oversized (>${MAX_COUNT_BYTES / 1024 / 1024} MiB)`;
    const calls: string[] = [];
    if (tools.includes("ast_grep_outline"))
      calls.push(`ast_grep_outline({ paths: [${quoted(filePath)}] })`);
    if (tools.includes("module_report"))
      calls.push(`module_report({ path: ${quoted(filePath)}, view: "compact" })`);
    const readers = tools.filter((name) => name === "read_symbol" || name === "read_enclosing");
    return [
      `Code exploration gate: ${relative || filePath} is ${size} source file that has not been explored with semantic tools in this session.`,
      calls.length
        ? `Call ${calls.join(" or ")}${readers.length ? `, then ${readers.join(" / ")} for the code you need` : ""}.`
        : `Use ${readers.join(" / ")} for the code you need.`,
      `Plain reads of this file unlock automatically for slices of at most ${MAX_SLICE_LINES} lines (offset + limit) once it is outlined or read semantically, and fully if the semantic tools fail, find nothing, or do not support it.`,
    ].join(" ");
  }

  async #searchBlock(request: SearchRequest): Promise<string | undefined> {
    if (!(await this.#targetsCode(request))) return undefined;
    const token = codeSearchToken(request.pattern, request.fixed);
    if (token === undefined) return undefined;
    const turn = this.#host.getTurn();
    if (this.#searchUnlockedUntilTurn !== undefined && turn <= this.#searchUnlockedUntilTurn)
      return undefined;
    const tools = this.#availableTools(SEARCH_TOOLS);
    if (tools.length === 0) return undefined;
    const calls: string[] = [];
    if (tools.includes("symbol_search")) calls.push(`symbol_search({ query: ${quoted(token)} })`);
    if (tools.includes("ast_grep_search"))
      calls.push(
        `ast_grep_search({ lang: ${quoted(languageHint(request))}, pattern: ${quoted(token)} })`,
      );
    return [
      `Code exploration gate: searching workspace source for the code token ${quoted(request.pattern)} with grep/rg before any semantic search.`,
      `Call ${calls.join(" or ")} first.`,
      `grep and shell rg/grep unlock automatically for this turn and the next only when a semantic search finds nothing or fails; plain-text phrases, docs, configs, and paths outside the workspace are never gated.`,
    ].join(" ");
  }

  async #targetsCode(request: SearchRequest): Promise<boolean> {
    if (request.types.length) {
      const codeTypes = request.types.filter((type) => CODE_TYPES.has(type.toLowerCase()));
      if (codeTypes.length === 0) return false;
    }
    const globVerdicts = request.globs.map(codeGlob).filter((value) => value !== undefined);
    if (globVerdicts.length && !globVerdicts.includes(true)) return false;
    for (const target of request.targets) if (await targetIsCode(request, target)) return true;
    return false;
  }
}

async function targetIsCode(request: SearchRequest, target: string): Promise<boolean> {
  if (target.startsWith("~")) return false;
  const resolved = path.resolve(request.cwd, target);
  const relative = workspaceRelative(resolved, request.root);
  if (relative === undefined) return false;
  if (hasGlobSyntax(target)) return codeGlob(target) === true;
  const count = await countLines(resolved);
  if (count?.exact && count.lines <= MAX_UNGATED_LINES) return false;
  if (path.extname(target)) return isCodeKindFile(resolved);
  return !relative.split(path.sep).some((segment) => NON_CODE_DIRS.has(segment));
}

export function registerCodeExplorationPreflight(
  events: PreflightEventBus,
  gate: CodeExplorationGate,
): () => void {
  let broker: PreflightBroker | undefined;
  let unregister: (() => void) | undefined;
  let disposed = false;
  const preflight: CodeExplorationPreflight = async (call) => {
    const verdict = await gate.check(call);
    return verdict.action === "block" ? { block: true, reason: verdict.reason } : undefined;
  };
  const unsubscribe = events.on(PREFLIGHT_AVAILABLE_CHANNEL, (value) => {
    if (disposed || !isPreflightBroker(value) || value === broker) return;
    unregister?.();
    broker = value;
    unregister = value.register(preflight);
  });
  events.emit(PREFLIGHT_REQUEST_CHANNEL, { protocol: PREFLIGHT_PROTOCOL });
  return () => {
    if (disposed) return;
    disposed = true;
    unsubscribe();
    unregister?.();
    unregister = undefined;
    broker = undefined;
  };
}

function isGateRegistry(value: LspBoundaryValue): value is Set<LspBoundaryValue> {
  return value instanceof Set;
}

function codeExplorationGateRegistry(): Set<LspBoundaryValue> {
  const existing: LspBoundaryValue = Object.getOwnPropertyDescriptor(
    globalThis,
    CODE_EXPLORATION_GATE_MARKER,
  )?.value;
  if (isGateRegistry(existing)) return existing;
  const registry = new Set<LspBoundaryValue>(existing === undefined ? [] : [existing]);
  Object.defineProperty(globalThis, CODE_EXPLORATION_GATE_MARKER, {
    configurable: true,
    value: registry,
  });
  return registry;
}

export function publishCodeExplorationGateActive(gate: CodeExplorationGate): () => void {
  const registry = codeExplorationGateRegistry();
  const isActive = (): boolean => gate.isActive();
  registry.add(isActive);
  return () => {
    registry.delete(isActive);
  };
}
