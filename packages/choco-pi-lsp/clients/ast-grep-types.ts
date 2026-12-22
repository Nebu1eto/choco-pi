export interface RuleDescription {
  id: string;
  message: string;
  note?: string;
  fix?: string;
  severity: "error" | "warning" | "info" | "hint";
  grade?: number;
}

interface AstGrepMetaVarNode {
  text: string;
  range: {
    start: { line: number; column: number };
    end: { line: number; column: number };
  };
}

export interface AstGrepMatch {
  file: string;
  range: {
    start: { line: number; column: number };
    end: { line: number; column: number };
  };
  text: string;
  lines?: string;
  language?: string;
  replacement?: string;
  metaVariables?: {
    single: Record<string, AstGrepMetaVarNode>;
    multi: Record<string, AstGrepMetaVarNode[]>;
    transformed: Record<string, string>;
  };
  labels?: Array<{
    range: {
      start: { line: number; column: number };
      end: { line: number; column: number };
    };
  }>;
}

export interface AstGrepDiagnostic {
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  severity: "error" | "warning" | "info" | "hint";
  message: string;
  rule: string;
  ruleDescription?: RuleDescription;
  file: string;
  fix?: string;
  note?: string;
}
