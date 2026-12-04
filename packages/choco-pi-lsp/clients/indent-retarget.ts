function leadingIndent(line: string): string {
  return /^[\t ]*/.exec(line)?.[0] ?? "";
}

function correctedIndentMap(oldLines: string[], correctedLines: string[]): Map<string, string> {
  const indentMap = new Map<string, string>();
  const ambiguousIndents = new Set<string>();
  for (let i = 0; i < oldLines.length; i += 1) {
    const oldIndent = leadingIndent(oldLines[i]);
    const correctedIndent = leadingIndent(correctedLines[i]);
    if (oldIndent === correctedIndent) continue;
    const previous = indentMap.get(oldIndent);
    if (previous !== undefined && previous !== correctedIndent) {
      indentMap.delete(oldIndent);
      ambiguousIndents.add(oldIndent);
      continue;
    }
    if (!ambiguousIndents.has(oldIndent)) {
      indentMap.set(oldIndent, correctedIndent);
    }
  }
  return indentMap;
}

interface IndentUnit {
  readonly from: string;
  readonly to: string;
}

function smallestIndentUnit(indentMap: Map<string, string>): IndentUnit {
  let unit: IndentUnit = { from: "", to: "" };
  for (const [from, to] of indentMap) {
    if (from.length > 0 && (unit.from === "" || from.length < unit.from.length)) {
      unit = { from, to };
    }
  }
  return unit;
}

function retargetedIndent(
  indent: string,
  indentMap: Map<string, string>,
  unit: IndentUnit,
): string | undefined {
  if (indent === "") return "";
  const direct = indentMap.get(indent);
  if (direct !== undefined) return direct;
  const repeats = unit.from.length > 0 ? indent.length / unit.from.length : 0;
  if (Number.isInteger(repeats) && repeats > 0 && unit.from.repeat(repeats) === indent) {
    return unit.to.repeat(repeats);
  }
  return undefined;
}

export function retargetReplacementIndentation(
  newText: string,
  oldText: string,
  correctedOldText: string,
): string | undefined {
  const newline = newText.includes("\r\n") ? "\r\n" : "\n";
  const oldLines = oldText.replace(/\r\n/g, "\n").split("\n");
  const correctedLines = correctedOldText.replace(/\r\n/g, "\n").split("\n");
  if (oldLines.length !== correctedLines.length) return undefined;

  const indentMap = correctedIndentMap(oldLines, correctedLines);
  if (indentMap.size === 0) return undefined;
  const unit = smallestIndentUnit(indentMap);

  let changed = false;
  const retargetedLines: string[] = [];
  for (const line of newText.replace(/\r\n/g, "\n").split("\n")) {
    const indent = leadingIndent(line);
    if (indent === line) {
      retargetedLines.push(line);
      continue;
    }
    const resolved = retargetedIndent(indent, indentMap, unit);
    if (resolved === undefined) return undefined;
    changed ||= resolved !== indent;
    retargetedLines.push(resolved + line.slice(indent.length));
  }

  return changed ? retargetedLines.join(newline) : undefined;
}
