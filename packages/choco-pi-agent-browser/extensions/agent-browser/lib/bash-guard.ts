import { parseJsonValue } from "@choco-pi/shared/json";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { isRecord } from "./parsing.ts";

const DIRECT_AGENT_BROWSER_BASH_BYPASS_ENV = "PI_AGENT_BROWSER_ALLOW_DIRECT_BASH";
const DIRECT_AGENT_BROWSER_EXECUTABLE_PATTERN = /^(?:[.~]|\.\.?|\/)?(?:[^\s;&|]+\/)?agent-browser$/;
const HARMLESS_AGENT_BROWSER_INSPECTION_PATTERN =
  /^\s*(?:command\s+-v|which|type\s+-P)\s+agent-browser\s*$/;
const PACKAGE_NAME = "pi-agent-browser-native";

type ShellQuoteState = "double" | "single" | undefined;

function isShellAssignmentToken(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);
}

function stripOuterQuotes(token: string): string {
  if (
    token.length >= 2 &&
    ((token.startsWith('"') && token.endsWith('"')) ||
      (token.startsWith("'") && token.endsWith("'")))
  ) {
    return token.slice(1, -1);
  }
  return token;
}

const PACKAGE_RUNNER_EXECUTABLES = new Set(["npx", "bunx"]);
const DLX_PACKAGE_MANAGER_EXECUTABLES = new Set(["pnpm", "yarn"]);
const SEGMENT_SEPARATOR_CHARS = new Set(["|", ";", "&"]);

function isFlagToken(token: string): boolean {
  return token.startsWith("-");
}

function skipTokens(
  tokens: string[],
  start: number,
  shouldSkip: (token: string) => boolean,
): number {
  let index = start;
  while (index < tokens.length && shouldSkip(tokens[index])) {
    index += 1;
  }
  return index;
}

function segmentLaunchesAgentBrowser(tokens: string[]): boolean {
  let index = skipTokens(tokens, 0, isShellAssignmentToken);
  if (index >= tokens.length) {
    return false;
  }
  if (tokens[index] === "env") {
    index = skipTokens(tokens, index + 1, isShellAssignmentToken);
  }
  if (PACKAGE_RUNNER_EXECUTABLES.has(tokens[index] ?? "")) {
    index = skipTokens(tokens, index + 1, isFlagToken);
  }
  if (DLX_PACKAGE_MANAGER_EXECUTABLES.has(tokens[index] ?? "")) {
    if (tokens[index + 1] !== "dlx") {
      return false;
    }
    index = skipTokens(tokens, index + 2, isFlagToken);
  }
  return DIRECT_AGENT_BROWSER_EXECUTABLE_PATTERN.test(tokens[index] ?? "");
}

interface PendingHeredoc {
  delimiter: string;
  stripTabs: boolean;
}

class DirectAgentBrowserCommandScanner {
  private readonly command: string;
  private currentToken = "";
  private quoteState: ShellQuoteState;
  private awaitingHeredocDelimiter: { stripTabs: boolean } | undefined;
  private pendingHeredoc: PendingHeredoc | undefined;
  private pendingHeredocLine = "";
  private segmentTokens: string[] = [];
  private launchFound = false;

  constructor(command: string) {
    this.command = command;
  }

  scan(): boolean {
    let index = 0;
    while (index < this.command.length) {
      index = this.consumeChar(index);
      if (this.launchFound) {
        return true;
      }
    }
    this.flushToken();
    return this.flushSegment();
  }

  private consumeChar(index: number): number {
    if (this.pendingHeredoc) {
      return this.consumeHeredocBodyChar(this.pendingHeredoc, index);
    }
    if (this.quoteState === "single") {
      return this.consumeSingleQuotedChar(index);
    }
    if (this.quoteState === "double") {
      return this.consumeDoubleQuotedChar(index);
    }
    return this.consumeUnquotedChar(index);
  }

