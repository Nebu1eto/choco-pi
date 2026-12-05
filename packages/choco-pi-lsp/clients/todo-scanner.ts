import { readFile, stat } from "node:fs/promises";
import * as path from "node:path";
import { collectSourceFiles } from "./source-filter.ts";
import { FS_FAN_OUT_LIMIT, mapBounded } from "./bounded-map.ts";

export interface TodoItem {
  type: TodoType;
  message: string;
  file: string;
  line: number;
  column: number;
}

export interface TodoScanResult {
  items: TodoItem[];
  byType: Map<string, TodoItem[]>;
  byFile: Map<string, TodoItem[]>;
}

const MAX_SCAN_FILE_BYTES = 512 * 1024;

const TODO_TYPES = ["TODO", "FIXME", "HACK", "XXX", "BUG"] as const;

export type TodoType = (typeof TODO_TYPES)[number];

function isTodoType(value: string): value is TodoType {
  return TODO_TYPES.some((todoType) => todoType === value);
}

function isInsideOpenMarker(text: string, open: string, close: string): boolean {
  const openPos = text.lastIndexOf(open);
  return openPos !== -1 && text.lastIndexOf(close) < openPos;
}

function countChar(text: string, char: string): number {
  return text.split(char).length - 1;
}

function followsUnquotedMarker(text: string, marker: string, quoteChars: string[]): boolean {
  const markerPos = text.lastIndexOf(marker);
  if (markerPos === -1) return false;
  const beforeMarker = text.slice(0, markerPos);
  return quoteChars.every((quote) => countChar(beforeMarker, quote) % 2 === 0);
}

const MARKDOWN_FILE_RE = /\.(?:md|mdx|markdown)$/i;

export class TodoScanner {
  private readonly pattern = /\b(TODO|FIXME|HACK|XXX|BUG)\b\s*[(:]?\s*(.+)/g;

  private isInComment(line: string, matchIndex: number, markdown = false): boolean {
    const beforeMatch = line.slice(0, matchIndex);
    if (markdown) return isInsideOpenMarker(beforeMatch, "<!--", "-->");
    if (/^\/\/|^\/\*|^\*|^#/.test(line.trimStart())) return true;
    return (
      followsUnquotedMarker(beforeMatch, "//", ["'", '"', "`"]) ||
      isInsideOpenMarker(beforeMatch, "/*", "*/") ||
      followsUnquotedMarker(beforeMatch, "#", ["'", '"'])
    );
  }

  async scanFile(filePath: string): Promise<TodoItem[]> {
    const absolutePath = path.resolve(filePath);

    try {
      const fileStat = await stat(absolutePath);
      if (!fileStat.isFile() || fileStat.size > MAX_SCAN_FILE_BYTES) return [];
    } catch {
      return [];
    }

    let content: string;
    try {
      content = await readFile(absolutePath, "utf-8");
    } catch {
      return [];
    }
    const markdown = MARKDOWN_FILE_RE.test(absolutePath);
    const lines = content.split("\n");
    const items: TodoItem[] = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const matches = line.matchAll(this.pattern);

      for (const match of matches) {
        const type = match[1];
        if (!isTodoType(type) || !this.isInComment(line, match.index ?? 0, markdown)) continue;
        const message = (match[2] || "").trim().replace(/\s*\*\/\s*$/, "");

        items.push({
          type,
          message: message.slice(0, 200),
          file: path.relative(process.cwd(), absolutePath),
          line: i + 1,
          column: match.index || 0,
        });
      }
    }

    return items;
  }

  async scanFiles(filePaths: string[]): Promise<TodoScanResult> {
    const scannable = filePaths.filter(
      (filePath) =>
        !filePath.endsWith("todo-scanner.ts") &&
        !filePath.endsWith("todo-scanner.js") &&
        !/\.(test|spec)\.[jt]sx?$/.test(filePath),
    );
    const perFile = await mapBounded(scannable, FS_FAN_OUT_LIMIT, (filePath) =>
      this.scanFile(filePath),
    );
    const items: TodoItem[] = [];
    for (const fileItems of perFile) {
      for (const item of fileItems) items.push(item);
    }
    return this.groupResults(items);
  }

  async scanDirectory(dirPath: string): Promise<TodoScanResult> {
    const sourceFiles = await collectSourceFiles(dirPath);
    return this.scanFiles(sourceFiles);
  }

  private groupResults(items: TodoItem[]): TodoScanResult {
    const byType = new Map<string, TodoItem[]>();
    for (const item of items) {
      const existing = byType.get(item.type) ?? [];
      existing.push(item);
      byType.set(item.type, existing);
    }

    const byFile = new Map<string, TodoItem[]>();
    for (const item of items) {
      const existing = byFile.get(item.file) ?? [];
      existing.push(item);
      byFile.set(item.file, existing);
    }

    return { items, byType, byFile };
  }

  formatResult(result: TodoScanResult, maxItems = 30): string {
    if (result.items.length === 0) return "";

    let output = `[TODOs] ${result.items.length} annotation(s) found`;

    const typeCounts: string[] = [];
    for (const [type, items] of result.byType) {
      typeCounts.push(`${items.length} ${type}`);
    }
    if (typeCounts.length > 0) {
      output += ` (${typeCounts.join(", ")})`;
    }
    output += ":\n";

    const priorityOrder: TodoItem["type"][] = ["FIXME", "HACK", "BUG", "TODO", "XXX"];
    const sorted = [...result.items].sort((a, b) => {
      const aIdx = priorityOrder.indexOf(a.type);
      const bIdx = priorityOrder.indexOf(b.type);
      return (aIdx === -1 ? 99 : aIdx) - (bIdx === -1 ? 99 : bIdx);
    });

    for (const item of sorted.slice(0, maxItems)) {
      const icon = this.getIcon(item.type);
      output += `  ${icon} ${item.file}:${item.line} — ${item.type}: ${item.message}\n`;
    }

    if (result.items.length > maxItems) {
      output += `  ... and ${result.items.length - maxItems} more\n`;
    }

    return output;
  }

  private getIcon(type: TodoItem["type"]): string {
    switch (type) {
      case "FIXME":
        return "🔴";
      case "HACK":
        return "🟠";
      case "BUG":
        return "🐛";
      case "TODO":
        return "📝";
      case "XXX":
        return "❌";
      default:
        return "•";
    }
  }
}
