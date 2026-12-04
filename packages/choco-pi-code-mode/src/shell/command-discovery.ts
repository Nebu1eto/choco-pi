import {
  firstNonFlagOperand,
  parseFdQueryAndPath,
  parseFindQueryAndPath,
  skipFlagValues,
  trimAtConnector,
} from "./command-operands.ts";
import {
  listCommand,
  type ParsedShellCommand,
  searchCommand,
  unknownCommand,
} from "./parsed-command.ts";
import { joinCommandTokens } from "./tokenize.ts";

type DiscoverySummarizer = (tail: string[], mainCommand: string[]) => ParsedShellCommand;

const LS_VALUE_FLAGS = [
  "-I",
  "-w",
  "--block-size",
  "--format",
  "--time-style",
  "--color",
  "--quoting-style",
];
const EZA_VALUE_FLAGS = ["-I", "--ignore-glob", "--color", "--sort", "--time-style", "--time"];
const TREE_VALUE_FLAGS = ["-L", "-P", "-I", "--charset", "--filelimit", "--sort"];
const DU_VALUE_FLAGS = ["-d", "--max-depth", "-B", "--block-size", "--exclude", "--time-style"];
const GIT_LS_FILES_VALUE_FLAGS = ["--exclude", "--exclude-from", "--pathspec-from-file"];
const RIPGREP_VALUE_FLAGS = [
  "-g",
  "--glob",
  "--iglob",
  "-t",
  "--type",
  "--type-add",
  "--type-not",
  "-m",
  "--max-count",
  "-A",
  "-B",
  "-C",
  "--context",
  "--max-depth",
];
const SILVER_SEARCHER_VALUE_FLAGS = [
  "-G",
  "-g",
  "--file-search-regex",
  "--ignore-dir",
  "--ignore-file",
  "--path-to-ignore",
];
const GREP_PATTERN_FLAGS = new Set(["-e", "--regexp", "-f", "--file"]);
const GREP_VALUE_FLAGS = new Set([
  "-m",
  "--max-count",
  "-C",
  "--context",
  "-A",
  "--after-context",
  "-B",
  "--before-context",
]);

const DISCOVERY_SUMMARIZERS = new Map<string, DiscoverySummarizer>([
  ["ls", listingWithValueFlags(LS_VALUE_FLAGS)],
  ["eza", listingWithValueFlags(EZA_VALUE_FLAGS)],
  ["exa", listingWithValueFlags(EZA_VALUE_FLAGS)],
  ["tree", listingWithValueFlags(TREE_VALUE_FLAGS)],
  ["du", listingWithValueFlags(DU_VALUE_FLAGS)],
  ["rg", summarizeRipgrep],
  ["rga", summarizeRipgrep],
  ["ripgrep-all", summarizeRipgrep],
  ["git", summarizeGit],
  ["fd", (tail, mainCommand) => searchOrListCommand(mainCommand, parseFdQueryAndPath(tail))],
  ["find", (tail, mainCommand) => searchOrListCommand(mainCommand, parseFindQueryAndPath(tail))],
  ["grep", summarizeGrep],
  ["egrep", summarizeGrep],
  ["fgrep", summarizeGrep],
  ["ag", summarizeSilverSearcher],
  ["ack", summarizeSilverSearcher],
  ["pt", summarizeSilverSearcher],
]);

export function summarizeDiscoveryCommand(
  head: string,
  tail: string[],
  mainCommand: string[],
): ParsedShellCommand | undefined {
  return DISCOVERY_SUMMARIZERS.get(head)?.(tail, mainCommand);
}

function listingWithValueFlags(flagsWithValues: string[]): DiscoverySummarizer {
  return (tail, mainCommand) =>
    listCommand(mainCommand, firstNonFlagOperand(tail, flagsWithValues));
}

function nonFlagTokens(tokens: string[]): string[] {
  return tokens.filter((token) => !token.startsWith("-"));
}

function summarizeRipgrep(tail: string[], mainCommand: string[]): ParsedShellCommand {
  const args = trimAtConnector(tail);
  const nonFlags = nonFlagTokens(skipFlagValues(args, RIPGREP_VALUE_FLAGS));
  if (args.includes("--files")) return listCommand(mainCommand, nonFlags[0]);
  return searchCommand(mainCommand, nonFlags[0]!, nonFlags[1]);
}

function summarizeSilverSearcher(tail: string[], mainCommand: string[]): ParsedShellCommand {
  const args = trimAtConnector(tail);
  const nonFlags = nonFlagTokens(skipFlagValues(args, SILVER_SEARCHER_VALUE_FLAGS));
  return searchCommand(mainCommand, nonFlags[0]!, nonFlags[1]);
}

function summarizeGit(tail: string[], mainCommand: string[]): ParsedShellCommand {
  const [subcommand, ...subtail] = tail;
  if (subcommand === "grep") return parseGrepLike(mainCommand, subtail);
  if (subcommand === "ls-files") {
    return listCommand(mainCommand, firstNonFlagOperand(subtail, GIT_LS_FILES_VALUE_FLAGS));
  }
  return unknownCommand(mainCommand);
}

function summarizeGrep(tail: string[], mainCommand: string[]): ParsedShellCommand {
  return parseGrepLike(mainCommand, tail);
}

function searchOrListCommand(
  mainCommand: string[],
  [query, path]: [string | undefined, string | undefined],
): ParsedShellCommand {
  return query
    ? { kind: "search", command: joinCommandTokens(mainCommand), query, path }
    : { kind: "list", command: joinCommandTokens(mainCommand), path };
}

function parseGrepLike(mainCommand: string[], args: string[]): ParsedShellCommand {
  const trimmed = trimAtConnector(args);
  const operands: string[] = [];
  let pattern: string | undefined;
  for (let index = 0; index < trimmed.length; index++) {
    const arg = trimmed[index]!;
    if (arg === "--") {
      operands.push(...trimmed.slice(index + 1));
      break;
    }
    if (GREP_PATTERN_FLAGS.has(arg)) {
      if (pattern === undefined || pattern === "") pattern = trimmed[index + 1]!;
      index += 1;
      continue;
    }
    if (GREP_VALUE_FLAGS.has(arg)) {
      index += 1;
      continue;
    }
    if (!arg.startsWith("-")) operands.push(arg);
  }
  const hasPattern = pattern !== undefined;
  const query = pattern ?? operands[0]!;
  const pathIndex = hasPattern ? 0 : 1;
  return searchCommand(mainCommand, query, operands[pathIndex]);
}
