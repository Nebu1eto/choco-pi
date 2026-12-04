export type StatusEntry = {
  kind: "ordinary" | "renamed" | "unmerged" | "untracked";
  xy: string;
  path: string;
  origPath?: string;
  submodule: boolean;
};

export type StatusReport = {
  head: string | null;
  branch: string | null;
  entries: StatusEntry[];
};

export function nulFields(output: string): string[] {
  const fields = output.split("\0");
  if (fields.at(-1) === "") fields.pop();
  return fields;
}

function afterFields(
  record: string,
  count: number,
): { fields: string[]; rest: string } | undefined {
  const fields: string[] = [];
  let offset = 0;
  for (let index = 0; index < count; index += 1) {
    const space = record.indexOf(" ", offset);
    if (space < 0) return undefined;
    fields.push(record.slice(offset, space));
    offset = space + 1;
  }
  return { fields, rest: record.slice(offset) };
}

function applyBranchHeader(report: StatusReport, record: string): boolean {
  if (record.startsWith("# branch.oid ")) {
    const oid = record.slice("# branch.oid ".length);
    report.head = oid === "(initial)" ? null : oid;
    return true;
  }
  if (record.startsWith("# branch.head ")) {
    const head = record.slice("# branch.head ".length);
    report.branch = head === "(detached)" ? null : head;
    return true;
  }
  return false;
}

function isSubmodule(field: string | undefined): boolean {
  return (field ?? "N").startsWith("S");
}

function trackedEntry(
  record: string,
  count: number,
  kind: "ordinary" | "unmerged",
  defaultXy: string,
): StatusEntry | undefined {
  const parsed = afterFields(record, count);
  if (!parsed) return undefined;
  return {
    kind,
    xy: parsed.fields[1] ?? defaultXy,
    path: parsed.rest,
    submodule: isSubmodule(parsed.fields[2]),
  };
}

function renamedEntry(record: string, origPath: string): StatusEntry | undefined {
  const parsed = afterFields(record, 9);
  if (!parsed) return undefined;
  return {
    kind: "renamed",
    xy: parsed.fields[1] ?? "..",
    path: parsed.rest,
    origPath,
    submodule: isSubmodule(parsed.fields[2]),
  };
}

function singleFieldEntry(record: string): StatusEntry | undefined {
  if (record.startsWith("1 ")) return trackedEntry(record, 8, "ordinary", "..");
  if (record.startsWith("u ")) return trackedEntry(record, 10, "unmerged", "UU");
  if (record.startsWith("? ")) {
    return { kind: "untracked", xy: "??", path: record.slice(2), submodule: false };
  }
  return undefined;
}

export function parseStatusV2(output: string): StatusReport {
  const report: StatusReport = { head: null, branch: null, entries: [] };
  const fields = nulFields(output);
  for (let index = 0; index < fields.length; index += 1) {
    const record = fields[index] ?? "";
    if (applyBranchHeader(report, record)) continue;
    let entry: StatusEntry | undefined;
    if (record.startsWith("2 ")) {
      index += 1;
      entry = renamedEntry(record, fields[index] ?? "");
    } else {
      entry = singleFieldEntry(record);
    }
    if (entry) report.entries.push(entry);
  }
  return report;
}

export type RawChange = {
  status: string;
  path: string;
  oldPath?: string;
  oldMode: string;
  newMode: string;
  oldHash?: string;
  newHash?: string;
};

export type LineCounts = {
  additions: number | null;
  deletions: number | null;
  binary: boolean;
};

export type RawNumstat = {
  changes: RawChange[];
  counts: Map<string, LineCounts>;
};

function addCounts(counts: Map<string, LineCounts>, path: string, next: LineCounts): void {
  const previous = counts.get(path);
  if (!previous) {
    counts.set(path, next);
    return;
  }
  const binary = previous.binary || next.binary;
  counts.set(path, {
    binary,
    additions:
      binary || previous.additions === null || next.additions === null
        ? null
        : previous.additions + next.additions,
    deletions:
      binary || previous.deletions === null || next.deletions === null
        ? null
        : previous.deletions + next.deletions,
  });
}

function countOf(value: string): number | null {
  if (value === "-") return null;
  const count = Number(value);
  return Number.isInteger(count) && count >= 0 ? count : null;
}

function readRawChange(fields: readonly string[], at: number, changes: RawChange[]): number {
  const parts = (fields[at] ?? "").slice(1).split(" ");
  const status = (parts[4] ?? "").slice(0, 1);
  const first = fields[at + 1] ?? "";
  const modes = {
    oldMode: parts[0] ?? "",
    newMode: parts[1] ?? "",
    oldHash: parts[2] ?? "",
    newHash: parts[3] ?? "",
  };
  if (status !== "R" && status !== "C") {
    changes.push({ status, path: first, ...modes });
    return at + 2;
  }
  changes.push({ status, path: fields[at + 2] ?? "", oldPath: first, ...modes });
  return at + 3;
}

function readNumstatRecord(
  fields: readonly string[],
  at: number,
  counts: Map<string, LineCounts>,
): number {
  const record = fields[at] ?? "";
  const firstTab = record.indexOf("\t");
  const secondTab = firstTab < 0 ? -1 : record.indexOf("\t", firstTab + 1);
  if (secondTab < 0) return at + 1;
  const additions = countOf(record.slice(0, firstTab));
  const deletions = countOf(record.slice(firstTab + 1, secondTab));
  const binary = additions === null && deletions === null;
  const inlinePath = record.slice(secondTab + 1);
  const renamed = inlinePath === "";
  const path = renamed ? (fields[at + 2] ?? "") : inlinePath;
  addCounts(counts, path, { additions, deletions, binary });
  return renamed ? at + 3 : at + 1;
}

export function parseRawNumstat(output: string): RawNumstat {
  const fields = nulFields(output);
  const changes: RawChange[] = [];
  const counts = new Map<string, LineCounts>();
  let index = 0;
  while (index < fields.length) {
    const record = fields[index] ?? "";
    index = record.startsWith(":")
      ? readRawChange(fields, index, changes)
      : readNumstatRecord(fields, index, counts);
  }
  return { changes, counts };
}

export function comparePaths(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}
