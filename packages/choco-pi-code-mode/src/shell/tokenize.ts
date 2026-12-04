type ShellQuote = "'" | '"';

type SplitState = {
  tokens: string[];
  current: string;
  quote: ShellQuote | undefined;
  escaping: boolean;
};

const DOUBLE_QUOTE_ESCAPABLE = new Set(["\\", '"', "$", "`"]);

export function shellSplit(input: string): string[] {
  const state: SplitState = { tokens: [], current: "", quote: undefined, escaping: false };
  for (let index = 0; index < input.length; index++) {
    index += consumeChar(state, input[index]!, input[index + 1]);
  }
  flushToken(state);
  return state.tokens;
}

function consumeChar(state: SplitState, char: string, next: string | undefined): number {
  if (state.escaping) {
    state.current += char;
    state.escaping = false;
    return 0;
  }
  if (char === "\\" && consumeBackslash(state, next)) return 0;
  if (state.quote) {
    consumeQuoted(state, state.quote, char);
    return 0;
  }
  return consumeUnquoted(state, char, next);
}

function consumeBackslash(state: SplitState, next: string | undefined): boolean {
  if (!state.quote) {
    state.escaping = true;
    return true;
  }
  if (state.quote === "'") return false;
  if (next !== undefined && DOUBLE_QUOTE_ESCAPABLE.has(next)) {
    state.escaping = true;
    return true;
  }
  state.current += "\\";
  return true;
}

function consumeQuoted(state: SplitState, quote: ShellQuote, char: string): void {
  if (char === quote) {
    state.quote = undefined;
    return;
  }
  state.current += char;
}

function consumeUnquoted(state: SplitState, char: string, next: string | undefined): number {
  if (char === "'" || char === '"') {
    state.quote = char;
    return 0;
  }
  const pair = `${char}${next ?? ""}`;
  if (pair === "&&" || pair === "||") {
    emitOperator(state, pair);
    return 1;
  }
  if (char === "|" || char === ";") {
    emitOperator(state, char);
    return 0;
  }
  if (char === "\r" || char === "\n") {
    emitOperator(state, ";");
    return char === "\r" && next === "\n" ? 1 : 0;
  }
  if (/\s/.test(char)) {
    flushToken(state);
    return 0;
  }
  state.current += char;
  return 0;
}

function emitOperator(state: SplitState, operator: string): void {
  flushToken(state);
  state.tokens.push(operator);
}

function flushToken(state: SplitState): void {
  if (state.current.length === 0) return;
  state.tokens.push(state.current);
  state.current = "";
}

export function shellQuote(token: string): string {
  if (token.length === 0) return "''";
  if (canEmitUnquoted(token)) return token;
  return `'${token.replace(/'/g, `'"'"'`)}'`;
}

function canEmitUnquoted(token: string): boolean {
  for (const char of token) {
    if (!isUnquotedOk(char)) return false;
  }
  return true;
}

function isUnquotedOk(char: string): boolean {
  return /^[+\-./:@\]_0-9A-Za-z]$/.test(char);
}

export function joinCommandTokens(tokens: string[]): string {
  return tokens
    .map((token) =>
      token === "&&" || token === "||" || token === "|" || token === ";"
        ? token
        : shellQuote(token),
    )
    .join(" ");
}

export function normalizeTokens(tokens: string[]): string[] {
  if (
    tokens.length >= 3 &&
    (tokens[0] === "yes" || tokens[0] === "y" || tokens[0] === "no" || tokens[0] === "n") &&
    tokens[1] === "|"
  ) {
    return normalizeTokens(tokens.slice(2));
  }
  const shell = tokens[0]?.replace(/\\/g, "/").split("/").pop();
  if (
    tokens.length === 3 &&
    (shell === "bash" || shell === "zsh" || shell === "sh") &&
    (tokens[1] === "-c" || tokens[1] === "-lc")
  ) {
    return normalizeTokens(shellSplit(tokens[2]!));
  }
  return tokens;
}

export function splitOnConnectors(tokens: string[]): string[][] {
  const parts: string[][] = [];
  let current: string[] = [];
  for (const token of tokens) {
    if (token === "&&" || token === "||" || token === "|" || token === ";") {
      if (current.length > 0) {
        parts.push(current);
        current = [];
      }
      continue;
    }
    current.push(token);
  }
  if (current.length > 0) {
    parts.push(current);
  }
  return parts;
}

export function shortDisplayPath(path: string): string {
  const normalized = path.replace(/\\/g, "/").replace(/\/$/, "");
  const parts = normalized
    .split("/")
    .filter(
      (part) =>
        part.length > 0 &&
        part !== "src" &&
        part !== "dist" &&
        part !== "build" &&
        part !== "node_modules",
    );
  return parts[parts.length - 1] ?? normalized;
}

export function joinPaths(base: string, extra: string): string {
  if (isAbsoluteLike(extra)) return extra;
  const left = base.replace(/\\/g, "/").replace(/\/$/, "");
  const right = extra.replace(/\\/g, "/").replace(/^\.\//, "");
  return `${left}/${right}`;
}

export function isAbsoluteLike(path: string): boolean {
  return path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\");
}
