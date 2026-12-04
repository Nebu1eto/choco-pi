import { logLatency } from "../../latency-logger.ts";
import { isJstsFactFile } from "../../file-kinds.ts";
import type { FactProvider } from "../fact-provider-types.ts";
import {
  childrenOfType,
  firstChildOfType,
  withFactTree,
  type TsNode,
  walk,
} from "./tree-sitter-facts.ts";

export interface ImportEntry {
  source: string;
  names: string[];
  defaultName?: string;
  namespace?: string;
  isDynamic?: boolean;
  moduleType?: "esm" | "cjs" | "unknown";
}

export interface ReExportEntry {
  source: string;
  names: string[];
}

function stripQuotes(raw: string): string {
  return raw.replace(/^["'`]+|["'`]+$/g, "");
}

function parseStaticImport(
  node: TsNode,
  moduleType: "esm" | "cjs" | "unknown",
): ImportEntry | null {
  const sourceNode = firstChildOfType(node, "string");
  if (!sourceNode) return null;
  const source = stripQuotes(sourceNode.text);

  const clause = firstChildOfType(node, "import_clause");
  if (!clause) {
    return { source, names: [], moduleType };
  }

  const entry: ImportEntry = { source, names: [], moduleType };
  for (const child of clause.children ?? []) {
    if (child) applyImportClauseChild(entry, child);
  }
  return entry;
}

function lastIdentifierText(node: TsNode): string | undefined {
  const ids = childrenOfType(node, "identifier");
  return ids.length ? ids[ids.length - 1].text : undefined;
}

function applyImportClauseChild(entry: ImportEntry, child: TsNode): void {
  if (child.type === "identifier") {
    entry.defaultName = child.text;
    return;
  }
  if (child.type === "namespace_import") {
    const id = firstChildOfType(child, "identifier");
    if (id) entry.namespace = id.text;
    return;
  }
  if (child.type !== "named_imports") return;
  for (const spec of childrenOfType(child, "import_specifier")) {
    const local = lastIdentifierText(spec);
    if (local) entry.names.push(local);
  }
}

function parseReExport(node: TsNode): ReExportEntry | null {
  const sourceNode = firstChildOfType(node, "string");
  if (!sourceNode) return null;
  const source = stripQuotes(sourceNode.text);

  const clause = firstChildOfType(node, "export_clause");
  if (!clause) {
    return { source, names: [] };
  }
  const names: string[] = [];
  for (const spec of childrenOfType(clause, "export_specifier")) {
    const name = lastIdentifierText(spec);
    if (name) names.push(name);
  }
  return { source, names };
}

type ModuleType = "esm" | "cjs" | "unknown";

interface DynamicImport {
  source: string;
  kind: "import" | "require";
}

interface TopLevelModuleStatements {
  hasEsm: boolean;
  importNodes: TsNode[];
  reExportNodes: TsNode[];
}

function classifyTopLevelStatements(root: TsNode): TopLevelModuleStatements {
  const statements: TopLevelModuleStatements = {
    hasEsm: false,
    importNodes: [],
    reExportNodes: [],
  };
  for (const child of root.children ?? []) {
    if (!child) continue;
    if (child.type === "import_statement") {
      statements.hasEsm = true;
      statements.importNodes.push(child);
      continue;
    }
    if (child.type !== "export_statement") continue;
    const isReExport = Boolean(firstChildOfType(child, "string"));
    if (isReExport || firstChildOfType(child, "export_clause")) statements.hasEsm = true;
    if (isReExport) statements.reExportNodes.push(child);
  }
  return statements;
}

function dynamicImportOf(node: TsNode): DynamicImport | undefined {
  const callee = node.children?.[0];
  const args = firstChildOfType(node, "arguments");
  const strArg = args ? firstChildOfType(args, "string") : undefined;
  if (!strArg) return undefined;
  const source = stripQuotes(strArg.text);
  if (callee?.type === "import") return { source, kind: "import" };
  if (callee?.type === "identifier" && callee.text === "require") {
    return { source, kind: "require" };
  }
  return undefined;
}

function isModuleExportsAccess(node: TsNode): boolean {
  const obj = node.children?.[0];
  if (obj?.type !== "identifier" || obj.text !== "module") return false;
  return firstChildOfType(node, "property_identifier")?.text === "exports";
}

interface DynamicImportScan {
  dynamicImports: DynamicImport[];
  hasCjs: boolean;
}

function collectDynamicImports(root: TsNode): DynamicImportScan {
  const dynamicImports: DynamicImport[] = [];
  let hasCjs = false;
  walk(root, (node) => {
    if (node.type === "call_expression") {
      const dynamicImport = dynamicImportOf(node);
      if (!dynamicImport) return;
      dynamicImports.push(dynamicImport);
      if (dynamicImport.kind === "require") hasCjs = true;
    } else if (node.type === "member_expression" && isModuleExportsAccess(node)) {
      hasCjs = true;
    }
  });
  return { dynamicImports, hasCjs };
}

function resolveModuleType(hasEsm: boolean, hasCjs: boolean): ModuleType {
  if (hasEsm) return "esm";
  if (hasCjs) return "cjs";
  return "unknown";
}

function buildImportEntries(
  importNodes: TsNode[],
  dynamicImports: DynamicImport[],
  moduleType: ModuleType,
): ImportEntry[] {
  const imports: ImportEntry[] = [];
  for (const node of importNodes) {
    const entry = parseStaticImport(node, moduleType);
    if (entry) imports.push(entry);
  }
  for (const d of dynamicImports) {
    imports.push(
      d.kind === "import"
        ? { source: d.source, names: [], isDynamic: true, moduleType }
        : { source: d.source, names: [], moduleType: "cjs" },
    );
  }
  return imports;
}

function logImportFacts(
  filePath: string,
  moduleType: ModuleType,
  imports: ImportEntry[],
  dynamicCount: number,
  reexports: ReExportEntry[],
): void {
  if (dynamicCount === 0 && reexports.length === 0) return;
  const event = Object.assign(
    { type: "phase" as const },
    {
      type: "call_graph_facts" as const,
      filePath,
      durationMs: 0,
      metadata: {
        moduleType,
        staticImports: imports.length - dynamicCount,
        dynamicImports: dynamicCount,
        reexports: reexports.length,
        starReexports: reexports.filter((r) => r.names.length === 0).length,
      },
    },
  );
  logLatency(event);
}

export const importFactProvider: FactProvider = {
  id: "fact.file.imports",
  provides: ["file.imports", "file.reexports", "file.importFactsCoverage"],
  requires: ["file.content"],
  appliesTo(ctx) {
    return isJstsFactFile(ctx.filePath);
  },
  async run(ctx, store) {
    const content = store.getFileFact(ctx.filePath, "file.content");
    const setEmpty = (complete = false) => {
      store.setFileFact(ctx.filePath, "file.imports", []);
      store.setFileFact(ctx.filePath, "file.reexports", []);
      store.setFileFact(
        ctx.filePath,
        "file.importFactsCoverage",
        complete ? "complete" : "unavailable",
      );
    };
    if (content == null) {
      setEmpty();
      return;
    }

    const parsed = await withFactTree(ctx.filePath, content, (root) => {
      const statements = classifyTopLevelStatements(root);
      const { dynamicImports, hasCjs } = collectDynamicImports(root);
      const moduleType = resolveModuleType(statements.hasEsm, hasCjs);

      const imports = buildImportEntries(statements.importNodes, dynamicImports, moduleType);
      store.setFileFact(ctx.filePath, "file.imports", imports);

      const reexports: ReExportEntry[] = [];
      for (const node of statements.reExportNodes) {
        const r = parseReExport(node);
        if (r) reexports.push(r);
      }
      store.setFileFact(ctx.filePath, "file.reexports", reexports);

      logImportFacts(ctx.filePath, moduleType, imports, dynamicImports.length, reexports);
    });
    if (!parsed.parsed) setEmpty();
    else store.setFileFact(ctx.filePath, "file.importFactsCoverage", "complete");
  },
};
