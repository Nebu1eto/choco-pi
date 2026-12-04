import type { Dirent } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { AvailableCommand } from "@agentclientprotocol/sdk/unstable";
import { piAgentDir } from "@choco-pi/shared/pi-paths";

export type FileSlashCommand = {
  name: string;
  description: string;
  content: string;
  source: string;
};

type ParsedPromptFile = {
  frontmatter: Record<string, string>;
  content: string;
};

function parseFrontmatter(content: string): ParsedPromptFile {
  const frontmatter: Record<string, string> = {};

  if (!content.startsWith("---")) return { frontmatter, content };

  const endIndex = content.indexOf("\n---", 3);
  if (endIndex === -1) return { frontmatter, content };

  const frontmatterBlock = content.slice(4, endIndex);
  const remaining = content.slice(endIndex + 4).trim();

  for (const line of frontmatterBlock.split("\n")) {
    const match = /^(\w+):\s*(.*)$/.exec(line);
    if (match) frontmatter[match[1]] = match[2].trim();
  }

  return { frontmatter, content: remaining };
}

async function loadCommandsFromDir(
  dir: string,
  source: "user" | "project",
  subdir = "",
): Promise<FileSlashCommand[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  let commands: FileSlashCommand[] = [];
  for (const entry of entries) {
    commands = commands.concat(await loadEntryCommands(dir, entry, source, subdir));
  }
  return commands;
}

async function loadEntryCommands(
  dir: string,
  entry: Dirent,
  source: "user" | "project",
  subdir: string,
): Promise<FileSlashCommand[]> {
  const fullPath = join(dir, entry.name);
  if (entry.isDirectory()) {
    return loadCommandsFromDir(fullPath, source, subdir ? `${subdir}:${entry.name}` : entry.name);
  }
  if (!entry.isFile() || !entry.name.endsWith(".md")) return [];
  const command = await loadCommandFile(fullPath, entry.name, commandSourceLabel(source, subdir));
  return command ? [command] : [];
}

function commandSourceLabel(source: "user" | "project", subdir: string): string {
  return subdir ? `(${source}:${subdir})` : `(${source})`;
}

async function loadCommandFile(
  fullPath: string,
  fileName: string,
  sourceStr: string,
): Promise<FileSlashCommand | undefined> {
  try {
    const rawContent = await readFile(fullPath, "utf-8");
    const { frontmatter, content } = parseFrontmatter(rawContent);
    const summary = frontmatter.description || firstLineSummary(content);
    return {
      name: fileName.slice(0, -3),
      description: summary ? `${summary} ${sourceStr}` : sourceStr,
      content,
      source: sourceStr,
    };
  } catch {
    return undefined;
  }
}

function firstLineSummary(content: string): string {
  const firstLine = content.split("\n").find((l) => l.trim());
  if (!firstLine) return "";
  return firstLine.length > 60 ? `${firstLine.slice(0, 60)}...` : firstLine;
}

export async function loadSlashCommands(cwd: string): Promise<FileSlashCommand[]> {
  const userDir = join(piAgentDir(process.env), "prompts");
  const projectDir = resolve(cwd, ".pi", "prompts");
  const [user, project] = await Promise.all([
    loadCommandsFromDir(userDir, "user"),
    loadCommandsFromDir(projectDir, "project"),
  ]);
  return user.concat(project);
}

export function toAvailableCommands(fileCommands: FileSlashCommand[]): AvailableCommand[] {
  const seen = new Set<string>();
  const out: AvailableCommand[] = [];

  for (const c of fileCommands) {
    if (seen.has(c.name)) continue;
    seen.add(c.name);

    out.push({
      name: c.name,
      description: c.description,
    });
  }

  return out;
}

export function parseCommandArgs(argsString: string): string[] {
  const args: string[] = [];
  let current = "";
  let inQuote: string | null = null;

  for (let i = 0; i < argsString.length; i++) {
    const ch = argsString[i];

    if (inQuote) {
      if (ch === inQuote) inQuote = null;
      else current += ch;
      continue;
    }

    if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === " " || ch === "\t") {
      if (current) {
        args.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }

  if (current) args.push(current);
  return args;
}

export function substituteArgs(content: string, args: string[]): string {
  let result = content;

  result = result.replace(/\$@/g, args.join(" "));
  result = result.replace(/\$(\d+)/g, (_m, num) => {
    const idx = Number.parseInt(String(num), 10) - 1;
    return args[idx] ?? "";
  });

  return result;
}

export function expandSlashCommand(text: string, fileCommands: FileSlashCommand[]): string {
  if (!text.startsWith("/")) return text;

  const spaceIndex = text.indexOf(" ");
  const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
  const argsString = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1);

  const cmd = fileCommands.find((c) => c.name === commandName);
  if (!cmd) return text;

  const args = parseCommandArgs(argsString);
  return substituteArgs(cmd.content, args);
}
