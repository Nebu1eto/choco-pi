export type SymbolKind =
  | "function"
  | "class"
  | "variable"
  | "interface"
  | "type"
  | "method"
  | "property";

export interface Symbol {
  id: string;
  name: string;
  kind: SymbolKind;
  filePath: string;
  line: number;
  endLine?: number;
  column: number;
  signature?: string;
  isExported: boolean;
  visibility?: "private" | "protected";
  local?: boolean;
  doc?: string;
  docStartLine?: number;
  decorators?: string[];
  isAsync?: boolean;
}

export type CallGraphEvidenceKind = "calls" | "references";
export type SymbolReferenceKind = "call" | "type" | "unknown";
export type SymbolResolution = "exact" | "import" | "receiver-type" | "name-only" | "unresolved";

export interface SymbolRef {
  symbolId: string;
  symbolName?: string;
  filePath: string;
  line: number;
  column: number;
  context?: string;
  evidenceKind?: CallGraphEvidenceKind;
  referenceKind?: SymbolReferenceKind;
  targetId?: string;
  callerSymbolId?: string;
  resolution?: SymbolResolution;
  targetName?: string;
  targetKind?: string;
  targetFilePath?: string;
  targetLine?: number;
  targetColumn?: number;
}
