import type { RuntimeValue } from "@choco-pi/shared/runtime-values";

import { hasRuntimeType, isRecord, isRuntimeArray } from "../../parsing.ts";
import type { CommandInfo } from "../../runtime.ts";
import { getStringField, redactModelFacingText, stringifyModelFacing } from "./common.ts";

function formatSkillsListText(skills: RuntimeValue[]): string {
  if (skills.length === 0) return "No agent-browser skills found.";
  return skills
    .map((item, index) => {
      if (!isRecord(item)) return `${index + 1}. ${stringifyModelFacing(item)}`;
      const name = redactModelFacingText(getStringField(item, "name") ?? `(skill ${index + 1})`);
      const description = getStringField(item, "description");
      return description
        ? `${index + 1}. ${name} — ${redactModelFacingText(description)}`
        : `${index + 1}. ${name}`;
    })
    .join("\n");
}

function getSkillContent(data: RuntimeValue): string | undefined {
  if (hasRuntimeType(data, "string")) return data;
  if (isRecord(data) && hasRuntimeType(data.content, "string")) return data.content;
  if (!isRuntimeArray(data)) return undefined;
  const content = data.flatMap((item) =>
    isRecord(item) && hasRuntimeType(item.content, "string") ? [item.content] : [],
  );
  return content.length > 0 ? content.join("\n\n") : undefined;
}

type ShellQuote = "double" | "single";

interface ShellWordScan {
  current: string;
  input: string;
  quote: ShellQuote | undefined;
  words: string[];
}

function consumeSingleQuotedShellChar(scan: ShellWordScan, index: number): number {
  const char = scan.input[index];
  if (char === "'") scan.quote = undefined;
  else scan.current += char;
  return index + 1;
}

function consumeDoubleQuotedShellChar(scan: ShellWordScan, index: number): number {
  const char = scan.input[index];
  if (char === '"') {
    scan.quote = undefined;
    return index + 1;
  }
  if (char === "\\" && index + 1 < scan.input.length) {
    scan.current += scan.input[index + 1];
    return index + 2;
  }
  scan.current += char;
  return index + 1;
}

function consumeUnquotedShellChar(scan: ShellWordScan, index: number): number | undefined {
  const char = scan.input[index];
  if (char === "'" || char === '"') {
    scan.quote = char === "'" ? "single" : "double";
    return index + 1;
  }
  if (char === "\\" && index + 1 < scan.input.length) {
    scan.current += scan.input[index + 1];
    return index + 2;
  }
  if (char === "#" && scan.current.length === 0) return undefined;
  if (/\s/.test(char)) {
    if (scan.current.length > 0) {
      scan.words.push(scan.current);
      scan.current = "";
    }
    return index + 1;
  }
  scan.current += char;
  return index + 1;
}

function consumeShellChar(scan: ShellWordScan, index: number): number | undefined {
  if (scan.quote === "single") return consumeSingleQuotedShellChar(scan, index);
  if (scan.quote === "double") return consumeDoubleQuotedShellChar(scan, index);
  return consumeUnquotedShellChar(scan, index);
}

function splitShellWords(input: string): string[] | undefined {
  const scan: ShellWordScan = { current: "", input, quote: undefined, words: [] };
  let index: number | undefined = 0;
  while (index !== undefined && index < input.length) {
    index = consumeShellChar(scan, index);
  }
  if (scan.quote) return undefined;
  if (scan.current.length > 0) scan.words.push(scan.current);
  return scan.words;
}

function formatNativeAgentBrowserCall(args: string[], stdin?: string): string {
  return stdin === undefined
    ? `agent_browser { "args": ${JSON.stringify(args)} }`
    : `agent_browser { "args": ${JSON.stringify(args)}, "stdin": ${JSON.stringify(stdin)} }`;
}

function formatNativeSkillContent(content: string): string {
  const lines = content
    .replace(/^allowed-tools:.*agent-browser.*\n?/gim, "")
    .replace(/^```bash\s*$/gim, "```text")
    .split("\n");
  const output: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const commandMatch = /^(\s*)agent-browser\s+(.+?)\s*$/.exec(line);
    if (!commandMatch) {
      output.push(line);
      continue;
    }
    const indent = commandMatch[1];
    const rawArgsText = commandMatch[2];
    const heredocMatch = /^(.*?)\s+(<<-?)['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?\s*$/.exec(rawArgsText);
    const argsText = heredocMatch?.[1] ?? rawArgsText;
    const args = splitShellWords(argsText);
    if (!args || args.length === 0) {
      output.push(line);
      continue;
    }
    if (!heredocMatch) {
      output.push(`${indent}${formatNativeAgentBrowserCall(args)}`);
      continue;
    }
    const stripsLeadingTabs = heredocMatch[2] === "<<-";
    const delimiter = heredocMatch[3];
    const stdinLines: string[] = [];
    let cursor = index + 1;
    while (cursor < lines.length) {
      const candidate = stripsLeadingTabs ? lines[cursor].replace(/^\t+/, "") : lines[cursor];
      if (candidate === delimiter) break;
      stdinLines.push(candidate);
      cursor += 1;
    }
    if (cursor >= lines.length) {
      output.push(line);
      continue;
    }
    output.push(`${indent}${formatNativeAgentBrowserCall(args, stdinLines.join("\n"))}`);
    index = cursor;
  }
  return output.join("\n");
}

export function formatSkillsText(commandInfo: CommandInfo, data: RuntimeValue): string | undefined {
  if (commandInfo.command !== "skills") return undefined;
  if (commandInfo.subcommand === "path")
    return hasRuntimeType(data, "string") ? redactModelFacingText(data) : undefined;
  if (commandInfo.subcommand === "list" && isRuntimeArray(data)) return formatSkillsListText(data);
  const content = getSkillContent(data);
  if (content) {
    const note = [
      "Pi native-tool note: upstream skill text was adapted for this native tool.",
      "Use args for CLI tokens and stdin only for batch, eval --stdin, or auth save --password-stdin; do not pipe heredocs through bash unless the user explicitly asks for a bash workflow.",
    ].join("\n");
    return `${note}\n\n${redactModelFacingText(formatNativeSkillContent(content))}`;
  }
  if (hasRuntimeType(data, "string")) return redactModelFacingText(formatNativeSkillContent(data));
  return undefined;
}
