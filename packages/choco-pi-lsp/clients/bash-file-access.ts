import { stat } from "node:fs/promises";
import * as path from "node:path";
import { FS_FAN_OUT_LIMIT, filterBounded } from "./bounded-map.ts";
import { isReadableSourceFile } from "./file-kinds.ts";
import { countFileLines } from "./read-guard-tool-lines.ts";
import type { SearchReadLocation } from "./search-read-registration.ts";

export interface ReadSpan {
  filePath: string;
  offset: number;
  limit: number;
}

function stripQuotes(token: string): string {
  if (token.length >= 2) {
    const first = token[0];
    const last = token[token.length - 1];
    if ((first === "'" && last === "'") || (first === '"' && last === '"')) {
      return token.slice(1, -1);
    }
  }
  return token;
}

const ANSI_ESCAPE_SEQUENCE = new RegExp(`${String.fromCodePoint(0x1b)}\\[[0-9;?]*[ -/]*[@-~]`, "g");

function stripAnsi(value: string): string {
  return value.replace(ANSI_ESCAPE_SEQUENCE, "");
}

export interface ShellCommandSegment {
  tokens: string[];
  unsupported: boolean;
}

type ShellQuote = "single" | "double";

interface ShellTokenizer {
  readonly command: string;
  readonly segments: ShellCommandSegment[];
  index: number;
  tokens: string[];
  word: string;
  quote: ShellQuote | undefined;
  escaped: boolean;
  unsupported: boolean;
  atTokenStart: boolean;
}

