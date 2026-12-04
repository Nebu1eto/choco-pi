import { pathExists, resolvePath } from "./paths.ts";

const DISCOVERY_COMMANDS = new Set([
  "ls",
  "find",
  "rg",
  "grep",
  "fd",
  "tree",
  "cat",
  "sed",
  "head",
  "tail",
]);

const PATTERN_FIRST_COMMANDS = new Set(["rg", "grep"]);

const FILE_OPERAND_COMMANDS = new Set(["cat", "head", "tail"]);

const SEPARATOR_CHARS = new Set([";", "|", "&"]);

type TokenizerState = {
  parts: string[];
  current: string;
  quote: string;
  escaped: boolean;
};

function flushToken(state: TokenizerState): void {
  if (!state.current) return;
  state.parts.push(state.current);
  state.current = "";
}

function appendQuoted(state: TokenizerState, char: string): void {
  if (char === state.quote) state.quote = "";
  else state.current += char;
}

function tokenizeChar(state: TokenizerState, char: string): void {
  if (state.escaped) {
    state.current += char;
    state.escaped = false;
    return;
  }
  if (char === "\\" && state.quote !== "'") {
    state.escaped = true;
    return;
  }
  if (state.quote) {
    appendQuoted(state, char);
    return;
  }
  if (char === "'" || char === '"') {
    state.quote = char;
    return;
  }
  if (/\s/.test(char)) {
    flushToken(state);
    return;
  }
  if (SEPARATOR_CHARS.has(char)) {
    flushToken(state);
    state.parts.push(";");
    return;
  }
  state.current += char;
}

function tokenize(value: string): string[] {
  const state: TokenizerState = { parts: [], current: "", quote: "", escaped: false };
  for (const char of value) tokenizeChar(state, char);
  flushToken(state);
  return state.parts.filter(Boolean);
}

export function isDiscoveryShellCommand(value: string): boolean {
  const parts = tokenize(value);
  let segmentStart = 0;
  for (let index = 0; index <= parts.length; index += 1) {
    if (index < parts.length && parts[index] !== ";") continue;
    const segment = parts.slice(segmentStart, index);
    const command = segment[0]?.toLowerCase();
    if (command && DISCOVERY_COMMANDS.has(command)) {
      if (!FILE_OPERAND_COMMANDS.has(command)) return true;
      if (segment.slice(1).some((argument) => !argument.startsWith("-") && !argument.includes("=")))
        return true;
    }
    segmentStart = index + 1;
  }
  return false;
}

function isOptionOrAssignment(arg: string): boolean {
  return !arg || arg.startsWith("-") || arg.includes("=");
}

type OperandScan = {
  paths: string[];
  end: number;
};

async function existingOperandPaths(
  parts: string[],
  start: number,
  command: string,
  cwd: string,
): Promise<OperandScan> {
  const candidates: string[] = [];
  let skipNext = PATTERN_FIRST_COMMANDS.has(command);
  let cursor = start;
  while (cursor < parts.length && parts[cursor] !== ";") {
    const arg = parts[cursor];
    cursor += 1;
    if (isOptionOrAssignment(arg)) continue;
    if (skipNext) {
      skipNext = false;
      continue;
    }
    candidates.push(resolvePath(arg, cwd));
  }
  const present = await Promise.all(candidates.map(pathExists));
  return { paths: candidates.filter((_, index) => present[index]), end: cursor };
}

export async function shellTargets(value: string, base: string): Promise<string[]> {
  const parts = tokenize(value);
  if (!parts.length) return [base];
  let paths: string[] = [];
  let cwd = base;
  for (let index = 0; index < parts.length; index += 1) {
    const item = parts[index];
    if (item === ";") continue;
    if (item === "cd") {
      const next = parts[index + 1];
      if (next) cwd = resolvePath(next, cwd);
      index += 1;
      continue;
    }
    const command = item.toLowerCase();
    if (!DISCOVERY_COMMANDS.has(command)) continue;
    const operands = await existingOperandPaths(parts, index + 1, command, cwd);
    paths = paths.concat(operands.paths.length ? operands.paths : [cwd]);
    index = operands.end - 1;
  }
  return paths.length ? paths : [cwd];
}
