import { awkDataFileOperand, sedReadPath } from "./command-operands.ts";

const PASSTHROUGH_FORMATTERS = new Set([
  "wc",
  "tr",
  "cut",
  "sort",
  "uniq",
  "tee",
  "column",
  "yes",
  "printf",
]);

const FORMATTER_CHECKS = new Map<string, (tokens: string[]) => boolean>([
  ["xargs", (tokens) => !isMutatingXargsCommand(tokens)],
  ["awk", (tokens) => awkDataFileOperand(tokens.slice(1)) === undefined],
  ["head", isSmallHeadCommand],
  ["tail", isSmallTailCommand],
  ["sed", (tokens) => sedReadPath(tokens.slice(1)) === undefined],
]);

export function isSmallFormattingCommand(tokens: string[]): boolean {
  if (tokens.length === 0) return false;
  const command = tokens[0]!;
  if (PASSTHROUGH_FORMATTERS.has(command)) return true;
  return FORMATTER_CHECKS.get(command)?.(tokens) === true;
}

function isCountFlag(token: string | undefined): boolean {
  return token === "-n" || token === "-c";
}

function isSmallHeadCommand(tokens: string[]): boolean {
  if (tokens.length === 1) return true;
  if (tokens.length === 2) return tokens[1]!.startsWith("-");
  return tokens.length === 3 && isCountFlag(tokens[1]) && /^[0-9]+$/.test(tokens[2]!);
}

function isSmallTailCommand(tokens: string[]): boolean {
  if (tokens.length === 1) return true;
  if (tokens.length === 2) return tokens[1]!.startsWith("-");
  if (tokens.length !== 3 || !isCountFlag(tokens[1])) return false;
  const value = tokens[2]!.startsWith("+") ? tokens[2]!.slice(1) : tokens[2]!;
  return value.length > 0 && /^[0-9]+$/.test(value);
}

function isMutatingXargsCommand(tokens: string[]): boolean {
  const subcommand = xargsSubcommand(tokens);
  return subcommand?.length ? xargsIsMutatingSubcommand(subcommand) : false;
}

function xargsSubcommand(tokens: string[]): string[] | undefined {
  if (tokens[0] !== "xargs") return undefined;
  let index = 1;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (token === "--") return tokens.slice(index + 1);
    if (!token.startsWith("-")) return tokens.slice(index);
    const takesValue =
      token === "-E" ||
      token === "-e" ||
      token === "-I" ||
      token === "-L" ||
      token === "-n" ||
      token === "-P" ||
      token === "-s";
    index += takesValue && token.length === 2 ? 2 : 1;
  }
  return undefined;
}

function xargsIsMutatingSubcommand(tokens: string[]): boolean {
  const [head, ...tail] = tokens;
  if (!head) return false;
  if (head === "perl" || head === "ruby") return xargsHasInPlaceFlag(tail);
  if (head === "sed") return xargsHasInPlaceFlag(tail) || tail.includes("--in-place");
  if (head === "rg") return tail.includes("--replace");
  return false;
}

function xargsHasInPlaceFlag(tokens: string[]): boolean {
  return tokens.some(
    (token) =>
      token === "-i" || token.startsWith("-i") || token === "-pi" || token.startsWith("-pi"),
  );
}
