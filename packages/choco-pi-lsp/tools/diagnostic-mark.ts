import type { ProtocolDictionary } from "./runtime-values.ts";
import type { RuntimeValue } from "./runtime-values.ts";
import { isRuntimeNumber, isRuntimeString } from "./runtime-values.ts";

import { promises as fs } from "node:fs";
import * as path from "node:path";
import { num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { hostParams } from "./schema-bridge.ts";
import {
  markDispositionAsync,
  normalizeMessage,
  type Disposition,
} from "../clients/diagnostic-dispositions.ts";
import { insertSuppressComment } from "../clients/dispatch/suppress-writer.ts";
import { getFileDiagnosticsAsync, type WidgetDiagnostic } from "../clients/widget-state.ts";

const DISPOSITIONS = ["false-positive", "suppress", "defer", "flagged"] as const;

const FUZZY_SEARCH_RADIUS = 5;

function isBlank(text: string | undefined): boolean {
  return text === undefined || text.trim().length === 0;
}

async function widgetCrossCheck(
  absPath: string,
  tool: string | undefined,
  rule: string | undefined,
  message: string,
  callerLine: number,
): Promise<{ line: number; ambiguous: boolean } | undefined> {
  let diagnostics: WidgetDiagnostic[] | undefined;
  try {
    diagnostics = await getFileDiagnosticsAsync(absPath);
  } catch {
    return undefined;
  }
  if (!diagnostics || diagnostics.length === 0) return undefined;
  const normalized = normalizeMessage(message);
  const matches = diagnostics.filter(
    (d): d is WidgetDiagnostic & { line: number } =>
      d.line !== undefined &&
      normalizeMessage(d.message) === normalized &&
      (rule === undefined || d.rule === rule) &&
      (tool === undefined || d.tool === tool),
  );
  if (matches.length === 0) return undefined;
  if (matches.length === 1) return { line: matches[0].line, ambiguous: false };
  const closest = matches.reduce(
    (best, d) => (Math.abs(d.line - callerLine) < Math.abs(best.line - callerLine) ? d : best),
    matches[0],
  );
  return { line: closest.line, ambiguous: true };
}

function fuzzyReanchor(
  lines: string[],
  callerLine: number,
): { line: number; reanchored: boolean } | undefined {
  if (callerLine >= 1 && callerLine <= lines.length && !isBlank(lines[callerLine - 1])) {
    return { line: callerLine, reanchored: false };
  }
  for (let offset = 1; offset <= FUZZY_SEARCH_RADIUS; offset++) {
    for (const candidate of [callerLine - offset, callerLine + offset]) {
      if (candidate < 1 || candidate > lines.length) continue;
      if (!isBlank(lines[candidate - 1])) {
        return { line: candidate, reanchored: true };
      }
    }
  }
  return undefined;
}

type LineVerification = { line: number; reanchored: boolean; note?: string } | { error: string };

async function verifyLine(
  content: string,
  absPath: string,
  tool: string | undefined,
  rule: string | undefined,
  message: string,
  callerLine: number,
): Promise<LineVerification> {
  const lines = content.split(/\r?\n/);

  let widgetResult: { line: number; ambiguous: boolean } | undefined;
  try {
    widgetResult = await widgetCrossCheck(absPath, tool, rule, message, callerLine);
  } catch {
    widgetResult = undefined;
  }
  if (widgetResult !== undefined) {
    const reanchored = widgetResult.line !== callerLine;
    return {
      line: widgetResult.line,
      reanchored,
      note: reanchored
        ? `reanchored from line ${callerLine} to ${widgetResult.line}` +
          (widgetResult.ambiguous ? " (multiple live matches, chose nearest)" : "") +
          " against current diagnostics"
        : undefined,
    };
  }

  try {
    const fuzzy = fuzzyReanchor(lines, callerLine);
    if (!fuzzy) {
      return {
        error:
          `line ${callerLine} looks stale (out of range or blank, and no diagnostic ` +
          "match was found nearby) — re-run diagnostics_report and retry with the current line.",
      };
    }
    return {
      line: fuzzy.line,
      reanchored: fuzzy.reanchored,
      note: fuzzy.reanchored
        ? `reanchored from line ${callerLine} to ${fuzzy.line} (nearest non-blank line)`
        : undefined,
    };
  } catch {
    return {
      error: `could not verify line ${callerLine} — re-run diagnostics_report and retry.`,
    };
  }
}

interface DiagnosticMarkRequest {
  filePath: string;
  line: number;
  message: string;
  disposition: Disposition;
  rule: string | undefined;
  tool: string | undefined;
  reason: string | undefined;
}

type MarkIdentity = { model?: string; provider?: string };

const DISPOSITION_VERBS = {
  suppress: (line: number) =>
    `suppressed (inline choco-pi-lsp-ignore comment written above line ${line})`,
  defer: () => "deferred for this session",
  flagged: () => "flagged to fix",
  "false-positive": () => "marked false-positive",
} satisfies Record<Disposition, (line: number) => string>;

function isDisposition(value: ProtocolDictionary[string]): value is Disposition {
  return DISPOSITIONS.some((disposition) => disposition === value);
}

function optionalString(value: ProtocolDictionary[string]): string | undefined {
  return isRuntimeString(value) ? value : undefined;
}

function toolError(text: string) {
  return { content: [{ type: "text" as const, text }], isError: true, details: {} };
}

function parseMarkRequest(
  params: ProtocolDictionary,
): { request: DiagnosticMarkRequest } | { error: string } {
  const { file_path: filePath, line, message, disposition } = params;
  if (
    !isRuntimeString(filePath) ||
    !isRuntimeNumber(line) ||
    !isRuntimeString(message) ||
    !isDisposition(disposition)
  ) {
    return { error: "file_path, line, message, and a valid disposition are required." };
  }
  const rule = optionalString(params.rule);
  if (disposition === "suppress" && !rule) {
    return {
      error:
        "disposition=suppress requires `rule` — the inline choco-pi-lsp-ignore comment names a rule id.",
    };
  }
  return {
    request: {
      filePath,
      line,
      message,
      disposition,
      rule,
      tool: optionalString(params.tool),
      reason: optionalString(params.reason),
    },
  };
}

async function resolveMarkLine(
  content: string,
  absPath: string,
  request: DiagnosticMarkRequest,
  cwd: string,
): Promise<{ line: number; note?: string } | { error: string }> {
  const refusal = (detail: string) =>
    `Refusing to suppress at ${path.relative(cwd, absPath)}:${request.line} — ${detail}`;
  const suppressing = request.disposition === "suppress";
  let verification: LineVerification;
  try {
    verification = await verifyLine(
      content,
      absPath,
      request.tool,
      request.rule,
      request.message,
      request.line,
    );
  } catch {
    if (!suppressing) return { line: request.line };
    return {
      error: refusal("could not verify the line; re-run diagnostics_report and retry."),
    };
  }
  if (!("error" in verification)) return { line: verification.line, note: verification.note };
  if (suppressing) return { error: refusal(verification.error) };
  return { line: request.line };
}

async function readMarkTarget(absPath: string): Promise<{ content: string } | { error: string }> {
  try {
    return { content: await fs.readFile(absPath, "utf-8") };
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    return { error: `Could not read ${absPath}: ${detail}` };
  }
}

async function writeSuppressComment(
  content: string,
  absPath: string,
  line: number,
  rule: string,
): Promise<string | undefined> {
  let updated: string;
  try {
    updated = insertSuppressComment(content, absPath, line, rule);
  } catch (cause) {
    return cause instanceof Error ? cause.message : String(cause);
  }
  await fs.writeFile(absPath, updated, "utf-8");
  return undefined;
}

async function markDiagnostic(
  cwd: string,
  request: DiagnosticMarkRequest,
  getIdentity: (() => MarkIdentity) | undefined,
) {
  const absPath = path.isAbsolute(request.filePath)
    ? request.filePath
    : path.resolve(cwd, request.filePath);
  const target = await readMarkTarget(absPath);
  if ("error" in target) return toolError(target.error);
  const { content } = target;

  const resolved = await resolveMarkLine(content, absPath, request, cwd);
  if ("error" in resolved) return toolError(resolved.error);
  const verifiedLine = resolved.line;

  const suppressRule = request.disposition === "suppress" ? request.rule : undefined;
  if (suppressRule) {
    const writeError = await writeSuppressComment(content, absPath, verifiedLine, suppressRule);
    if (writeError !== undefined) return toolError(writeError);
  }

  const anchor = await markDispositionAsync(
    cwd,
    {
      cwd,
      filePath: absPath,
      tool: request.tool,
      rule: request.rule,
      message: request.message,
      line: verifiedLine,
      content,
    },
    request.disposition,
    request.reason,
    getIdentity?.(),
  );

  const verb = DISPOSITION_VERBS[request.disposition](verifiedLine);
  const reanchorSuffix = resolved.note ? ` (${resolved.note})` : "";
  return {
    content: [
      {
        type: "text" as const,
        text: `${path.relative(cwd, absPath)}:${verifiedLine} ${verb}.${reanchorSuffix}`,
      },
    ],
    details: { anchor, disposition: request.disposition, line: verifiedLine },
  };
}

export function createLensDiagnosticMarkTool(
  getCwd: () => string,
  getIdentity?: () => { model?: string; provider?: string },
) {
  return {
    name: "diagnostic_mark" as const,
    label: "Mark diagnostic",
    description:
      "Record a disposition for a diagnostics_report finding, using the exact file_path/rule/message/line " +
      "it was reported with. false-positive/suppress persist across sessions; defer lasts only for the " +
      "current session (resurfaces next time); flagged marks it for you to come back and fix, and shows " +
      "up tagged in a later diagnostics_report mode=full. suppress additionally writes a `choco-pi-lsp-ignore: " +
      "<rule>` comment into the source above the flagged line — rule is required for suppress. " +
      "The line is verified/reanchored against current diagnostics before writing (#802): if a live " +
      "diagnostic for this tool/rule/message is now at a different line, that line is used instead of " +
      "the one you passed. When suppressing several findings in the SAME file in one turn, work " +
      "bottom-up (highest line number first) — each inserted comment shifts later lines down by one, " +
      "and reanchoring can't always disambiguate two nearby findings.",
    promptSnippet: "Record a diagnostic disposition or deferred fix.",
    parameters: hostParams(
      obj({
        file_path: str({
          description: "The file the diagnostic was reported on (relative or absolute).",
        }),
        line: num({
          description: "The 1-based line the diagnostic was reported at.",
        }),
        message: str({
          description: "The diagnostic's message, exactly as diagnostics_report reported it.",
        }),
        rule: opt(
          str({
            description:
              "The diagnostic's rule id, if it has one (shown in diagnostics_report as [rule]). Required for disposition=suppress.",
          }),
        ),
        tool: opt(str({ description: "The tool that produced the diagnostic, if known." })),
        disposition: oneOf(DISPOSITIONS, {
          description:
            "false-positive = the rule misfired. suppress = real finding, won't fix (writes an inline ignore comment). defer = fix later, this session only. flagged = mark for you to fix.",
        }),
        reason: opt(str({ description: "Optional short reason, kept alongside the disposition." })),
      }),
    ),
    async execute(
      _toolCallId: string,
      params: ProtocolDictionary,
      _signal: AbortSignal | undefined,
      _onUpdate: RuntimeValue,
      ctx: { cwd?: string },
    ) {
      const parsed = parseMarkRequest(params);
      if ("error" in parsed) return toolError(parsed.error);
      return markDiagnostic(ctx.cwd ?? getCwd(), parsed.request, getIdentity);
    },
  };
}
