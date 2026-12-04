import { errorMessage } from "@choco-pi/shared/value-guards";
import { nonEmptyOr } from "./shared.ts";
import type { RuntimeValue } from "./runtime-values.ts";

import { num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { hostParams } from "./schema-bridge.ts";
import {
  projectReport,
  renderCompactProjectReport,
  type ProjectReport,
} from "../clients/lsp-engine.ts";
import { compactRenderResult } from "./render-compact.ts";
import { stringifySnakeCase } from "./output-keys.ts";

interface ProjectReportParams {
  limit?: number;
  focus?: string;
  view?: "default" | "compact";
}

const PROJECT_REPORT_PARAMETERS = hostParams(
  obj(
    {
      limit: opt(
        num({
          description: "Result cap per ranked section; defaults to 10.",
        }),
      ),
      focus: opt(
        str({
          description: "Task hint used only to rerank sections.",
        }),
      ),
      view: opt(
        oneOf(["default", "compact"], {
          description: "Output default JSON or compact line-oriented text.",
        }),
      ),
    },
    { open: true },
  ),
);

const renderProjectReportResult = compactRenderResult<{
  available?: boolean;
  hint?: string;
  hubs?: number;
  entryPoints?: number;
  view?: string;
}>(({ details, isError }) => {
  if (isError || details?.available === false) {
    return `project_report — unavailable${details?.hint ? `: ${details.hint}` : ""}`;
  }
  const parts = [`${details?.hubs ?? 0} hub(s)`, `${details?.entryPoints ?? 0} entry point(s)`];
  const view = details?.view && details.view !== "default" ? ` [${details.view}]` : "";
  return `project_report  ${parts.join(" · ")}${view}`;
});

function projectReportText(report: ProjectReport, view: ProjectReportParams["view"]): string {
  return view === "compact" ? renderCompactProjectReport(report) : stringifySnakeCase(report);
}

async function executeProjectReport(cwd: string, params: ProjectReportParams) {
  let report: ProjectReport;
  try {
    report = await projectReport(cwd, {
      limit: params.limit,
      focus: params.focus,
      view: params.view === "compact" ? "compact" : undefined,
    });
  } catch (err) {
    return {
      content: [
        {
          type: "text" as const,
          text: `Project report failed: ${errorMessage(err)}`,
        },
      ],
      isError: true,
      details: { available: false },
    };
  }
  if (!report.available) {
    return {
      content: [
        {
          type: "text" as const,
          text: report.hint ?? "No review graph cached for this workspace yet.",
        },
      ],
      isError: true,
      details: { available: false, hint: report.hint },
    };
  }
  return {
    content: [{ type: "text" as const, text: projectReportText(report, params.view) }],
    details: {
      available: true,
      hubs: report.hubs?.length ?? 0,
      entryPoints: report.entryPoints?.length ?? 0,
      view: report.view ?? "default",
    },
  };
}

export function createProjectReportTool(getProjectRoot: () => string) {
  return {
    name: "project_report" as const,
    label: "Project report",
    description: "Summarize project structure and risks from the review graph.",
    promptSnippet: "Orient within a project using its review graph.",
    renderResult: renderProjectReportResult,
    parameters: PROJECT_REPORT_PARAMETERS,
    execute(
      _toolCallId: string,
      params: ProjectReportParams,
      _signal: AbortSignal | undefined,
      _onUpdate: RuntimeValue,
      ctx: { cwd?: string },
    ) {
      const cwd = nonEmptyOr(getProjectRoot(), nonEmptyOr(ctx.cwd, "."));
      return executeProjectReport(cwd, params);
    },
  };
}
