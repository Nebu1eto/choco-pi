import type { RuntimeValue } from "@choco-pi/shared/runtime-values";

import { hasRuntimeType, isRecord, type RuntimeRecord } from "../parsing.ts";
import { getEditableRefEvidence } from "./editable-ref-evidence.ts";
import { isAgentBrowserResultRecord, parseAgentBrowserResultRecord } from "./runtime-guards.ts";
import type { AgentBrowserResultRecord } from "./contracts.ts";
import { compareRefIds, normalizeWhitespace } from "./text.ts";

export interface SnapshotRefEntry {
  id: string;
  isEditable?: boolean;
  lineIndex?: number;
  name: string;
  refData?: AgentBrowserResultRecord;
  role: string;
}

export interface SnapshotLineRefInfo {
  index: number;
  name: string;
  raw: string;
  ref?: string;
  role: string;
}

function findSnapshotRefs(data: RuntimeRecord<RuntimeValue>): RuntimeValue {
  if (isRecord(data.refs)) return data.refs;
  if (isRecord(data.snapshot) && isRecord(data.snapshot.refs)) return data.snapshot.refs;
  return undefined;
}

export function getSnapshotRefRecord(data: RuntimeValue): AgentBrowserResultRecord | undefined {
  if (!isRecord(data)) return undefined;
  return parseAgentBrowserResultRecord(findSnapshotRefs(data));
}

function getSnapshotTreeText(data: RuntimeValue): string {
  if (!isRecord(data)) return "";
  if (hasRuntimeType(data.snapshot, "string")) return data.snapshot;
  if (isRecord(data.snapshot) && hasRuntimeType(data.snapshot.tree, "string"))
    return data.snapshot.tree;
  return "";
}

export function getSnapshotLineTextByRef(data: RuntimeValue): Map<string, string> {
  const snapshot = getSnapshotTreeText(data);
  const lineByRef = new Map<string, string>();
  for (const line of snapshot.split("\n")) {
    const ref = /\bref=([^,\]\s]+)/.exec(line)?.[1];
    if (!ref || lineByRef.has(ref)) continue;
    lineByRef.set(ref, line);
  }
  return lineByRef;
}

export function getSnapshotRefEntries<Value>(data: Record<string, Value>): SnapshotRefEntry[] {
  const refs = getSnapshotRefRecord(data);
  if (!refs) return [];

  return Object.entries(refs)
    .map(([id, value]) => {
      if (!isRecord(value)) {
        return { id, name: "", role: "unknown" } satisfies SnapshotRefEntry;
      }
      const name = hasRuntimeType(value.name, "string") ? normalizeWhitespace(value.name) : "";
      const role =
        hasRuntimeType(value.role, "string") && value.role.length > 0 ? value.role : "unknown";
      const isEditable = getEditableRefEvidence({ ref: value });
      const refData = isAgentBrowserResultRecord(value) ? value : undefined;
      return { id, isEditable, name, refData, role } satisfies SnapshotRefEntry;
    })
    .sort((a, b) => compareRefIds(a.id, b.id));
}

function isEditableSnapshotLine(line: SnapshotLineRefInfo): boolean | undefined {
  const editableEvidence = getEditableRefEvidence({ text: line.raw });
  if (editableEvidence !== undefined) return editableEvidence;
  return line.role === "searchbox" || line.role === "textbox" || line.role === "combobox"
    ? true
    : undefined;
}

export function getSnapshotRefRole(
  entry: RuntimeValue,
  editableEvidence: boolean | undefined,
): string {
  const role = isRecord(entry) ? entry.role : undefined;
  const rawRole = hasRuntimeType(role, "string") && role.length > 0 ? role : "unknown";
  const normalizedRole = rawRole.toLowerCase();
  if ((normalizedRole === "generic" || normalizedRole === "unknown") && editableEvidence === true) {
    return "textbox";
  }
  return rawRole;
}

export function enrichSnapshotRefEntries(
  refEntries: SnapshotRefEntry[],
  snapshotLines: SnapshotLineRefInfo[],
): SnapshotRefEntry[] {
  const lineByRef = new Map<string, SnapshotLineRefInfo>();
  for (const line of snapshotLines) {
    if (!line.ref || lineByRef.has(line.ref)) continue;
    lineByRef.set(line.ref, line);
  }

  return refEntries.map((entry) => {
    const line = lineByRef.get(entry.id);
    const lineRole = line && line.role !== "unknown" ? line.role : undefined;
    const editableEvidence = getEditableRefEvidence({ ref: entry.refData, text: line?.raw });
    const hasEditableRole = line
      ? isEditableSnapshotLine(line) === true && !["unknown", "generic"].includes(line.role)
      : false;
    const isEditable = editableEvidence === true || (editableEvidence !== false && hasEditableRole);
    const roleFromRefOrLine =
      entry.role !== "unknown" && entry.role !== "generic" ? entry.role : (lineRole ?? entry.role);
    const role = getSnapshotRefRole({ role: roleFromRefOrLine }, isEditable);
    return {
      ...entry,
      isEditable,
      lineIndex: line?.index,
      name: entry.name.length > 0 ? entry.name : (line?.name ?? ""),
      role,
    } satisfies SnapshotRefEntry;
  });
}