const ESCAPABLE_AFTER_BACKSLASH = /[\s\\'";$|&<>]/;
const SEGMENT_SEPARATORS = new Set([";", "\n", "|", "&"]);

function flushShellWord(tokenizer: ShellTokenizer): void {
  if (tokenizer.word) tokenizer.tokens.push(tokenizer.word);
  tokenizer.word = "";
  tokenizer.atTokenStart = true;
}

function flushShellSegment(tokenizer: ShellTokenizer): void {
  flushShellWord(tokenizer);
  if (tokenizer.tokens.length > 0 || tokenizer.unsupported) {
    tokenizer.segments.push({ tokens: tokenizer.tokens, unsupported: tokenizer.unsupported });
  }
  tokenizer.tokens = [];
  tokenizer.unsupported = false;
  tokenizer.atTokenStart = true;
}

function consumeSingleQuoted(tokenizer: ShellTokenizer, ch: string): void {
  if (ch === "'") tokenizer.quote = undefined;
  else tokenizer.word += ch;
}

function consumeDoubleQuoted(tokenizer: ShellTokenizer, ch: string): void {
  if (tokenizer.escaped) {
    tokenizer.word += ch;
    tokenizer.escaped = false;
  } else if (ch === "\\") {
    tokenizer.escaped = true;
  } else if (ch === '"') {
    tokenizer.quote = undefined;
  } else {
    tokenizer.word += ch;
  }
}

function consumeEscaped(tokenizer: ShellTokenizer, ch: string): void {
  if (ch !== "\n") tokenizer.word += ch;
  tokenizer.escaped = false;
  tokenizer.atTokenStart = false;
}

function startShellEscape(tokenizer: ShellTokenizer, next: string): void {
  if (next === "\n" || ESCAPABLE_AFTER_BACKSLASH.test(next)) tokenizer.escaped = true;
  else tokenizer.word += "\\";
  tokenizer.atTokenStart = false;
}

function openShellQuote(tokenizer: ShellTokenizer, quote: ShellQuote): void {
  tokenizer.quote = quote;
  tokenizer.atTokenStart = false;
}

function skipShellComment(tokenizer: ShellTokenizer): void {
  const { command } = tokenizer;
  while (tokenizer.index + 1 < command.length && command[tokenizer.index + 1] !== "\n") {
    tokenizer.index += 1;
  }
}

function endShellSegment(tokenizer: ShellTokenizer, ch: string, next: string): void {
  flushShellWord(tokenizer);
  const isOperatorChar = ch === "|" || ch === "&";
  if (isOperatorChar && next === ch) tokenizer.index += 1;
  else if (isOperatorChar) tokenizer.unsupported = true;
  flushShellSegment(tokenizer);
}

function consumeUnquoted(tokenizer: ShellTokenizer, ch: string): void {
  const next = tokenizer.command.charAt(tokenizer.index + 1);
  if (ch === "\\") {
    startShellEscape(tokenizer, next);
  } else if (ch === "'") {
    openShellQuote(tokenizer, "single");
  } else if (ch === '"') {
    openShellQuote(tokenizer, "double");
  } else if (ch === "#" && tokenizer.atTokenStart) {
    skipShellComment(tokenizer);
  } else if (/\s/.test(ch)) {
    flushShellWord(tokenizer);
  } else if (SEGMENT_SEPARATORS.has(ch)) {
    endShellSegment(tokenizer, ch, next);
  } else if (ch === "<" || ch === ">") {
    flushShellWord(tokenizer);
    tokenizer.unsupported = true;
  } else {
    tokenizer.word += ch;
    tokenizer.atTokenStart = false;
  }
}

function consumeShellChar(tokenizer: ShellTokenizer): void {
  const ch = tokenizer.command.charAt(tokenizer.index);
  if (tokenizer.quote === "single") consumeSingleQuoted(tokenizer, ch);
  else if (tokenizer.quote === "double") consumeDoubleQuoted(tokenizer, ch);
  else if (tokenizer.escaped) consumeEscaped(tokenizer, ch);
  else consumeUnquoted(tokenizer, ch);
}

export function tokenizeShellCommand(command: string): ShellCommandSegment[] {
  const tokenizer: ShellTokenizer = {
    command,
    segments: [],
    index: 0,
    tokens: [],
    word: "",
    quote: undefined,
    escaped: false,
    unsupported: false,
    atTokenStart: true,
  };
  for (; tokenizer.index < command.length; tokenizer.index += 1) consumeShellChar(tokenizer);
  if (tokenizer.quote || tokenizer.escaped) tokenizer.unsupported = true;
  flushShellSegment(tokenizer);
  return tokenizer.segments;
}

function resolveCandidate(token: string, cwd: string): string | null {
  const cleaned = stripQuotes(token);
  if (!cleaned || cleaned.startsWith("-") || !isReadableSourceFile(cleaned)) {
    return null;
  }
  return path.isAbsolute(cleaned) ? cleaned : path.resolve(cwd, cleaned);
}

function parseCountFlag(token: string): number | undefined {
  const digits = token.replace(/^-n?/, "").replace(/[^0-9]/g, "");
  if (!digits) return undefined;
  const n = Number.parseInt(digits, 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function commandSegments(command: string): string[][] {
  return tokenizeShellCommand(command).map((segment) => segment.tokens);
}

interface QuoteState {
  quote: ShellQuote | undefined;
  escaped: boolean;
}

function consumeDoubleQuotedRedirectChar(state: QuoteState, ch: string): void {
  if (state.escaped) state.escaped = false;
  else if (ch === "\\") state.escaped = true;
  else if (ch === '"') state.quote = undefined;
}

function consumedByQuoting(state: QuoteState, ch: string): boolean {
  if (state.quote === "single") {
    if (ch === "'") state.quote = undefined;
    return true;
  }
  if (state.quote === "double") {
    consumeDoubleQuotedRedirectChar(state, ch);
    return true;
  }
  if (state.escaped) {
    state.escaped = false;
    return true;
  }
  if (ch === "\\") {
    state.escaped = true;
    return true;
  }
  if (ch === "'" || ch === '"') {
    state.quote = ch === "'" ? "single" : "double";
    return true;
  }
  return false;
}

function skipWhitespaceAfter(command: string, index: number): number {
  let i = index;
  while (i + 1 < command.length && /\s/.test(command[i + 1])) i += 1;
  return i;
}

const REDIRECT_TARGET_TERMINATORS = new Set([";", "|", "&"]);

interface RedirectTarget {
  target: string;
  end: number;
}

function readRedirectTarget(command: string, redirectIndex: number): RedirectTarget {
  let i = skipWhitespaceAfter(command, redirectIndex);
  if (command[i + 1] === ">") i += 1;
  i = skipWhitespaceAfter(command, i);
  let target = "";
  for (i += 1; i < command.length; i += 1) {
    const next = command[i];
    if (/\s/.test(next) || REDIRECT_TARGET_TERMINATORS.has(next)) return { target, end: i - 1 };
    target += next;
  }
  return { target, end: i };
}

function extractRedirectTargets(command: string): string[] {
  const targets: string[] = [];
  const state: QuoteState = { quote: undefined, escaped: false };
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (consumedByQuoting(state, ch) || ch !== ">") continue;
    const redirect = readRedirectTarget(command, i);
    i = redirect.end;
    if (redirect.target) targets.push(redirect.target);
  }
  return targets;
}

interface ReadableFile {
  abs: string;
  total: number;
}

async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function resolveReadableFile(token: string, cwd: string): Promise<ReadableFile | null> {
  const abs = resolveCandidate(token, cwd);
  if (!abs || !(await isRegularFile(abs))) return null;
  return { abs, total: await countFileLines(abs) };
}

interface ReadSpanCollector {
  readonly cwd: string;
  readonly spans: ReadSpan[];
  readonly seen: Set<string>;
}

function addResolvedReadSpan(
  collector: ReadSpanCollector,
  file: ReadableFile,
  start: number,
  count: number,
): void {
  const offset = Math.min(Math.max(1, start), file.total);
  const limit = Math.min(count, file.total - offset + 1);
  if (limit < 1) return;
  const key = `${file.abs}:${offset}:${limit}`;
  if (collector.seen.has(key)) return;
  collector.seen.add(key);
  collector.spans.push({ filePath: file.abs, offset, limit });
}

async function addReadSpan(
  collector: ReadSpanCollector,
  token: string,
  start: number,
  count: number,
): Promise<void> {
  const file = await resolveReadableFile(token, collector.cwd);
  if (file) addResolvedReadSpan(collector, file, start, count);
}

async function collectWholeFileReads(collector: ReadSpanCollector, args: string[]): Promise<void> {
  for (const arg of args) await addReadSpan(collector, arg, 1, Number.MAX_SAFE_INTEGER);
}

interface HeadTailArgs {
  count: number | undefined;
  files: string[];
}

function parseHeadTailArgs(args: string[]): HeadTailArgs {
  let count: number | undefined;
  const files: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "-n" || arg === "-c") {
      const next = args[i + 1];
      if (next !== undefined) {
        count = parseCountFlag(next) ?? count;
        i++;
      }
    } else if (/^-n?\d+$/.test(arg)) {
      count = parseCountFlag(arg) ?? count;
    } else if (!arg.startsWith("-")) {
      files.push(arg);
    }
  }
  return { count, files };
}