  private consumeHeredocBodyChar(heredoc: PendingHeredoc, index: number): number {
    const char = this.command[index];
    if (char !== "\n") {
      this.pendingHeredocLine += char;
      return index + 1;
    }
    const candidate = heredoc.stripTabs
      ? this.pendingHeredocLine.replace(/^\t+/, "")
      : this.pendingHeredocLine;
    if (candidate === heredoc.delimiter) {
      this.pendingHeredoc = undefined;
    }
    this.pendingHeredocLine = "";
    return index + 1;
  }

  private consumeSingleQuotedChar(index: number): number {
    const char = this.command[index];
    this.currentToken += char;
    if (char === "'") {
      this.quoteState = undefined;
    }
    return index + 1;
  }

  private consumeDoubleQuotedChar(index: number): number {
    const char = this.command[index];
    this.currentToken += char;
    if (char === "\\" && index + 1 < this.command.length) {
      this.currentToken += this.command[index + 1];
      return index + 2;
    }
    if (char === '"') {
      this.quoteState = undefined;
    }
    return index + 1;
  }

  private consumeUnquotedChar(index: number): number {
    const char = this.command[index];
    if (char === "'" || char === '"') {
      this.currentToken += char;
      this.quoteState = char === "'" ? "single" : "double";
      return index + 1;
    }
    if (char === "\\" && index + 1 < this.command.length) {
      this.currentToken += char;
      this.currentToken += this.command[index + 1];
      return index + 2;
    }
    if (char === "\n") {
      this.endSegment();
      return index + 1;
    }
    if (/\s/.test(char)) {
      this.flushToken();
      return index + 1;
    }
    return this.consumeOperatorOrWordChar(index);
  }

  private consumeOperatorOrWordChar(index: number): number {
    if (this.command.startsWith("<<-", index)) {
      this.flushToken();
      this.awaitingHeredocDelimiter = { stripTabs: true };
      return index + 3;
    }
    if (this.command.startsWith("<<", index)) {
      this.flushToken();
      this.awaitingHeredocDelimiter = { stripTabs: false };
      return index + 2;
    }
    if (this.command.startsWith("&&", index) || this.command.startsWith("||", index)) {
      this.endSegment();
      return index + 2;
    }
    const char = this.command[index];
    if (SEGMENT_SEPARATOR_CHARS.has(char)) {
      this.endSegment();
      return index + 1;
    }
    this.currentToken += char;
    return index + 1;
  }

  private acceptToken(token: string): void {
    if (token.length === 0) {
      return;
    }
    if (this.awaitingHeredocDelimiter) {
      this.pendingHeredoc = {
        delimiter: stripOuterQuotes(token),
        stripTabs: this.awaitingHeredocDelimiter.stripTabs,
      };
      this.awaitingHeredocDelimiter = undefined;
      return;
    }
    this.segmentTokens.push(token);
  }

  private flushToken(): void {
    this.acceptToken(this.currentToken);
    this.currentToken = "";
  }

  private flushSegment(): boolean {
    const launchesAgentBrowser = segmentLaunchesAgentBrowser(this.segmentTokens);
    this.segmentTokens = [];
    return launchesAgentBrowser;
  }

  private endSegment(): void {
    this.flushToken();
    if (this.flushSegment()) {
      this.launchFound = true;
    }
  }
}

export function looksLikeDirectAgentBrowserBash(command: string): boolean {
  return new DirectAgentBrowserCommandScanner(command).scan();
}

export function isHarmlessAgentBrowserInspectionCommand(command: string): boolean {
  return HARMLESS_AGENT_BROWSER_INSPECTION_PATTERN.test(command);
}

function isTruthyEnvValue(value: string | undefined): boolean {
  return value === "1" || value?.toLowerCase() === "true" || value?.toLowerCase() === "yes";
}

async function isPackageDevelopmentCwd(cwd: string): Promise<boolean> {
  try {
    const packageJson = parseJsonValue(await readFile(join(cwd, "package.json"), "utf8"));
    return isRecord(packageJson) && packageJson.name === PACKAGE_NAME;
  } catch {
    return false;
  }
}

export async function isDirectAgentBrowserBashAllowed(cwd: string): Promise<boolean> {
  return (
    isTruthyEnvValue(process.env[DIRECT_AGENT_BROWSER_BASH_BYPASS_ENV]) ||
    (await isPackageDevelopmentCwd(cwd))
  );
}
