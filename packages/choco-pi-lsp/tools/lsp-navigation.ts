import type { RuntimeValue as HostValue } from "@choco-pi/shared/runtime-values";
import { nonEmptyOr } from "./shared.ts";
import { includePropertiesWhen } from "../clients/optional-properties.ts";
import type { ProtocolDictionary } from "./runtime-values.ts";
import type { RuntimeValue } from "./runtime-values.ts";
import { isRuntimeNumber, isRuntimeObject, isRuntimeString } from "./runtime-values.ts";
import {
  isObjectRecord,
  readObjectProperty,
  type LspBoundaryValue,
  type LspDictionaryValue,
} from "../clients/runtime-guards.ts";

import * as nodeFs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { arr, bool, num, obj, oneOf, opt, str, unknown } from "@earendil-works/pi-schema";
import { hostParams } from "./schema-bridge.ts";
import { logLatency } from "../clients/latency-logger.ts";
import {
  newLspMutationCorrelationId,
  recordLspMutationOutcome,
  type LspMutationContext,
} from "../clients/lsp-mutation.ts";
import type { LSPCallHierarchyItem } from "../clients/lsp/client.ts";
import { compactRenderResult } from "./render-compact.ts";
import { applyWorkspaceEdit, summarizeWorkspaceEdit } from "../clients/lsp/edits.ts";
import { getLSPService } from "../clients/lsp/index.ts";
import type { SearchReadLocation } from "../clients/search-read-registration.ts";
import { buildLspNavigationEnvelope, serializeLspToolEnvelope } from "./lsp-structured-output.ts";
import { stringifySnakeCase, toSnakeCaseKeys, type SnakeJsonValue } from "./output-keys.ts";
import { SYMBOL_KIND_NAMES } from "../clients/lsp-document-symbols.ts";

const POSITION_SCHEMA = obj({ line: num(), character: num() }, { open: true });
const RANGE_SCHEMA = obj({ start: POSITION_SCHEMA, end: POSITION_SCHEMA }, { open: true });

const VALID_OPERATIONS = [
  "definition",
  "typeDefinition",
  "declaration",
  "references",
  "hover",
  "signatureHelp",
  "documentSymbol",
  "findSymbol",
  "workspaceSymbol",
  "codeAction",
  "rename",
  "rename_file",
  "implementation",
  "prepareCallHierarchy",
  "incomingCalls",
  "outgoingCalls",
  "executeCommand",
  "workspaceDiagnostics",
  "capabilities",
] as const;

const TOOL_OPERATIONS = [
  "definition",
  "type_definition",
  "declaration",
  "references",
  "hover",
  "signature_help",
  "document_symbol",
  "find_symbol",
  "workspace_symbol",
  "code_action",
  "rename",
  "rename_file",
  "implementation",
  "prepare_call_hierarchy",
  "incoming_calls",
  "outgoing_calls",
  "execute_command",
  "workspace_diagnostics",
  "capabilities",
] as const;

type ToolOperation = (typeof TOOL_OPERATIONS)[number];

const INTERNAL_OPERATION = {
  definition: "definition",
  type_definition: "typeDefinition",
  declaration: "declaration",
  references: "references",
  hover: "hover",
  signature_help: "signatureHelp",
  document_symbol: "documentSymbol",
  find_symbol: "findSymbol",
  workspace_symbol: "workspaceSymbol",
  code_action: "codeAction",
  rename: "rename",
  rename_file: "rename_file",
  implementation: "implementation",
  prepare_call_hierarchy: "prepareCallHierarchy",
  incoming_calls: "incomingCalls",
  outgoing_calls: "outgoingCalls",
  execute_command: "executeCommand",
  workspace_diagnostics: "workspaceDiagnostics",
  capabilities: "capabilities",
} as const satisfies { readonly [Name in ToolOperation]: LspNavigationOperation };

const LSP_PASSTHROUGH_KEYS: ReadonlySet<string> = new Set([
  "edit",
  "location",
  "range",
  "diagnostics",
]);

const NAVIGABLE_SYMBOL_KINDS = new Set([5, 6, 8, 11, 12, 13, 22, 23]);

type LspNavigationOperation = (typeof VALID_OPERATIONS)[number];

interface LspNavigationParams {
  operation: string;
  path?: string;
  line?: number;
  character?: number;
  symbol?: string;
  end_line?: number;
  end_character?: number;
  new_name?: string;
  new_file_path?: string;
  apply?: boolean;
  command?: string;
  command_arguments?: unknown[];
  query?: string;
  kinds?: string[];
  exact_match?: boolean;
  top_level_only?: boolean;
  max_results?: number;
  call_hierarchy_item?: LSPCallHierarchyItem;
}

