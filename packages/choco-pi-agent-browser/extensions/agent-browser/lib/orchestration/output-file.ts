import { mkdir, realpath, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";

import { getAgentBrowserStoragePathValidationError } from "../managed-session-state-policy.ts";
import {
  hasRuntimeType,
  isRecord,
  isRuntimeArray,
  type RuntimeRecord,
  type RuntimeValue,
} from "../parsing.ts";
import type { AgentBrowserToolResult } from "./browser-run/types.ts";

interface OutputPayload {
  source: AgentBrowserOutputFileDetails["source"];
  value: AgentBrowserToolResult["details"];
}

function isOutputString(value: OutputPayload["value"]): value is string {
  return hasRuntimeType(value, "string");
}

function isDetailString(value: AgentBrowserToolResult["details"]): value is string {
  return hasRuntimeType(value, "string");
}

export interface AgentBrowserOutputFileDetails {
  absolutePath: string;
  bytes?: number;
  error?: string;
  path: string;
  source: "content.text" | "details.data";
  status: "failed" | "saved";
}

export function normalizeRequestedOutputPath(path: string): string {
  return path.startsWith("@") ? path.slice(1) : path;
}

function getTextContent(result: AgentBrowserToolResult): string {
  return (
    result.content
      ?.filter((item): item is { text: string; type: "text" } => item.type === "text")
      .map((item) => item.text)
      .join("\n\n") ?? ""
  );
}

function getOutputPayload(result: AgentBrowserToolResult): OutputPayload {
  const details = isRecord(result.details) ? result.details : undefined;
  if (details?.data !== undefined) return { source: "details.data", value: details.data };
  return { source: "content.text", value: getTextContent(result) };
}

function serializeOutputPayload(value: OutputPayload["value"]): string {
  return isOutputString(value) ? value : `${JSON.stringify(value, null, 2)}\n`;
}

function appendOutputFileNotice(
  result: AgentBrowserToolResult,
  message: string,
): AgentBrowserToolResult["content"] {
  const content: NonNullable<AgentBrowserToolResult["content"]> = [...(result.content ?? [])];
  if (content[0]?.type === "text") {
    content[0] = { ...content[0], text: `${content[0].text}\n\n${message}` };
    return content;
  }
  return [{ type: "text", text: message }, ...content];
}

export function getAgentBrowserOutputPathValidationError(
  outputPath: string | undefined,
  cwd: string,
): string | undefined {
  return outputPath
    ? getAgentBrowserStoragePathValidationError(normalizeRequestedOutputPath(outputPath), cwd)
    : undefined;
}

interface OutputDestination {
  absolutePath: string;
  requestedPath: string;
}

interface OutputPathRequest {
  cwd: string;
  outputPath?: string;
  preserveTextContent?: boolean;
  result: AgentBrowserToolResult;
}

type ResultDetailsRecord = RuntimeRecord<RuntimeValue>;

const ARTIFACT_ALIAS_MESSAGE =
  "output_path resolves to the same file as a browser artifact destination; choose a separate output_path or omit it. The browser artifact was preserved.";

function getArtifactPathField(artifact: ResultDetailsRecord): string | undefined {
  if (isDetailString(artifact.absolutePath)) return artifact.absolutePath;
  return isDetailString(artifact.path) ? artifact.path : undefined;
}

function getArtifactPaths(result: AgentBrowserToolResult, cwd: string): string[] {
  const details = isRecord(result.details) ? result.details : undefined;
  if (!details || !isRuntimeArray(details.artifacts)) return [];
  return details.artifacts.flatMap((artifact) => {
    if (!isRecord(artifact)) return [];
    const path = getArtifactPathField(artifact);
    return path ? [isAbsolute(path) ? path : resolve(cwd, path)] : [];
  });
}

async function pathsReferToSameFile(left: string, right: string): Promise<boolean> {
  if (resolve(left) === resolve(right)) return true;
  try {
    if ((await realpath(left)) === (await realpath(right))) return true;
  } catch {}
  try {
    const [leftStat, rightStat] = await Promise.all([stat(left), stat(right)]);
    return leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino;
  } catch {
    return false;
  }
}

async function aliasesBrowserArtifact(
  absolutePath: string,
  result: AgentBrowserToolResult,
  cwd: string,
): Promise<boolean> {
  for (const artifactPath of getArtifactPaths(result, cwd))
    if (await pathsReferToSameFile(absolutePath, artifactPath)) return true;
  return false;
}

function isFailedResult(result: AgentBrowserToolResult): boolean {
  if (result.isError) return true;
  return isRecord(result.details) && result.details.resultCategory === "failure";
}

function resolveOutputDestination(cwd: string, outputPath: string): OutputDestination {
  const requestedPath = normalizeRequestedOutputPath(outputPath);
  const absolutePath = isAbsolute(requestedPath) ? requestedPath : resolve(cwd, requestedPath);
  return { absolutePath, requestedPath };
}

function omitSuccessCategory(details: ResultDetailsRecord): ResultDetailsRecord {
  const rest = { ...details };
  delete rest.successCategory;
  return rest;
}

function buildOutputPathValidationFailure(validationError: string): AgentBrowserToolResult {
  return {
    content: [{ type: "text", text: validationError }],
    details: { failureCategory: "validation-error", resultCategory: "failure", validationError },
    isError: true,
  };
}

function buildArtifactAliasRejection(
  result: AgentBrowserToolResult,
  destination: OutputDestination,
  payload: OutputPayload,
): AgentBrowserToolResult {
  const outputFile: AgentBrowserOutputFileDetails = {
    absolutePath: destination.absolutePath,
    error: ARTIFACT_ALIAS_MESSAGE,
    path: destination.requestedPath,
    source: payload.source,
    status: "failed",
  };
  const details = isRecord(result.details) ? omitSuccessCategory(result.details) : {};
  return {
    ...result,
    content: appendOutputFileNotice(result, `Output file rejected: ${ARTIFACT_ALIAS_MESSAGE}`),
    details: {
      ...details,
      failureCategory: "validation-error",
      outputFile,
      resultCategory: "failure",
    },
    isError: true,
  };
}

async function writeOutputPayload(absolutePath: string, payload: OutputPayload): Promise<number> {
  const serialized = serializeOutputPayload(payload.value);
  await mkdir(dirname(absolutePath), { recursive: true });
  await writeFile(absolutePath, serialized, "utf8");
  return Buffer.byteLength(serialized, "utf8");
}

function buildSavedOutputResult(
  request: OutputPathRequest,
  destination: OutputDestination,
  payload: OutputPayload,
  bytes: number,
): AgentBrowserToolResult {
  const { result } = request;
  const outputFile: AgentBrowserOutputFileDetails = {
    absolutePath: destination.absolutePath,
    bytes,
    path: destination.requestedPath,
    source: payload.source,
    status: "saved",
  };
  const details = isRecord(result.details) ? { ...result.details, outputFile } : { outputFile };
  return {
    ...result,
    content: request.preserveTextContent
      ? result.content
      : appendOutputFileNotice(
          result,
          `Output file: ${destination.requestedPath} (${bytes} bytes from ${payload.source}).`,
        ),
    details,
  };
}

function buildFailedOutputDetails(
  details: AgentBrowserToolResult["details"],
  outputFile: AgentBrowserOutputFileDetails,
): AgentBrowserToolResult["details"] {
  if (!isRecord(details))
    return { failureCategory: "upstream-error", outputFile, resultCategory: "failure" };
  const rest = omitSuccessCategory(details);
  return {
    ...rest,
    failureCategory: rest.failureCategory ?? "upstream-error",
    outputFile,
    resultCategory: "failure",
  };
}

function buildFailedOutputResult(
  request: OutputPathRequest,
  destination: OutputDestination,
  payload: OutputPayload,
  error: Error | string,
): AgentBrowserToolResult {
  const { result } = request;
  const message = error instanceof Error ? error.message : error;
  const outputFile: AgentBrowserOutputFileDetails = {
    absolutePath: destination.absolutePath,
    error: message,
    path: destination.requestedPath,
    source: payload.source,
    status: "failed",
  };
  return {
    ...result,
    content: request.preserveTextContent
      ? result.content
      : appendOutputFileNotice(
          result,
          `Output file failed: ${destination.requestedPath} (${message}).`,
        ),
    details: buildFailedOutputDetails(result.details, outputFile),
    isError: true,
  };
}

export async function applyAgentBrowserOutputPath(
  request: OutputPathRequest,
): Promise<AgentBrowserToolResult> {
  const { cwd, outputPath, result } = request;
  if (!outputPath) return result;
  const validationError = getAgentBrowserOutputPathValidationError(outputPath, cwd);
  if (validationError) return buildOutputPathValidationFailure(validationError);
  if (isFailedResult(result)) return result;
  const destination = resolveOutputDestination(cwd, outputPath);
  const payload = getOutputPayload(result);
  if (await aliasesBrowserArtifact(destination.absolutePath, result, cwd))
    return buildArtifactAliasRejection(result, destination, payload);
  try {
    const bytes = await writeOutputPayload(destination.absolutePath, payload);
    return buildSavedOutputResult(request, destination, payload, bytes);
  } catch (error) {
    return buildFailedOutputResult(
      request,
      destination,
      payload,
      error instanceof Error ? error : String(error),
    );
  }
}
