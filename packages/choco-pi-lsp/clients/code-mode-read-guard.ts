import * as path from "node:path";
import { arr, compile, lit, obj, str } from "@earendil-works/pi-schema";
import {
  type CodeModeBrokerHooks,
  type CodeModeNestedCall,
  type CodeModeNestedCompletion,
  type CodeModePreflightResult,
  type CodeModeSessionRunner,
  type PreflightEventBus,
  subscribeCodeModeBroker,
} from "./code-mode-broker.ts";
import { resolveHostToolPath } from "./path-utils.ts";
import {
  guardNestedToolCall,
  type NestedGuardTarget,
  type ToolCallDeps,
} from "./runtime-tool-call.ts";
import { isString, readObjectProperty, type LspBoundaryValue } from "./runtime-guards.ts";

/** Native tool-call dependencies plus the live switches the nested read guard consults. */
export interface CodeModeReadGuardDeps extends Omit<ToolCallDeps, "event" | "ctx" | "lensEnabled"> {
  isLensEnabled(): boolean;
  noteEditBlocked(toolName: string, input: LspBoundaryValue, cwd: string): void;
}

interface NestedGuardRequest {
  readonly target: NestedGuardTarget;
  readonly toolName: string;
  readonly input: LspBoundaryValue;
}

const PATCH_FILE_HEADERS: ReadonlyArray<readonly [string, "edit" | "write"]> = [
  ["*** Update File: ", "edit"],
  ["*** Delete File: ", "edit"],
  ["*** Add File: ", "write"],
  ["*** Move to: ", "write"],
];
const TRAILING_PATCH_PATH_WHITESPACE =
  /[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/u;
const NESTED_FILE_TOOLS: ReadonlyMap<string, NestedGuardTarget> = new Map([
  ["read", "read"],
  ["edit", "edit"],
  ["write", "write"],
]);

const isAppliedPatchResult = compile(
  obj(
    {
      details: obj(
        {
          status: lit("success"),
          result: obj(
            { changedFiles: arr(str()), createdFiles: arr(str()), deletedFiles: arr(str()) },
            { open: true },
          ),
        },
        { open: true },
      ),
    },
    { open: true },
  ),
).check;

function patchPath(rawPath: string, cwd: string): string | undefined {
  const normalized = rawPath.replace(/[\t\r]/g, "").replace(TRAILING_PATCH_PATH_WHITESPACE, "");
  return normalized ? path.resolve(cwd, normalized) : undefined;
}

function patchHeaderRequest(line: string, cwd: string): NestedGuardRequest | undefined {
  for (const [header, toolName] of PATCH_FILE_HEADERS) {
    if (!line.startsWith(header)) continue;
    const filePath = patchPath(line.slice(header.length), cwd);
    return filePath ? { target: "whole-file", toolName, input: { path: filePath } } : undefined;
  }
  return undefined;
}

function patchGuardRequests(patchText: string, cwd: string): NestedGuardRequest[] {
  return patchText.split("\n").flatMap((line) => {
    const request = patchHeaderRequest(line.trimStart(), cwd);
    return request ? [request] : [];
  });
}

function nestedGuardRequests(call: CodeModeNestedCall): NestedGuardRequest[] {
  const target = NESTED_FILE_TOOLS.get(call.toolName);
  if (target) return [{ target, toolName: call.toolName, input: call.input }];
  if (call.toolName === "apply_patch" && isString(call.input))
    return patchGuardRequests(call.input, call.cwd);
  return [];
}

function writtenPaths(completion: CodeModeNestedCompletion): string[] {
  if (completion.toolName === "edit" || completion.toolName === "write") {
    const inputPath = readObjectProperty(completion.input, "path");
    return isString(inputPath) ? [resolveHostToolPath(inputPath, completion.cwd)] : [];
  }
  if (completion.toolName !== "apply_patch" || !isAppliedPatchResult(completion.result)) return [];
  const { changedFiles, createdFiles, deletedFiles } = completion.result.details.result;
  const deleted = new Set(deletedFiles);
  return [...new Set([...changedFiles, ...createdFiles])]
    .filter((filePath) => !deleted.has(filePath))
    .map((filePath) => path.resolve(completion.cwd, filePath));
}

async function guardNestedCall(
  deps: CodeModeReadGuardDeps,
  call: CodeModeNestedCall,
): Promise<CodeModePreflightResult> {
  const generation = deps.runtime.sessionGeneration;
  const lensEnabled = deps.isLensEnabled();
  if (!lensEnabled) return undefined;
  for (const request of nestedGuardRequests(call)) {
    const verdict = await guardNestedToolCall(
      {
        ...deps,
        event: { toolName: request.toolName, input: request.input },
        ctx: { cwd: call.cwd },
        lensEnabled,
      },
      request.target,
    );
    if (!deps.runtime.isCurrentSession(generation)) return undefined;
    if (!verdict?.block) continue;
    deps.noteEditBlocked(request.toolName, request.input, call.cwd);
    return { block: true, reason: verdict.reason ?? `Read guard blocked ${call.toolName}` };
  }
  return undefined;
}

export function guardDirectPatch(
  deps: CodeModeReadGuardDeps,
  input: LspBoundaryValue,
  cwd: string,
): Promise<CodeModePreflightResult> {
  const patchText = readObjectProperty(input, "input");
  return guardNestedCall(deps, { toolName: "apply_patch", input: patchText, cwd });
}

async function recordNestedWrites(
  deps: CodeModeReadGuardDeps,
  completion: CodeModeNestedCompletion,
): Promise<void> {
  const generation = deps.runtime.sessionGeneration;
  if (completion.isError || !deps.isLensEnabled()) return;
  for (const filePath of writtenPaths(completion)) {
    await deps.runtime.readGuard.recordWrittenAsync(filePath);
    if (!deps.runtime.isCurrentSession(generation)) return;
  }
}

export function createCodeModeReadGuardHooks(
  deps: CodeModeReadGuardDeps,
  runInSession: CodeModeSessionRunner = (fn) => fn(),
): CodeModeBrokerHooks {
  return {
    preflight: (call) => runInSession(() => guardNestedCall(deps, call)),
    observer: (completion) => runInSession(() => recordNestedWrites(deps, completion)),
  };
}

export function registerCodeModeReadGuard(
  events: PreflightEventBus,
  deps: CodeModeReadGuardDeps,
  runInSession?: CodeModeSessionRunner,
): () => void {
  return subscribeCodeModeBroker(events, createCodeModeReadGuardHooks(deps, runInSession));
}
