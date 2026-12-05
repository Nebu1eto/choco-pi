import * as fs from "node:fs";
import { readFile } from "node:fs/promises";
import type { Diagnostic } from "../types.ts";

export function readFileContent(filePath: string): string | undefined {
  try {
    return fs.readFileSync(filePath, "utf-8");
  } catch {
    return undefined;
  }
}

export async function readFileContentAsync(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, "utf-8");
  } catch {
    return undefined;
  }
}

export function parseToolLine(line: string, toolName: string, filePath: string): Diagnostic | null {
  const match = /^(.+?):(\d+):(\d+)\s+(.+?)\s*\((.+?)\)/.exec(line);
  if (!match) return null;

  return {
    id: `${toolName}-${match[2]}-${match[5]}`,
    message: `${match[5]}: ${match[4]}`,
    filePath,
    line: parseInt(match[2], 10),
    column: parseInt(match[3], 10),
    severity: line.includes("error") ? "error" : "warning",
    semantic: "warning",
    tool: toolName,
    rule: match[5],
    fixable: false,
  };
}