async function collectHeadTailReads(
  collector: ReadSpanCollector,
  args: string[],
  verb: string,
): Promise<void> {
  const { count, files } = parseHeadTailArgs(args);
  const lineCount = count ?? 10;
  for (const fileArg of files) {
    const file = await resolveReadableFile(fileArg, collector.cwd);
    if (!file) continue;
    const start = verb === "head" ? 1 : file.total - lineCount + 1;
    addResolvedReadSpan(collector, file, start, lineCount);
  }
}

function findSedPrintRange(args: string[]): { start: number; end: number } | undefined {
  for (const arg of args) {
    const match = /^(\d+),(\d+)p$/.exec(stripQuotes(arg));
    if (match) {
      return { start: Number.parseInt(match[1], 10), end: Number.parseInt(match[2], 10) };
    }
  }
  return undefined;
}

async function collectSedRangeReads(collector: ReadSpanCollector, args: string[]): Promise<void> {
  if (args.includes("-i")) return;
  const range = findSedPrintRange(args);
  if (!range) return;
  for (const arg of args) {
    await addReadSpan(collector, arg, range.start, range.end - range.start + 1);
  }
}

type ReadCommandCollector = (
  collector: ReadSpanCollector,
  args: string[],
  verb: string,
) => Promise<void>;

const READ_COMMAND_COLLECTORS = new Map<string, ReadCommandCollector>([
  ["cat", collectWholeFileReads],
  ["bat", collectWholeFileReads],
  ["less", collectWholeFileReads],
  ["more", collectWholeFileReads],
  ["nl", collectWholeFileReads],
  ["head", collectHeadTailReads],
  ["tail", collectHeadTailReads],
  ["sed", collectSedRangeReads],
]);