function normalizeOperation(value: HostValue): string {
  if (!isRuntimeString(value)) return "";
  return value.trim().replace(/^["']+|["']+$/g, "");
}

function isToolOperation(value: string): value is ToolOperation {
  return TOOL_OPERATIONS.some((name) => name === value);
}

function toolOperationName(operation: string): string {
  for (const name of TOOL_OPERATIONS) {
    if (INTERNAL_OPERATION[name] === operation) return name;
  }
  return operation;
}

function modelResult(
  operation: LspNavigationOperation,
  result: RuntimeValue,
  requestedApply: boolean,
): RuntimeValue | SnakeJsonValue {
  const ownedResult =
    operation === "findSymbol" ||
    operation === "rename" ||
    operation === "rename_file" ||
    (operation === "executeCommand" && !requestedApply);
  return ownedResult ? toSnakeCaseKeys(result, { verbatimKeys: LSP_PASSTHROUGH_KEYS }) : result;
}

type LspOperationSupport = import("../clients/lsp/client.ts").LSPOperationSupport;

const SUPPORT_FLAG_BY_OPERATION = new Map<LspNavigationOperation, keyof LspOperationSupport>([
  ["definition", "definition"],
  ["typeDefinition", "typeDefinition"],
  ["declaration", "declaration"],
  ["references", "references"],
  ["hover", "hover"],
  ["signatureHelp", "signatureHelp"],
  ["documentSymbol", "documentSymbol"],
  ["findSymbol", "documentSymbol"],
  ["workspaceSymbol", "workspaceSymbol"],
  ["codeAction", "codeAction"],
  ["rename", "rename"],
  ["implementation", "implementation"],
  ["prepareCallHierarchy", "callHierarchy"],
  ["incomingCalls", "callHierarchy"],
  ["outgoingCalls", "callHierarchy"],
]);

function operationSupportStatus(
  operation: LspNavigationOperation,
  support: LspOperationSupport | null,
): boolean | null {
  if (!support) return null;
  const flag = SUPPORT_FLAG_BY_OPERATION.get(operation);
  return flag ? support[flag] : null;
}

function emptyReasonForOperation(operation: LspNavigationOperation): string {
  if (operation === "signatureHelp") return "position-sensitive-or-no-signature";
  if (operation === "codeAction") return "no-applicable-actions";
  if (operation === "rename") return "no-rename-edits-or-symbol-not-renamable";
  if (operation === "rename_file") return "no-file-rename-result";
  if (operation === "findSymbol") return "no-matching-symbols";
  if (operation === "workspaceSymbol") return "no-matching-symbols-or-server-index-unavailable";
  if (operation === "capabilities") return "no-active-lsp-servers";
  if (operation === "executeCommand") return "command-returned-no-result";
  if (operation === "incomingCalls" || operation === "outgoingCalls")
    return "no-call-hierarchy-results";
  return "no-results";
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

type SymbolColumnResolution = {
  character: number;
  requestedSymbol?: string;
  baseSymbol?: string;
  requestedOccurrence?: number;
  usedOccurrence?: number;
  strategy: "explicit" | "word-boundary" | "case-insensitive" | "fallback";
  debug?: string;
};

function parseSymbolSelector(symbol: string) {
  const trimmed = symbol.trim();
  const match = /^([^#]*)(?:#(-?\d+))?$/.exec(trimmed);
  const baseSymbol = (match?.[1] ?? trimmed).trim();
  const rawOccurrence = match?.[2];
  if (!rawOccurrence) return { baseSymbol, occurrence: 1 };
  const occurrence = Number.parseInt(rawOccurrence, 10);
  if (!Number.isFinite(occurrence) || occurrence < 1) {
    return {
      baseSymbol,
      occurrence: 1,
      debug: `invalid occurrence selector #${rawOccurrence}; using #1`,
    };
  }
  return { baseSymbol, occurrence };
}

function findNthMatch(lineText: string, regex: RegExp, occurrence: number): RegExpExecArray | null {
  let seen = 0;
  regex.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(lineText)) !== null) {
    seen += 1;
    if (seen === occurrence) return match;
    if (match[0].length === 0) regex.lastIndex += 1;
  }
  return null;
}

function firstNonWhitespaceCharacter(lineText: string): number {
  const match = /\S/.exec(lineText);
  return (match?.index ?? 0) + 1;
}

interface SymbolMatchAttempt {
  flags: "g" | "gi";
  strategy: "word-boundary" | "case-insensitive";
  matchedDebug: (debug: string | undefined) => string | undefined;
  firstOccurrenceNote: (occurrence: number) => string;
}

const SYMBOL_MATCH_ATTEMPTS: readonly SymbolMatchAttempt[] = [
  {
    flags: "g",
    strategy: "word-boundary",
    matchedDebug: (debug) => debug,
    firstOccurrenceNote: (occurrence) => `occurrence #${occurrence} not found; using #1`,
  },
  {
    flags: "gi",
    strategy: "case-insensitive",
    matchedDebug: (debug) => debug ?? "exact-case symbol not found; used case-insensitive match",
    firstOccurrenceNote: (occurrence) =>
      `occurrence #${occurrence} not found case-insensitively; using #1`,
  },
];

function prefixedDebug(debug: string | undefined, note: string): string {
  return `${debug ? `${debug}; ` : ""}${note}`;
}

function matchSymbolOnLine(
  lineText: string,
  symbol: string,
  selector: { baseSymbol: string; occurrence: number; debug?: string },
): SymbolColumnResolution {
  const { baseSymbol, occurrence, debug } = selector;
  const requested = { requestedSymbol: symbol, baseSymbol, requestedOccurrence: occurrence };
  const pattern = `\\b${escapeRegExp(baseSymbol)}\\b`;
  for (const attempt of SYMBOL_MATCH_ATTEMPTS) {
    const regex = new RegExp(pattern, attempt.flags);
    const nth = findNthMatch(lineText, regex, occurrence);
    if (nth) {
      return {
        character: nth.index + 1,
        ...requested,
        usedOccurrence: occurrence,
        strategy: attempt.strategy,
        debug: attempt.matchedDebug(debug),
      };
    }
    const first = findNthMatch(lineText, regex, 1);
    if (first && occurrence !== 1) {
      return {
        character: first.index + 1,
        ...requested,
        usedOccurrence: 1,
        strategy: attempt.strategy,
        debug: prefixedDebug(debug, attempt.firstOccurrenceNote(occurrence)),
      };
    }
  }
  return {
    character: firstNonWhitespaceCharacter(lineText),
    ...requested,
    usedOccurrence: 1,
    strategy: "fallback",
    debug: prefixedDebug(debug, "symbol not found on line; using first non-whitespace column"),
  };
}

function resolveSymbolColumn(
  content: string,
  line1: number,
  character: number | undefined,
  symbol: string | undefined,
): SymbolColumnResolution {
  if (isRuntimeNumber(character) && character > 0) {
    return { character, strategy: "explicit" };
  }

  const lineText = content.split(/\r?\n/)[line1 - 1] ?? "";
  if (!symbol || symbol.trim().length === 0) {
    return {
      character: 1,
      strategy: "fallback",
      debug: "character omitted and no symbol supplied; using column 1",
    };
  }

  const selector = parseSymbolSelector(symbol);
  if (!selector.baseSymbol) {
    return {
      character: firstNonWhitespaceCharacter(lineText),
      requestedSymbol: symbol,
      baseSymbol: selector.baseSymbol,
      requestedOccurrence: selector.occurrence,
      usedOccurrence: 1,
      strategy: "fallback",
      debug: selector.debug ?? "empty symbol selector; using first non-whitespace column",
    };
  }
  return matchSymbolOnLine(lineText, symbol, selector);
}

function tokenAtPosition(content: string, line1: number, char1: number): string | undefined {
  const lines = content.split(/\r?\n/);
  const line = lines[line1 - 1];
  if (!line) return undefined;
  const chars = Array.from(line);
  const idx = Math.max(0, Math.min(chars.length - 1, char1 - 1));
  const isWord = (ch: string | undefined) => !!ch && /[A-Za-z0-9_?!]/.test(ch);

  let left = idx;
  let right = idx;
  if (!isWord(chars[idx]) && isWord(chars[idx + 1])) {
    left = idx + 1;
    right = idx + 1;
  }
  while (left > 0 && isWord(chars[left - 1])) left -= 1;
  while (right < chars.length - 1 && isWord(chars[right + 1])) right += 1;
  const token = chars
    .slice(left, right + 1)
    .join("")
    .trim();
  return token.length > 0 ? token : undefined;
}

type SymbolNode = {
  name?: string;
  kind?: number;
  detail?: string;
  location?: { uri: string; range: ProtocolDictionary };
  range?: ProtocolDictionary;
  selectionRange?: ProtocolDictionary;
  children?: SymbolNode[];
};

type SymbolMatch = {
  name: string;
  kind: string;
  kindCode?: number;
  detail?: string;
  line?: number;
  character?: number;
  depth: number;
  location?: { uri: string; range: ProtocolDictionary };
  range?: ProtocolDictionary;
};

function symbolKindLabel(kind: number | undefined): string {
  return kind == null ? "symbol" : (SYMBOL_KIND_NAMES[kind] ?? "symbol");
}

function rangeStart(range: ProtocolDictionary | undefined) {
  const start = asRecord(range?.start);
  const line = start?.line;
  const character = start?.character;
  return {
    line: isRuntimeNumber(line) ? line + 1 : undefined,
    character: isRuntimeNumber(character) ? character + 1 : undefined,
  };
}

function findSymbolMatches(
  symbols: SymbolNode[],
  query: string,
  options: {
    maxResults: number;
    topLevelOnly: boolean;
    exactMatch: boolean;
    kinds: Set<string>;
  },
): SymbolMatch[] {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) return [];
  const matches: SymbolMatch[] = [];

  const matchesText = (symbol: SymbolNode): boolean => {
    const values = [symbol.name, symbol.detail]
      .filter((value): value is string => Boolean(value))
      .map((value) => value.trim().toLowerCase());
    return options.exactMatch
      ? values.some((value) => value === normalizedQuery)
      : values.some((value) => value.includes(normalizedQuery));
  };

  const matchesKind = (symbol: SymbolNode): boolean => {
    if (options.kinds.size === 0) return true;
    return options.kinds.has(symbolKindLabel(symbol.kind).toLowerCase());
  };

  const visit = (entries: SymbolNode[], depth: number): void => {
    for (const symbol of entries) {
      if (symbol.name && matchesText(symbol) && matchesKind(symbol)) {
        const preferredRange = symbol.selectionRange ?? symbol.range;
        const start = rangeStart(preferredRange);
        matches.push({
          name: symbol.name,
          kind: symbolKindLabel(symbol.kind),
          kindCode: symbol.kind,
          detail: symbol.detail,
          line: start.line,
          character: start.character,
          depth,
          location: symbol.location,
          range: preferredRange,
        });
        if (matches.length >= options.maxResults) return;
      }
      if (!options.topLevelOnly && symbol.children?.length) {
        visit(symbol.children, depth + 1);
        if (matches.length >= options.maxResults) return;
      }
    }
  };

  visit(symbols, 1);
  return matches;
}

function flattenSymbols(symbols: SymbolNode[]): SymbolNode[] {
  const all: SymbolNode[] = [];
  for (const symbol of symbols) {
    all.push(symbol);
    if (symbol.children && symbol.children.length > 0) {
      all.push(...flattenSymbols(symbol.children));
    }
  }
  return all;
}

function pickLocalSymbolLocation(
  symbols: SymbolNode[],
  token: string,
  filePath: string,
): Array<{ uri: string; range: ProtocolDictionary }> {
  const flat = flattenSymbols(symbols).filter((symbol) => symbol.name === token);
  if (flat.length === 0) return [];
  const uri = pathToFileURL(filePath).href;
  return flat
    .map((symbol) => {
      if (symbol.location?.uri && symbol.location.range) {
        return { uri: symbol.location.uri, range: symbol.location.range };
      }
      if (symbol.range) {
        return { uri, range: symbol.range };
      }
      return undefined;
    })
    .filter((entry): entry is { uri: string; range: ProtocolDictionary } => Boolean(entry));
}

function workspaceSymbolDedupeKey(symbol: SymbolNode): string {
  const location = symbol.location;
  const start = rangeStart(location?.range ?? symbol.range ?? symbol.selectionRange);
  return [
    symbol.name ?? "",
    symbol.detail ?? "",
    symbol.kind ?? "",
    location?.uri ?? "",
    start.line ?? "",
    start.character ?? "",
  ].join(":");
}

function dedupeWorkspaceSymbols<T extends SymbolNode>(symbols: T[]): T[] {
  const out: T[] = [];
  const seen = new Set<string>();
  for (const symbol of symbols) {
    const key = workspaceSymbolDedupeKey(symbol);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(symbol);
  }
  return out;
}

interface NavigationNotes {
  [mode: string]: string;
}

function asRecord(value: HostValue): Record<string, LspDictionaryValue> | undefined {
  return isObjectRecord(value) ? value : undefined;
}

function searchReadFromUriRange(uri: HostValue, range: HostValue): SearchReadLocation | undefined {
  if (!isRuntimeString(uri) || !uri.startsWith("file:")) return undefined;
  const rangeRecord = asRecord(range);
  const startLine = asRecord(rangeRecord?.start)?.line;
  if (!isRuntimeNumber(startLine) || !Number.isFinite(startLine)) {
    return undefined;
  }
  const endLine = asRecord(rangeRecord?.end)?.line;
  try {
    return {
      file: fileURLToPath(uri),
      startLine: Math.max(1, Math.floor(startLine) + 1),
      endLine:
        isRuntimeNumber(endLine) && Number.isFinite(endLine)
          ? Math.max(1, Math.floor(endLine) + 1)
          : undefined,
    };
  } catch {
    return undefined;
  }
}

function pushSearchRead(out: SearchReadLocation[], uri: HostValue, range: HostValue): void {
  const loc = searchReadFromUriRange(uri, range);
  if (loc) out.push(loc);
}

function collectLocationSearchReads(result: HostValue): SearchReadLocation[] {
  const out: SearchReadLocation[] = [];
  const entries: readonly unknown[] = Array.isArray(result) ? result : [result];
  for (const entry of entries) {
    const record = asRecord(entry);
    if (!record) continue;
    pushSearchRead(out, record.uri, record.range);
    pushSearchRead(out, record.targetUri, record.targetSelectionRange ?? record.targetRange);
  }
  return out;
}

function collectWorkspaceSymbolSearchReads(result: HostValue): SearchReadLocation[] {
  const out: SearchReadLocation[] = [];
  const entries: readonly unknown[] = Array.isArray(result) ? result : [result];
  for (const entry of entries) {
    const symbol = asRecord(entry);
    const location = asRecord(symbol?.location);
    if (!location) continue;
    pushSearchRead(out, location.uri, location.range);
    pushSearchRead(out, location.targetUri, location.targetSelectionRange ?? location.targetRange);
  }
  return out;
}

function collectCallHierarchySearchReads(
  result: HostValue,
  operation: "incomingCalls" | "outgoingCalls",
  callHierarchyItem: LSPCallHierarchyItem | undefined,
): SearchReadLocation[] {
  const out: SearchReadLocation[] = [];
  const entries: readonly unknown[] = Array.isArray(result) ? result : [result];
  for (const entry of entries) {
    const record = asRecord(entry);
    if (!record) continue;
    const item = asRecord(operation === "incomingCalls" ? record.from : record.to);
    pushSearchRead(out, item?.uri, item?.selectionRange ?? item?.range);
    const rangeUri = operation === "incomingCalls" ? item?.uri : callHierarchyItem?.uri;
    const fromRanges = record.fromRanges;
    const ranges: readonly LspBoundaryValue[] = Array.isArray(fromRanges) ? fromRanges : [];
    for (const range of ranges) pushSearchRead(out, rangeUri, range);
  }
  return out;
}

function collectSearchReadsForOperation(
  operation: LspNavigationOperation,
  result: HostValue,
  callHierarchyItem?: LSPCallHierarchyItem,
): SearchReadLocation[] {
  if (
    ["definition", "typeDefinition", "declaration", "references", "implementation"].includes(
      operation,
    )
  ) {
    return collectLocationSearchReads(result);
  }
  if (operation === "workspaceSymbol") {
    return collectWorkspaceSymbolSearchReads(result);
  }
  if (operation === "incomingCalls" || operation === "outgoingCalls") {
    return collectCallHierarchySearchReads(result, operation, callHierarchyItem);
  }
  return [];
}

type CapabilitySnapshot = {
  serverId: string;
  root: string;
  operationSupport: {
    definition: boolean;
    typeDefinition: boolean;
    declaration: boolean;
    references: boolean;
    hover: boolean;
    signatureHelp: boolean;
    documentSymbol: boolean;
    workspaceSymbol: boolean;
    codeAction: boolean;
    rename: boolean;
    implementation: boolean;
    callHierarchy: boolean;
  };
  workspaceDiagnosticsSupport: { advertised?: boolean; mode?: string };
  advertisedCommands?: string[];
};

function formatCapabilities(snapshots: CapabilitySnapshot[], filePath?: string): string {
  if (snapshots.length === 0) {
    return filePath
      ? `No active LSP server for ${path.basename(filePath)}. Open/touch the file first or run another LSP operation to start the server.`
      : "No active LSP servers in this session.";
  }

  const rows: Array<[string, (snapshot: CapabilitySnapshot) => boolean, string?]> = [
    ["definition", (s) => s.operationSupport.definition],
    ["type_definition", (s) => s.operationSupport.typeDefinition],
    ["declaration", (s) => s.operationSupport.declaration],
    ["references", (s) => s.operationSupport.references],
    ["hover", (s) => s.operationSupport.hover],
    ["rename", (s) => s.operationSupport.rename],
    ["code_action", (s) => s.operationSupport.codeAction],
    ["workspace_symbol", (s) => s.operationSupport.workspaceSymbol],
    ["implementation", (s) => s.operationSupport.implementation],
    ["signature_help", (s) => s.operationSupport.signatureHelp],
    ["incoming_calls", (s) => s.operationSupport.callHierarchy],
    ["outgoing_calls", (s) => s.operationSupport.callHierarchy],
    [
      "workspace_diagnostics",
      (s) => s.workspaceDiagnosticsSupport.mode === "pull",
      "pull diagnostics",
    ],
    ["rename_file", () => true, "willRenameFiles/didRenameFiles helper available"],
  ];

  const lines: string[] = [];
  for (const snapshot of snapshots) {
    const label = filePath
      ? `${snapshot.serverId} (${path.basename(filePath)})`
      : `${snapshot.serverId} (${snapshot.root})`;
    lines.push(label);
    for (const [name, supported, note] of rows) {
      const suffix = note ? ` (${note})` : "";
      lines.push(`  ${name} ${supported(snapshot) ? "✓" : "✗"}${suffix}`);
    }
    const commands = snapshot.advertisedCommands ?? [];
    lines.push(
      `  execute_command ${commands.length > 0 ? "✓" : "✗"} (${commands.length} advertised command(s)` +
        (commands.length > 0 ? `: ${commands.slice(0, 20).join(", ")}` : "") +
        ")",
    );
  }
  return lines.join("\n");
}

function classifyCodeActions(actions: readonly LspBoundaryValue[] | undefined) {
  if (!actions || actions.length === 0) return { quickfix: 0, refactor: 0, other: 0 };
  let quickfix = 0;
  let refactor = 0;
  let other = 0;
  for (const action of actions) {
    const actionKind = readObjectProperty(action, "kind");
    const kind = isRuntimeString(actionKind) ? actionKind : "";
    if (kind.startsWith("quickfix")) quickfix += 1;
    else if (kind.startsWith("refactor")) refactor += 1;
    else other += 1;
  }
  return { quickfix, refactor, other };
}

async function openFileBestEffort(
  lspService: ReturnType<typeof getLSPService>,
  filePath: string,
  waitForDiagnostics = false,
): Promise<void> {
  let fileContent: string | undefined;
  try {
    fileContent = nodeFs.readFileSync(filePath, "utf-8");
  } catch {
    return;
  }
  if (!fileContent) return;
  try {
    if (lspService.touchFile) {
      await lspService.touchFile(filePath, fileContent, {
        diagnostics: waitForDiagnostics ? "document" : "none",
        source: "lsp_navigation",
        clientScope: waitForDiagnostics ? "all" : "primary",
      });
    } else {
      await lspService.openFile(filePath, fileContent);
    }
  } catch {}
}

const LSP_NAVIGATION_DESCRIPTION =
  "Navigate code using LSP (Language Server Protocol). LSP is enabled by default; disable with --no-lsp.\n" +
  "Operations:\n" +
  "- definition: Jump to where a symbol is defined\n" +
  "- type_definition: Jump to the definition of a symbol's TYPE (e.g. the class/interface of a variable)\n" +
  "- declaration: Jump to a symbol's declaration (e.g. an extern/forward decl, distinct from its definition)\n" +
  "- references: Find all usages of a symbol\n" +
  "- hover: Get type/doc info at a position\n" +
  "- signature_help: Show callable signatures at cursor\n" +
  "- document_symbol: List all symbols (functions/classes/vars) in a file\n" +
  "- find_symbol: Search document symbols in a file by name/detail with optional kind/top-level/exact filters\n" +
  "- workspace_symbol: Search symbols across the whole project (best with path context)\n" +
  "- code_action: Find available quick fixes/refactors at a range\n" +
  "- rename: Compute or apply workspace edits for renaming a symbol\n" +
  "- rename_file: Preview/apply LSP-aware source file rename notifications\n" +
  "- implementation: Jump to interface implementations\n" +
  "- prepare_call_hierarchy: Get callable item at position (for incoming/outgoing)\n" +
  "- incoming_calls: Find all functions/methods that CALL this function\n" +
  "- outgoing_calls: Find all functions/methods CALLED by this function\n" +
  "- execute_command: Run a server-advertised command via workspace/executeCommand. HARDENED: allowlisted to commands the server advertised; dry-run by default (reports whether advertised) — set apply:true to actually run. Pass command (+ optional command_arguments).\n" +
  "- workspace_diagnostics: List all diagnostics tracked by active LSP clients\n" +
  "- capabilities: Show cached operation support for active LSP servers\n\n" +
  "Line and character are 1-based (as shown in editors). For position-based operations, prefer passing symbol when you know the line but not the exact character; character can be omitted or -1 and choco-pi-lsp will resolve the symbol column. Use symbol#N for repeated symbols on the same line (1-based occurrence).";

interface NavigationRenderDetails {
  operation?: string;
  resultCount?: number;
  supported?: boolean;
  emptyReason?: string;
}

function renderedOperationName(
  details: NavigationRenderDetails | undefined,
  requestedOperation: string,
): string {
  if (details?.operation) return toolOperationName(details.operation);
  return requestedOperation;
}

const renderLspNavigationResult = compactRenderResult<NavigationRenderDetails>(
  ({ details, args, isError, text }) => {
    const op = renderedOperationName(
      details,
      isRuntimeString(args.operation) ? args.operation : "lsp",
    );
    if (isError || details?.supported === false) {
      return `lsp_navigation ${op} — ${details?.emptyReason ?? text.split("\n")[0] ?? "unavailable"}`;
    }
    const n = details?.resultCount ?? 0;
    if (n === 0) {
      return `lsp_navigation ${op} — ${details?.emptyReason ?? "no results"}`;
    }
    return `lsp_navigation ${op} — ${n} result${n === 1 ? "" : "s"}`;
  },
);

const LSP_NAVIGATION_PARAMETERS = hostParams(
  obj({
    operation: oneOf(TOOL_OPERATIONS, { description: "LSP operation to perform." }),
    path: opt(
      str({
        description:
          "Absolute or relative file path. Required for file-scoped operations; optional for workspace_symbol/workspace_diagnostics.",
      }),
    ),
    line: opt(
      num({
        description:
          "Line number (1-based). Required for definition/references/hover/implementation",
      }),
    ),
    character: opt(
      num({
        description:
          "Character offset (1-based). Optional when symbol is provided; use -1 to force symbol-column resolution.",
      }),
    ),
    symbol: opt(
      str({
        description:
          "Symbol name on the target line for automatic character resolution. Use symbol#N to select the Nth occurrence on the line.",
      }),
    ),
    end_line: opt(
      num({
        description: "End line (1-based). Optional; used by code_action range.",
      }),
    ),
    end_character: opt(
      num({
        description: "End character (1-based). Optional; used by code_action range.",
      }),
    ),
    new_name: opt(
      str({
        description: "Required for rename operation.",
      }),
    ),
    new_file_path: opt(
      str({
        description: "Required for rename_file operation.",
      }),
    ),
    apply: opt(
      bool({
        description:
          "rename/execute_command: apply for real. rename defaults to preview; execute_command defaults to a dry-run that only reports whether the command is advertised — set apply:true to actually run it.",
      }),
    ),
    command: opt(
      str({
        description:
          "execute_command only: the server command id to run. Must be one the server advertised (see the capabilities operation).",
      }),
    ),
    command_arguments: opt(
      arr(unknown(), {
        description: "execute_command only: arguments array passed to workspace/executeCommand.",
      }),
    ),
    query: opt(
      str({
        description: "Symbol name to search. Used by workspace_symbol and find_symbol.",
      }),
    ),
    kinds: opt(
      arr(str(), {
        description:
          "find_symbol only: restrict matches to symbol kind labels such as function, class, method, variable, interface.",
      }),
    ),
    exact_match: opt(
      bool({
        description:
          "find_symbol only: match whole symbol names/details exactly instead of substring matching.",
      }),
    ),
    top_level_only: opt(
      bool({
        description: "find_symbol only: do not search nested child symbols.",
      }),
    ),
    max_results: opt(
      num({
        description: "find_symbol only: maximum matches to return. Default 20.",
      }),
    ),
    call_hierarchy_item: opt(
      obj(
        {
          name: str(),
          kind: num(),
          uri: str(),
          range: RANGE_SCHEMA,
          selectionRange: RANGE_SCHEMA,
        },
        {
          open: true,
          description: "Call hierarchy item. Required for incoming_calls/outgoing_calls",
        },
      ),
    ),
  }),
);

type LspNavigationService = ReturnType<typeof getLSPService>;

type MutationDeps = Pick<LspMutationContext, "runtime" | "cacheManager" | "readGuard" | "dbg">;

type NavigationFlag = (name: string, cwd?: string) => boolean | string | undefined;

interface NavigationState {
  startedAt: number;
  supported: boolean | null;
  diagnosticsMode: "pull" | "push-only" | "unknown";
  columnResolution?: SymbolColumnResolution;
  mutationContext?: LspMutationContext;
  requestedApply: boolean;
  modelOperation?: string;
}

interface NavigationPayload {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
  details?: object;
}

interface NavigationMeta {
  operation: string;
  filePath: string;
  failureKind: string;
  resultCount: number;
}

const MUTATING_OPERATIONS: ReadonlySet<string> = new Set([
  "rename",
  "rename_file",
  "executeCommand",
]);

function finalizeNavigation(
  state: NavigationState,
  payload: NavigationPayload,
  meta: NavigationMeta,
) {
  if (
    payload.isError &&
    state.requestedApply &&
    state.mutationContext &&
    MUTATING_OPERATIONS.has(meta.operation)
  ) {
    recordLspMutationOutcome(state.mutationContext, "failed");
  }
  logLatency({
    type: "phase",
    phase: "lsp_navigation_result",
    filePath: meta.filePath.replace(/\\/g, "/"),
    durationMs: Date.now() - state.startedAt,
    metadata: {
      operation: meta.operation,
      failureKind: meta.failureKind,
      resultCount: meta.resultCount,
      supported: state.supported,
      diagnosticsMode: state.diagnosticsMode,
      columnResolution: state.columnResolution,
    },
  });

  const text = payload.content[0]?.text ?? "";
  const envelopeOperation = state.modelOperation ?? meta.operation;
  const modelDetails =
    payload.details !== undefined && "operation" in payload.details
      ? { ...payload.details, operation: envelopeOperation }
      : payload.details;
  const envelope = buildLspNavigationEnvelope({
    operation: meta.operation,
    filePath: meta.filePath,
    failureKind: meta.failureKind,
    resultCount: meta.resultCount,
    text,
    isError: payload.isError,
    details: modelDetails,
  });

  return {
    ...payload,
    content: [
      {
        type: "text" as const,
        text: serializeLspToolEnvelope(envelope, envelopeOperation),
      },
    ],
    details: {
      ...payload.details,
      failureKind: meta.failureKind,
    },
  };
}

function navigationError(text: string): NavigationPayload {
  return {
    content: [{ type: "text" as const, text }],
    isError: true,
  };
}

function unsupportedDetails(operation: string) {
  return { operation, supported: false, emptyReason: "unsupported" };
}

function failedMeta(operation: string, filePath: string, failureKind: string): NavigationMeta {
  return { operation, filePath, failureKind, resultCount: 0 };
}

const LSP_DISABLED_TEXT =
  "lsp_navigation requires LSP to be enabled. LSP usage is currently disabled (/lsp off, --no-lsp, or lsp.enabled=false) — ask the user to run /lsp on to re-enable it.";

function invalidOperationResult(
  state: NavigationState,
  rawOperation: string | undefined,
  normalizedOperation: string,
) {
  state.modelOperation = normalizedOperation || "invalid";
  return finalizeNavigation(
    state,
    {
      ...navigationError(
        `Unknown lsp_navigation operation "${normalizedOperation || (rawOperation ?? "") || ""}". ` +
          `Valid operations: ${TOOL_OPERATIONS.join(", ")}`,
      ),
      details: {
        rawOperation,
        normalizedOperation,
        validOperations: TOOL_OPERATIONS,
      },
    },
    failedMeta(normalizedOperation || "invalid", "(workspace)", "invalid_operation"),
  );
}

const WORKSPACE_SCOPED_OPERATIONS: ReadonlySet<LspNavigationOperation> = new Set([
  "workspaceDiagnostics",
  "workspaceSymbol",
  "executeCommand",
  "capabilities",
  "incomingCalls",
  "outgoingCalls",
]);

interface NavigationTarget {
  toolOperation: ToolOperation;
  operation: LspNavigationOperation;
  rawPath: string | undefined;
  filePath: string;
  filePathIsDirectory: boolean;
  needsFilePath: boolean;
  cwd: string;
}

async function isDirectoryPath(filePath: string): Promise<boolean> {
  if (!filePath) return false;
  try {
    return (await nodeFs.promises.stat(filePath)).isDirectory();
  } catch {
    return false;
  }
}

function resolveTargetPath(rawPath: string | undefined, cwd: string): string {
  if (!rawPath) return "";
  return path.isAbsolute(rawPath) ? rawPath : path.resolve(cwd, rawPath);
}

function workspaceScopedPath(target: NavigationTarget): string | undefined {
  return target.rawPath ? target.filePath : undefined;
}

function reportedFilePath(target: NavigationTarget): string {
  return target.rawPath ? target.filePath : "(workspace)";
}

function noServerResult(state: NavigationState, target: NavigationTarget) {
  return finalizeNavigation(
    state,
    navigationError(
      `No LSP server available for ${path.basename(target.filePath)}. Check that the language server is installed.`,
    ),
    failedMeta(target.operation, target.filePath, "no_server"),
  );
}

async function reportCapabilities(
  state: NavigationState,
  target: NavigationTarget,
  lspService: LspNavigationService,
) {
  const scopedPath = workspaceScopedPath(target);
  const snapshots = await lspService.getCapabilitySnapshots(scopedPath);
  const output = formatCapabilities(snapshots, scopedPath);
  return finalizeNavigation(
    state,
    {
      content: [{ type: "text" as const, text: output }],
      details: {
        operation: target.operation,
        resultCount: snapshots.length,
        servers: snapshots.map((snapshot) => snapshot.serverId),
      },
    },
    {
      operation: target.operation,
      filePath: reportedFilePath(target),
      failureKind: snapshots.length === 0 ? "empty_result" : "success",
      resultCount: snapshots.length,
    },
  );
}

const UNKNOWN_DIAGNOSTICS_MODE_NOTE =
  "Note: workspace diagnostics mode unknown (no active capability snapshot)";

const FILE_DIAGNOSTICS_NOTES: NavigationNotes = {
  pull: "Note: path mode requests pull diagnostics for this file and returns the aggregated result",
  "push-only": "Note: server is push-only; result depends on published diagnostics for this file",
};

const TRACKED_DIAGNOSTICS_NOTES: NavigationNotes = {
  "push-only":
    "Note: push-only tracked diagnostics snapshot (not full workspace pull diagnostics).",
  pull: "Note: tracked diagnostics snapshot from active clients. Provide path to force file-level diagnostics collection",
};

function diagnosticsText(note: string, result: RuntimeValue): string {
  return `${note}\n${stringifySnakeCase(result, { verbatimKeys: LSP_PASSTHROUGH_KEYS })}`;
}

async function reportFileDiagnostics(
  state: NavigationState,
  target: NavigationTarget,
  lspService: LspNavigationService,
) {
  const { filePath, operation } = target;
  if (!lspService.supportsLSP(filePath)) return noServerResult(state, target);
  await openFileBestEffort(lspService, filePath, true);
  const diagnostics = await lspService.getDiagnostics(filePath);
  const result = [{ filePath, diagnostics, count: diagnostics.length }];
  const note = FILE_DIAGNOSTICS_NOTES[state.diagnosticsMode] ?? UNKNOWN_DIAGNOSTICS_MODE_NOTE;
  const resultCount = diagnostics.length;
  return finalizeNavigation(
    state,
    {
      content: [{ type: "text" as const, text: diagnosticsText(note, result) }],
      details: {
        operation,
        resultCount,
        diagnosticsMode: state.diagnosticsMode,
        coverage: "requested-file",
      },
    },
    {
      operation,
      filePath,
      failureKind: resultCount === 0 ? "empty_result" : "success",
      resultCount,
    },
  );
}

async function reportTrackedDiagnostics(
  state: NavigationState,
  target: NavigationTarget,
  lspService: LspNavigationService,
) {
  const allDiagnostics = await lspService.getAllDiagnostics();
  const result = Array.from(allDiagnostics.entries()).map(([trackedFile, { diags }]) => ({
    filePath: trackedFile,
    diagnostics: diags,
    count: diags.length,
  }));
  const note = TRACKED_DIAGNOSTICS_NOTES[state.diagnosticsMode] ?? UNKNOWN_DIAGNOSTICS_MODE_NOTE;
  return finalizeNavigation(
    state,
    {
      content: [{ type: "text" as const, text: diagnosticsText(note, result) }],
      details: {
        operation: target.operation,
        resultCount: result.length,
        diagnosticsMode: state.diagnosticsMode,
        coverage: "tracked-open-files",
      },
    },
    {
      operation: target.operation,
      filePath: reportedFilePath(target),
      failureKind: state.diagnosticsMode === "push-only" ? "tracked_snapshot" : "success",
      resultCount: result.length,
    },
  );
}

async function reportWorkspaceDiagnostics(
  state: NavigationState,
  target: NavigationTarget,
  lspService: LspNavigationService,
) {
  const support = await lspService.getWorkspaceDiagnosticsSupport(workspaceScopedPath(target));
  state.diagnosticsMode = support?.mode ?? "unknown";
  if (target.rawPath && !target.filePathIsDirectory) {
    return reportFileDiagnostics(state, target, lspService);
  }
  return reportTrackedDiagnostics(state, target, lspService);
}

async function rejectUnusableFileTarget(
  state: NavigationState,
  target: NavigationTarget,
  lspService: LspNavigationService,
) {
  const { filePath, operation, needsFilePath } = target;
  if (needsFilePath && target.filePathIsDirectory) {
    return finalizeNavigation(
      state,
      navigationError(
        `path must be a source file, got directory: ${filePath}. Pass a source file path, or omit path for workspace-level operations.`,
      ),
      failedMeta(operation, filePath, "filepath_is_directory"),
    );
  }
  const hasLSP = filePath ? lspService.supportsLSP(filePath) : false;
  if (needsFilePath && !hasLSP) return noServerResult(state, target);
  if (!needsFilePath) return undefined;

  state.supported = operationSupportStatus(
    operation,
    await lspService.getOperationSupport(filePath),
  );
  if (state.supported === false) {
    return finalizeNavigation(
      state,
      {
        ...navigationError(
          `LSP server for ${path.basename(filePath)} does not advertise support for ${target.toolOperation}`,
        ),
        details: unsupportedDetails(operation),
      },
      failedMeta(operation, filePath, "unsupported"),
    );
  }
  await openFileBestEffort(lspService, filePath);
  return undefined;
}

const POSITION_OPERATIONS: ReadonlySet<LspNavigationOperation> = new Set([
  "definition",
  "typeDefinition",
  "declaration",
  "references",
  "hover",
  "signatureHelp",
  "codeAction",
  "rename",
  "implementation",
  "prepareCallHierarchy",
]);

const RETRY_ON_EMPTY_OPERATIONS: ReadonlySet<LspNavigationOperation> = new Set([
  "definition",
  "typeDefinition",
  "declaration",
  "references",
  "hover",
  "signatureHelp",
  "codeAction",
  "rename",
  "implementation",
]);

interface NavigationPosition {
  line: number;
  character: number;
  endLine: number;
  endCharacter: number;
}

async function readSourceIfPresent(filePath: string): Promise<string> {
  try {
    await nodeFs.promises.access(filePath);
  } catch {
    return "";
  }
  return nodeFs.promises.readFile(filePath, "utf-8");
}

async function resolveNavigationPosition(
  state: NavigationState,
  target: NavigationTarget,
  params: LspNavigationParams,
): Promise<NavigationPosition> {
  const { line, character } = params;
  const resolved: SymbolColumnResolution =
    POSITION_OPERATIONS.has(target.operation) && target.filePath
      ? resolveSymbolColumn(
          await readSourceIfPresent(target.filePath),
          line ?? 1,
          character,
          params.symbol,
        )
      : { character: character ?? 1, strategy: "explicit" };
  state.columnResolution = resolved;
  return {
    line: (line ?? 1) - 1,
    character: resolved.character - 1,
    endLine: (params.end_line ?? line ?? 1) - 1,
    endCharacter: (params.end_character ?? resolved.character) - 1,
  };
}

class NavigationRejection extends Error {
  readonly failure: "unsupported" | "bad_input";

  constructor(failure: "unsupported" | "bad_input", message: string) {
    super(message);
    this.failure = failure;
  }
}

function requireText(value: string | undefined, message: string): string {
  if (!value || value.trim().length === 0) throw new NavigationRejection("bad_input", message);
  return value;
}

interface OperationCall {
  state: NavigationState;
  target: NavigationTarget;
  params: LspNavigationParams;
  lspService: LspNavigationService;
  position: NavigationPosition;
}

type OperationHandler = (call: OperationCall) => Promise<RuntimeValue>;

type WorkspaceSymbolResponse = Awaited<ReturnType<LspNavigationService["workspaceSymbol"]>>;

function navigableWorkspaceSymbols(raw: WorkspaceSymbolResponse): SymbolNode[] {
  return (Array.isArray(raw) ? raw : [raw]).filter(
    (s) => isRuntimeObject(s) && s !== null && (!s.kind || NAVIGABLE_SYMBOL_KINDS.has(s.kind)),
  );
}

function objectWorkspaceSymbols(raw: WorkspaceSymbolResponse): SymbolNode[] {
  return (Array.isArray(raw) ? raw : [raw]).filter((s) => isRuntimeObject(s) && s !== null);
}

async function retryWorkspaceSymbolWithoutProject(call: OperationCall, query: string) {
  const { lspService, target } = call;
  await openFileBestEffort(lspService, target.filePath);
  await new Promise((resolve) => setTimeout(resolve, 120));
  const retryRaw = await lspService.workspaceSymbol(query, target.filePath);
  return dedupeWorkspaceSymbols(objectWorkspaceSymbols(retryRaw));
}

async function runWorkspaceSymbol(call: OperationCall): Promise<SymbolNode[]> {
  const { state, target, lspService } = call;
  const scopedPath = workspaceScopedPath(target);
  state.supported = operationSupportStatus(
    target.operation,
    await lspService.getOperationSupport(scopedPath),
  );
  if (state.supported === false) {
    throw new NavigationRejection(
      "unsupported",
      "Active LSP server does not advertise support for workspace_symbol",
    );
  }
  const query = requireText(call.params.query, "query parameter required for workspace_symbol");
  if (target.rawPath) await openFileBestEffort(lspService, target.filePath);
  try {
    const raw = await lspService.workspaceSymbol(query, scopedPath);
    return dedupeWorkspaceSymbols(navigableWorkspaceSymbols(raw)).slice(0, 15);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (target.rawPath && /No Project/i.test(msg)) {
      return retryWorkspaceSymbolWithoutProject(call, query);
    }
    throw err;
  }
}

async function runFindSymbol(call: OperationCall) {
  const { params } = call;
  const query = requireText(params.query, "query parameter required for find_symbol");
  // SAFETY: The tool schema or typed LSP producer establishes this shape; consumers validate optional response fields before use.
  const symbols = (await call.lspService.documentSymbol(call.target.filePath)) as SymbolNode[];
  return findSymbolMatches(symbols, query, {
    maxResults: Math.max(1, Math.min(100, params.max_results ?? 20)),
    topLevelOnly: params.top_level_only ?? false,
    exactMatch: params.exact_match ?? false,
    kinds: new Set((params.kinds ?? []).map((kind) => kind.trim().toLowerCase()).filter(Boolean)),
  });
}

async function reopenTouchedFiles(lspService: LspNavigationService, files: readonly string[]) {
  for (const touchedFile of files) {
    try {
      await openFileBestEffort(lspService, touchedFile, false);
    } catch {}
  }
}

async function runRename(call: OperationCall) {
  const { lspService, target, params, position } = call;
  const newName = requireText(params.new_name, "new_name parameter required for rename");
  const edit = await lspService.rename(target.filePath, position.line, position.character, newName);
  if (!edit) return null;
  if (!params.apply) {
    return { applied: false, summary: summarizeWorkspaceEdit(edit, target.cwd), edit };
  }
  const applied = await applyWorkspaceEdit(edit, target.cwd, {
    mutationContext: call.state.mutationContext,
  });
  await reopenTouchedFiles(lspService, applied.files);
  return { applied: true, ...applied };
}

async function runRenameFile(call: OperationCall) {
  const { lspService, target, params } = call;
  const newFilePath = requireText(
    params.new_file_path,
    "new_file_path parameter required for rename_file",
  );
  const { mutationContext } = call.state;
  const result = await lspService.renameFile(
    target.filePath,
    resolveTargetPath(newFilePath, target.cwd),
    {
      cwd: target.cwd,
      apply: params.apply ?? false,
      ...includePropertiesWhen(mutationContext, () => ({ mutationContext })),
    },
  );
  if (result.applied) await reopenTouchedFiles(lspService, result.files ?? []);
  return result;
}

async function runExecuteCommand(call: OperationCall) {
  const { lspService, params } = call;
  const command = requireText(params.command, "command parameter required for execute_command");
  const scopedPath = workspaceScopedPath(call.target);
  const advertised = await lspService.getAdvertisedCommands(scopedPath);
  const isAdvertised = advertised.includes(command);
  if (params.apply !== true) {
    return {
      executed: false,
      dryRun: true,
      command,
      advertised: isAdvertised,
      advertisedCommands: advertised,
      note: isAdvertised
        ? "Command is advertised. Re-run with apply:true to execute."
        : "Command is NOT advertised by the active server; execution would be refused.",
    };
  }
  if (!isAdvertised) {
    throw new NavigationRejection(
      "unsupported",
      `command "${command}" is not advertised by the active LSP server (advertised: ${advertised.join(", ") || "none"})`,
    );
  }
  return lspService.executeCommand(
    scopedPath,
    command,
    params.command_arguments,
    call.state.mutationContext,
  );
}

function requireCallHierarchyItem(
  call: OperationCall,
  toolOperation: string,
): LSPCallHierarchyItem {
  const item = call.params.call_hierarchy_item;
  if (!item) {
    throw new NavigationRejection(
      "bad_input",
      `call_hierarchy_item parameter required for ${toolOperation}`,
    );
  }
  return item;
}

const OPERATION_HANDLERS = new Map<LspNavigationOperation, OperationHandler>([
  [
    "definition",
    ({ lspService, target, position }) =>
      lspService.definition(target.filePath, position.line, position.character),
  ],
  [
    "typeDefinition",
    ({ lspService, target, position }) =>
      lspService.typeDefinition(target.filePath, position.line, position.character),
  ],
  [
    "declaration",
    ({ lspService, target, position }) =>
      lspService.declaration(target.filePath, position.line, position.character),
  ],
  [
    "references",
    ({ lspService, target, position }) =>
      lspService.references(target.filePath, position.line, position.character),
  ],
  [
    "hover",
    ({ lspService, target, position }) =>
      lspService.hover(target.filePath, position.line, position.character),
  ],
  [
    "signatureHelp",
    ({ lspService, target, position }) =>
      lspService.signatureHelp(target.filePath, position.line, position.character),
  ],
  ["documentSymbol", ({ lspService, target }) => lspService.documentSymbol(target.filePath)],
  ["findSymbol", runFindSymbol],
  ["workspaceSymbol", runWorkspaceSymbol],
  [
    "codeAction",
    ({ lspService, target, position }) =>
      lspService.codeAction(
        target.filePath,
        position.line,
        position.character,
        position.endLine,
        position.endCharacter,
      ),
  ],
  ["rename", runRename],
  ["rename_file", runRenameFile],
  [
    "implementation",
    ({ lspService, target, position }) =>
      lspService.implementation(target.filePath, position.line, position.character),
  ],
  [
    "prepareCallHierarchy",
    ({ lspService, target, position }) =>
      lspService.prepareCallHierarchy(target.filePath, position.line, position.character),
  ],
  ["executeCommand", runExecuteCommand],
  [
    "incomingCalls",
    (call) => call.lspService.incomingCalls(requireCallHierarchyItem(call, "incoming_calls")),
  ],
  [
    "outgoingCalls",
    (call) => call.lspService.outgoingCalls(requireCallHierarchyItem(call, "outgoing_calls")),
  ],
]);

function isEmptyResult(result: RuntimeValue): boolean {
  return !result || (Array.isArray(result) && result.length === 0);
}

async function documentSymbolFallback(call: OperationCall) {
  const { lspService, target, params } = call;
  const content = await nodeFs.promises.readFile(target.filePath, "utf-8");
  const token =
    params.line && params.character
      ? tokenAtPosition(content, params.line, params.character)
      : undefined;
  if (!token) return [];
  // SAFETY: The tool schema or typed LSP producer establishes this shape; consumers validate optional response fields before use.
  const docSymbols = (await lspService.documentSymbol(target.filePath)) as SymbolNode[];
  return pickLocalSymbolLocation(docSymbols, token, target.filePath);
}

interface OperationOutcome {
  result: RuntimeValue;
  usedDocumentSymbolFallback: boolean;
}

async function performOperation(call: OperationCall): Promise<OperationOutcome> {
  const { target } = call;
  const handler = OPERATION_HANDLERS.get(target.operation);
  const runOnce = async (): Promise<RuntimeValue> => (handler ? handler(call) : []);
  let result = await runOnce();
  if (
    isEmptyResult(result) &&
    target.needsFilePath &&
    RETRY_ON_EMPTY_OPERATIONS.has(target.operation)
  ) {
    await openFileBestEffort(call.lspService, target.filePath, true);
    result = await runOnce();
  }
  if (isEmptyResult(result) && target.needsFilePath && target.operation === "definition") {
    const locations = await documentSymbolFallback(call);
    if (locations.length > 0) return { result: locations, usedDocumentSymbolFallback: true };
  }
  return { result, usedDocumentSymbolFallback: false };
}

function resultFlagIsFalse(result: RuntimeValue, key: string): boolean {
  return Boolean(result) && isObjectRecord(result) && key in result && result[key] === false;
}

function mutationOutcomeFor(operation: LspNavigationOperation, result: RuntimeValue) {
  if (operation === "rename_file" && resultFlagIsFalse(result, "applied")) return "failed";
  if (operation === "executeCommand" && resultFlagIsFalse(result, "executed")) return "failed";
  return "skipped";
}

function recordMutationSummary(
  state: NavigationState,
  operation: LspNavigationOperation,
  result: RuntimeValue,
) {
  const { mutationContext } = state;
  if (!mutationContext || !state.requestedApply || mutationContext.summaryEmitted) return;
  recordLspMutationOutcome(mutationContext, mutationOutcomeFor(operation, result));
}

function rejectionResult(
  state: NavigationState,
  target: NavigationTarget,
  rejection: NavigationRejection,
) {
  const { operation, filePath } = target;
  if (rejection.failure === "unsupported") {
    return finalizeNavigation(
      state,
      { ...navigationError(rejection.message), details: unsupportedDetails(operation) },
      failedMeta(operation, filePath, "unsupported"),
    );
  }
  return finalizeNavigation(
    state,
    { ...navigationError(rejection.message), details: {} },
    failedMeta(operation, filePath, "bad_input"),
  );
}

function lspErrorResult(state: NavigationState, target: NavigationTarget, message: string) {
  return finalizeNavigation(
    state,
    { ...navigationError(`LSP error: ${message}`), details: {} },
    failedMeta(target.operation, target.filePath, "lsp_error"),
  );
}

function navigationOutputText(
  call: OperationCall,
  outcome: OperationOutcome,
  actionStats: ReturnType<typeof classifyCodeActions> | null,
): string {
  const { target, params, state } = call;
  const { operation } = target;
  const { result } = outcome;
  const isEmpty = isEmptyResult(result);
  const fileCtx = target.filePath ? " at " + path.basename(target.filePath) : "";
  const lineCtx = params.line ? ":" + params.line + ":" + params.character : "";
  const lines = [
    isEmpty
      ? "No results for " + target.toolOperation + fileCtx + lineCtx
      : JSON.stringify(modelResult(operation, result, state.requestedApply)),
  ];
  if (isEmpty && operation === "workspaceSymbol" && !target.rawPath) {
    lines.push("Hint: provide path to scope workspace_symbol to the active language server/root.");
  }
  if (outcome.usedDocumentSymbolFallback) {
    lines.push("Note: served from document_symbol fallback due to empty primary result.");
  }
  if (operation === "references" && Array.isArray(result) && result.length <= 2) {
    lines.push(
      "Hint: references from usage sites can be partial; retry from the symbol definition for broader cross-file results.",
    );
  }
  if (actionStats?.quickfix === 0 && actionStats.refactor > 0) {
    lines.push("Note: no diagnostic quick fixes returned; refactor-only actions available.");
  }
  return lines.join("\n");
}

function resultCountOf(result: RuntimeValue): number {
  if (Array.isArray(result)) return result.length;
  return result ? 1 : 0;
}

function successFailureKind(isEmpty: boolean, usedDocumentSymbolFallback: boolean): string {
  if (isEmpty) return "empty_result";
  return usedDocumentSymbolFallback ? "fallback_success" : "success";
}

function operationSuccessResult(call: OperationCall, outcome: OperationOutcome) {
  const { state, target } = call;
  const { operation } = target;
  const { result } = outcome;
  const isEmpty = isEmptyResult(result);
  const actionStats =
    operation === "codeAction" && Array.isArray(result) ? classifyCodeActions(result) : null;
  const output = navigationOutputText(call, outcome, actionStats);
  const resultCount = resultCountOf(result);
  const searchReads = collectSearchReadsForOperation(
    operation,
    result,
    call.params.call_hierarchy_item,
  );
  return finalizeNavigation(
    state,
    {
      content: [{ type: "text" as const, text: output }],
      details: {
        operation,
        supported: state.supported,
        searchReads: searchReads.length > 0 ? searchReads : undefined,
        emptyReason: isEmpty ? emptyReasonForOperation(operation) : undefined,
        codeActionKinds: actionStats ?? undefined,
        columnResolution:
          state.columnResolution?.strategy === "explicit" ? undefined : state.columnResolution,
        resultCount,
      },
    },
    {
      operation,
      filePath: reportedFilePath(target),
      failureKind: successFailureKind(isEmpty, outcome.usedDocumentSymbolFallback),
      resultCount,
    },
  );
}

async function runNavigationOperation(call: OperationCall) {
  let outcome: OperationOutcome;
  try {
    outcome = await performOperation(call);
    recordMutationSummary(call.state, call.target.operation, outcome.result);
  } catch (err) {
    if (err instanceof NavigationRejection) return rejectionResult(call.state, call.target, err);
    return lspErrorResult(
      call.state,
      call.target,
      err instanceof Error ? err.message : String(err),
    );
  }
  return operationSuccessResult(call, outcome);
}

async function navigate(
  state: NavigationState,
  target: NavigationTarget,
  params: LspNavigationParams,
) {
  const lspService = getLSPService();
  if (target.operation === "capabilities") return reportCapabilities(state, target, lspService);
  if (target.operation === "workspaceDiagnostics") {
    return reportWorkspaceDiagnostics(state, target, lspService);
  }
  const rejected = await rejectUnusableFileTarget(state, target, lspService);
  if (rejected) return rejected;
  const position = await resolveNavigationPosition(state, target, params);
  return runNavigationOperation({ state, target, params, lspService, position });
}

function createMutationContext(
  toolCallId: string,
  cwd: string,
  getFlag: NavigationFlag,
  mutationDeps: MutationDeps | undefined,
): LspMutationContext {
  return {
    cwd,
    correlationId: newLspMutationCorrelationId(toolCallId),
    tool: "lsp_navigation",
    source: "lsp-edit",
    ...mutationDeps,
    readGuard: getFlag("no-read-guard", cwd) ? undefined : mutationDeps?.readGuard,
  };
}

export function createLspNavigationTool(getFlag: NavigationFlag, mutationDeps?: MutationDeps) {
  return {
    name: "lsp_navigation" as const,
    label: "Navigate code with LSP",
    description: LSP_NAVIGATION_DESCRIPTION,
    promptSnippet: "Find definitions, references, and hover info via LSP",
    renderResult: renderLspNavigationResult,
    parameters: LSP_NAVIGATION_PARAMETERS,
    async execute(
      _toolCallId: string,
      params: LspNavigationParams,
      _signal: AbortSignal,
      _onUpdate: RuntimeValue,
      ctx: { cwd?: string },
    ) {
      const state: NavigationState = {
        startedAt: Date.now(),
        supported: null,
        diagnosticsMode: "unknown",
        requestedApply: false,
      };
      if (getFlag("no-lsp", ctx.cwd)) {
        return finalizeNavigation(
          state,
          navigationError(LSP_DISABLED_TEXT),
          failedMeta("precheck", "(workspace)", "lsp_disabled"),
        );
      }
      const normalizedOperation = normalizeOperation(params.operation);
      if (!isToolOperation(normalizedOperation)) {
        return invalidOperationResult(state, params.operation, normalizedOperation);
      }
      const operation = INTERNAL_OPERATION[normalizedOperation];
      const cwd = nonEmptyOr(ctx.cwd, ".");
      state.modelOperation = normalizedOperation;
      state.requestedApply = params.apply === true;
      if (state.requestedApply && MUTATING_OPERATIONS.has(operation)) {
        state.mutationContext = createMutationContext(_toolCallId, cwd, getFlag, mutationDeps);
      }

      const rawPath = params.path;
      const needsFilePath = !WORKSPACE_SCOPED_OPERATIONS.has(operation);
      if (needsFilePath && (!rawPath || rawPath.trim().length === 0)) {
        return finalizeNavigation(
          state,
          navigationError(`path is required for ${normalizedOperation}`),
          failedMeta(operation, "(workspace)", "missing_file_path"),
        );
      }
      const filePath = resolveTargetPath(rawPath, cwd);
      const target: NavigationTarget = {
        toolOperation: normalizedOperation,
        operation,
        rawPath,
        filePath,
        filePathIsDirectory: await isDirectoryPath(filePath),
        needsFilePath,
        cwd,
      };
      return navigate(state, target, params);
    },
  };
}
