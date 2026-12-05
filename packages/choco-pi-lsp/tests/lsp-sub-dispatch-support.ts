import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createDispatchContext,
  resolveDispatchLanguageRoot,
  RunnerRegistry,
} from "../clients/dispatch/dispatcher.ts";
import { FactStore } from "../clients/dispatch/fact-store.ts";
import type {
  Diagnostic,
  DispatchContext,
  RunnerDefinition,
  RunnerResult,
} from "../clients/dispatch/types.ts";

export interface DispatchWorkspace {
  dir: string;
  filePath: string;
}

export async function createDispatchWorkspace(fileName = "module.ts"): Promise<DispatchWorkspace> {
  const dir = await mkdtemp(path.join(tmpdir(), "lsp-sub-dispatch-"));
  const filePath = path.join(dir, fileName);
  await writeFile(filePath, "export const value = 1;\n");
  return { dir, filePath };
}

export async function dispatchContextFor(
  workspace: DispatchWorkspace,
  flags: Record<string, boolean> = {},
  facts: FactStore = new FactStore(),
): Promise<DispatchContext> {
  return createDispatchContext(
    workspace.filePath,
    workspace.dir,
    { getFlag: (flag: string) => flags[flag] },
    facts,
    { languageRoot: await resolveDispatchLanguageRoot(workspace.filePath, workspace.dir) },
  );
}

export function fakeDiagnostic(
  id: string,
  semantic: Diagnostic["semantic"],
  overrides: Partial<Diagnostic> = {},
): Diagnostic {
  return {
    id,
    message: `${id} message`,
    filePath: "lsp:1",
    line: 3,
    column: 2,
    severity: semantic === "blocking" ? "error" : "warning",
    semantic,
    tool: "fake",
    rule: id,
    ...overrides,
  };
}

export function fakeRunner(
  id: string,
  run: (ctx: DispatchContext) => Promise<RunnerResult>,
  extra: Partial<RunnerDefinition> = {},
): RunnerDefinition {
  return { id, appliesTo: ["jsts"], priority: 10, enabledByDefault: true, run, ...extra };
}

export function registryOf(runners: RunnerDefinition[]): RunnerRegistry {
  const registry = new RunnerRegistry();
  for (const runner of runners) registry.register(runner);
  return registry;
}
