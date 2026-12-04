import { createRequire } from "node:module";
import type { Node, Parser, Tree } from "web-tree-sitter";

const require = createRequire(import.meta.url);

let parser: Parser | undefined;
let parserPromise: Promise<void> | undefined;

export function initializeBashParser(): void {
  parserPromise ??= createBashParser().then((created) => {
    parser = created;
  });
}

export function extractBashCommand(command: string[]): [shell: string, script: string] | undefined {
  if (command.length !== 3) return undefined;
  const [shell, flag, script] = command;
  if (shell === undefined || script === undefined) return undefined;
  if (flag !== "-lc" && flag !== "-c") return undefined;
  const shellName = shell.replace(/\\/g, "/").split("/").pop()?.toLowerCase();
  if (shellName !== "bash" && shellName !== "zsh" && shellName !== "sh") return undefined;
  return [shell, script];
}

export function tryParseShell(shellLcArg: string): Tree | undefined {
  if (!parser) initializeBashParser();
  return parser?.parse(shellLcArg) ?? undefined;
}

export function tryParseWordOnlyCommandsSequence(tree: Tree, src: string): string[][] | undefined {
  if (tree.rootNode.hasError) {
    return undefined;
  }

  const allowedKinds = new Set([
    "program",
    "list",
    "pipeline",
    "command",
    "command_name",
    "word",
    "string",
    "string_content",
    "raw_string",
    "number",
    "concatenation",
  ]);
  const allowedPunctuation = new Set(["&&", "||", ";", "|", '"', "'"]);

  const commandNodes: Node[] = [];
  const stack: Node[] = [tree.rootNode];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    if (node.isNamed) {
      if (!allowedKinds.has(node.type)) return undefined;
      if (node.type === "command") commandNodes.push(node);
    } else {
      if (/[&;|]/.test(node.type) && !allowedPunctuation.has(node.type)) {
        return undefined;
      }
      if (!allowedPunctuation.has(node.type) && node.type.trim().length > 0) {
        return undefined;
      }
    }
    for (const child of node.children) {
      stack.push(child);
    }
  }

  commandNodes.sort((left, right) => left.startIndex - right.startIndex);
  const commands: string[][] = [];
  for (const node of commandNodes) {
    const parsed = parsePlainCommandFromNode(node, src);
    if (!parsed) return undefined;
    commands.push(parsed);
  }
  return commands;
}

export function parseShellLcPlainCommands(command: string[]): string[][] | undefined {
  const bash = extractBashCommand(command);
  if (!bash) return undefined;
  const [, script] = bash;
  const tree = tryParseShell(script);
  if (!tree) return undefined;
  return tryParseWordOnlyCommandsSequence(tree, script);
}

async function createBashParser(): Promise<Parser | undefined> {
  try {
    const { Language, Parser } = await import("web-tree-sitter");
    await Parser.init();
    const language = await Language.load(require.resolve("tree-sitter-bash/tree-sitter-bash.wasm"));
    const parser = new Parser();
    parser.setLanguage(language);
    return parser;
  } catch {
    return undefined;
  }
}

type CommandWordParser = (node: Node, src: string) => string | undefined;

const WORD_PART_PARSERS = new Map<string, CommandWordParser>([
  ["word", textOf],
  ["number", textOf],
  ["string", parseDoubleQuotedString],
  ["raw_string", parseRawString],
]);

const COMMAND_WORD_PARSERS = new Map<string, CommandWordParser>([
  ...WORD_PART_PARSERS,
  ["command_name", parseCommandName],
  ["concatenation", parseConcatenation],
]);

function parseCommandName(node: Node, src: string): string | undefined {
  const wordNode = node.namedChild(0);
  return wordNode?.type === "word" ? textOf(wordNode, src) : undefined;
}

function parseConcatenation(node: Node, src: string): string | undefined {
  let concatenated = "";
  for (const part of node.namedChildren) {
    const parsed = WORD_PART_PARSERS.get(part.type)?.(part, src);
    if (parsed === undefined) return undefined;
    concatenated += parsed;
  }
  return concatenated.length === 0 ? undefined : concatenated;
}

function parsePlainCommandFromNode(command: Node, src: string): string[] | undefined {
  if (command.type !== "command") return undefined;
  const words: string[] = [];
  for (const child of command.namedChildren) {
    const word = COMMAND_WORD_PARSERS.get(child.type)?.(child, src);
    if (word === undefined) return undefined;
    words.push(word);
  }
  return words;
}

function parseDoubleQuotedString(node: Node, src: string): string | undefined {
  if (node.type !== "string") return undefined;
  for (const part of node.namedChildren) {
    if (part.type !== "string_content") return undefined;
  }
  const raw = textOf(node, src);
  if (!raw.startsWith('"') || !raw.endsWith('"')) return undefined;
  return raw.slice(1, -1);
}

function parseRawString(node: Node, src: string): string | undefined {
  if (node.type !== "raw_string") return undefined;
  const raw = textOf(node, src);
  if (!raw.startsWith("'") || !raw.endsWith("'")) return undefined;
  return raw.slice(1, -1);
}

function textOf(node: Node, _src: string): string {
  return node.text;
}