export async function extractReadPathsFromCommand(
  command: string,
  cwd: string,
): Promise<ReadSpan[]> {
  const collector: ReadSpanCollector = { cwd, spans: [], seen: new Set<string>() };
  for (const tokens of commandSegments(command)) {
    if (tokens.length === 0) continue;
    const verb = path.basename(tokens[0] ?? "");
    await READ_COMMAND_COLLECTORS.get(verb)?.(collector, tokens.slice(1), verb);
  }
  return collector.spans;
}

function grepHasLineNumbers(args: string[]): boolean {
  return args.some((arg) => {
    const token = stripQuotes(arg);
    if (token === "--line-number") return true;
    if (!token.startsWith("-") || token.startsWith("--")) return false;
    return token.slice(1).includes("n");
  });
}

const GREP_OPTIONS_WITH_VALUE = new Set([
  "-e",
  "-f",
  "-m",
  "-A",
  "-B",
  "-C",
  "--regexp",
  "--file",
  "--max-count",
  "--after-context",
  "--before-context",
  "--context",
]);

function extractGrepSearchCandidates(args: string[], cwd: string): string[] {
  const candidates: string[] = [];
  let patternSeen = false;
  let endOfOptions = false;
  for (let i = 0; i < args.length; i++) {
    const token = stripQuotes(args[i]);
    if (!endOfOptions && token === "--") {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && GREP_OPTIONS_WITH_VALUE.has(token)) {
      i++;
      continue;
    }
    if (!endOfOptions && /^-[ef].+/.test(token)) continue;
    if (!endOfOptions && token.startsWith("-")) continue;
    if (!patternSeen) {
      patternSeen = true;
      continue;
    }
    const abs = resolveCandidate(token, cwd);
    if (abs) candidates.push(abs);
  }
  return candidates;
}

function parseGrepLineWithFile(line: string, cwd: string): SearchReadLocation | undefined {
  const match = /^(.*?):(\d+):/.exec(stripAnsi(line));
  if (!match) return undefined;
  const lineNumber = Number.parseInt(match[2], 10);
  if (!Number.isFinite(lineNumber) || lineNumber < 1) return undefined;
  const abs = resolveCandidate(match[1], cwd);
  if (!abs) return undefined;
  return { file: abs, startLine: lineNumber, endLine: lineNumber };
}

function parseGrepLineWithoutFile(line: string, file: string): SearchReadLocation | undefined {
  const match = /^(\d+):/.exec(stripAnsi(line));
  if (!match) return undefined;
  const lineNumber = Number.parseInt(match[1], 10);
  if (!Number.isFinite(lineNumber) || lineNumber < 1) return undefined;
  return { file, startLine: lineNumber, endLine: lineNumber };
}

async function regularFiles(candidates: readonly string[]): Promise<Set<string>> {
  const unique = [...new Set(candidates)];
  return new Set(await filterBounded(unique, FS_FAN_OUT_LIMIT, isRegularFile));
}

async function collectGrepCommandFiles(command: string, cwd: string) {
  const candidates: string[] = [];
  let hasLineNumberGrep = false;
  for (const tokens of commandSegments(command)) {
    const verb = path.basename(stripQuotes(tokens[0] ?? ""));
    if (verb !== "grep" && verb !== "egrep" && verb !== "fgrep") continue;
    const args = tokens.slice(1);
    if (!grepHasLineNumbers(args)) continue;
    hasLineNumberGrep = true;
    for (const candidate of extractGrepSearchCandidates(args, cwd)) candidates.push(candidate);
  }
  if (!hasLineNumberGrep) return { hasLineNumberGrep, files: new Set<string>() };
  const regular = await regularFiles(candidates);
  return { hasLineNumberGrep, files: new Set(candidates.filter((file) => regular.has(file))) };
}

function dedupePushSearchRead(
  out: SearchReadLocation[],
  seen: Set<string>,
  loc: SearchReadLocation | undefined,
): void {
  if (!loc) return;
  const key = `${loc.file}:${loc.startLine}:${loc.endLine ?? loc.startLine}`;
  if (seen.has(key)) return;
  seen.add(key);
  out.push(loc);
}

async function parseGrepOutputSearchReads(
  output: string,
  cwd: string,
  singleFile?: string,
): Promise<SearchReadLocation[]> {
  const parsed: Array<{ withFile?: SearchReadLocation; withoutFile?: SearchReadLocation }> = [];
  for (const rawLine of output.split(/\r?\n/)) {
    if (!rawLine) continue;
    parsed.push({
      withFile: parseGrepLineWithFile(rawLine, cwd),
      withoutFile: singleFile ? parseGrepLineWithoutFile(rawLine, singleFile) : undefined,
    });
  }
  const regular = await regularFiles(
    parsed.flatMap((entry) => (entry.withFile ? [entry.withFile.file] : [])),
  );
  const out: SearchReadLocation[] = [];
  const seen = new Set<string>();
  for (const { withFile, withoutFile } of parsed) {
    if (withFile && regular.has(withFile.file)) dedupePushSearchRead(out, seen, withFile);
    dedupePushSearchRead(out, seen, withoutFile);
  }
  return out;
}

export async function extractGrepSearchReadsFromOutput(
  command: string,
  cwd: string,
  output: string,
): Promise<SearchReadLocation[]> {
  const { hasLineNumberGrep, files } = await collectGrepCommandFiles(command, cwd);
  if (!hasLineNumberGrep) return [];
  const singleFile = files.size === 1 ? [...files][0] : undefined;
  return parseGrepOutputSearchReads(output, cwd, singleFile);
}

function nonFlagArgs(args: string[]): string[] {
  return args.filter((arg) => !arg.startsWith("-"));
}

function lastNonFlagArg(args: string[]): string[] {
  const last = nonFlagArgs(args).at(-1);
  return last === undefined ? [] : [last];
}

function gitWrittenFileArgs(args: string[]): string[] {
  const subcommand = args[0];
  if (subcommand === "mv") return lastNonFlagArg(args.slice(1));
  if (subcommand !== "checkout" && subcommand !== "restore") return [];
  const dashDash = args.indexOf("--");
  if (dashDash >= 0) return args.slice(dashDash + 1);
  return subcommand === "restore" ? nonFlagArgs(args.slice(1)) : [];
}

const WRITTEN_FILE_ARGS = new Map<string, (args: string[]) => string[]>([
  ["tee", nonFlagArgs],
  ["touch", nonFlagArgs],
  ["sed", (args) => (args.includes("-i") ? args : [])],
  ["cp", lastNonFlagArg],
  ["mv", lastNonFlagArg],
  ["install", lastNonFlagArg],
  ["git", gitWrittenFileArgs],
]);

export function extractWrittenPathsFromCommand(command: string, cwd: string): string[] {
  const out = new Set<string>();
  const add = (token: string) => {
    const abs = resolveCandidate(token, cwd);
    if (abs) out.add(abs);
  };

  if (commandSegments(command).some((tokens) => tokens.length > 0)) {
    for (const target of extractRedirectTargets(command)) add(target);
  }
  for (const tokens of commandSegments(command)) {
    if (tokens.length === 0) continue;
    const verb = path.basename(tokens[0] ?? "");
    const fileArgs = WRITTEN_FILE_ARGS.get(verb)?.(tokens.slice(1)) ?? [];
    for (const fileArg of fileArgs) add(fileArg);
  }

  return Array.from(out);
}

function moveSourceArgs(args: string[]): string[] {
  const files = nonFlagArgs(args);
  return files.length >= 2 ? files.slice(0, -1) : [];
}

function gitDeletedFileArgs(args: string[]): string[] {
  if (args[0] === "mv") return moveSourceArgs(args.slice(1));
  if (args[0] !== "rm") return [];
  const rmArgs = args.slice(1);
  const dashDash = rmArgs.indexOf("--");
  return dashDash >= 0 ? rmArgs.slice(dashDash + 1) : nonFlagArgs(rmArgs);
}

const DELETED_FILE_ARGS = new Map<string, (args: string[]) => string[]>([
  ["rm", nonFlagArgs],
  ["git", gitDeletedFileArgs],
  ["mv", moveSourceArgs],
]);

export function extractDeletedPathsFromCommand(command: string, cwd: string): string[] {
  const out = new Set<string>();
  for (const tokens of commandSegments(command)) {
    if (tokens.length === 0) continue;
    const verb = path.basename(tokens[0] ?? "");
    const fileArgs = DELETED_FILE_ARGS.get(verb)?.(tokens.slice(1)) ?? [];
    for (const fileArg of fileArgs) {
      const abs = resolveCandidate(fileArg, cwd);
      if (abs) out.add(abs);
    }
  }
  return Array.from(out);
}
