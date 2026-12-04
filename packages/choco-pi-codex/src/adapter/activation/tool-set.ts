export const STATUS_KEY = "codex-adapter";
export const STATUS_TEXT = "Codex adapter";

interface StatusTheme {
  fg(role: string, text: string): string;
}

function formatStatusText(suffix: string, theme?: StatusTheme): string {
  if (!theme) return `${STATUS_TEXT}${suffix}`;
  return `${theme.fg("accent", STATUS_TEXT)}${suffix ? theme.fg("dim", suffix) : ""}`;
}

export function buildExtraToolsOnlyStatusText(tools: string[], theme?: StatusTheme): string {
  return formatStatusText(
    ` • extra tools${tools.length > 0 ? `: ${tools.join(", ")}` : ""}`,
    theme,
  );
}

type StatusMode = "normal" | "code" | "notebook";

function modeStatusLabel(mode: StatusMode | undefined): string | undefined {
  if (mode === "notebook") return "notebook mode";
  if (mode === "code") return "code mode";
  return undefined;
}

function abbreviateVerbosity(verbosity: string | undefined): string | undefined {
  if (verbosity === "medium") return "mid";
  if (verbosity === "high") return "hi";
  return verbosity;
}

export function buildStatusText(
  options: {
    mode?: StatusMode | undefined;
    verbosity?: string | undefined;
    webSearch?: boolean | undefined;
    fast: boolean;
    useOnAllModels: boolean;
    additionalProvider?: boolean | undefined;
    compaction?: boolean | undefined;
    weeklyUsageLeft?: number | undefined;
  },
  theme?: StatusTheme,
): string {
  const extras = [
    modeStatusLabel(options.mode),
    options.useOnAllModels ? "all models" : undefined,
    options.additionalProvider ? "additional provider" : undefined,
    options.webSearch ? "web search" : undefined,
    options.compaction ? "compact v2" : undefined,
    options.fast ? "fast" : undefined,
    options.weeklyUsageLeft === undefined
      ? undefined
      : `weekly: ${Math.round(options.weeklyUsageLeft)}% left`,
  ]
    .filter(Boolean)
    .join(" • ");
  const verbosity = abbreviateVerbosity(options.verbosity);
  return formatStatusText(
    `${verbosity ? ` V: ${verbosity}` : ""}${extras ? ` • ${extras}` : ""}`,
    theme,
  );
}

export const DEFAULT_TOOL_NAMES = ["read", "bash", "edit", "write"];

export const SHELL_ADAPTER_TOOL_NAMES = ["exec_command", "write_stdin"];
export const APPLY_PATCH_TOOL_NAME = "apply_patch";
export const CORE_ADAPTER_TOOL_NAMES = [...SHELL_ADAPTER_TOOL_NAMES, APPLY_PATCH_TOOL_NAME];
export const CODE_MODE_TOOL_NAMES = ["exec", "wait"];
export const NOTEBOOK_MODE_TOOL_NAMES = [...CODE_MODE_TOOL_NAMES, "notebook"];
export const VIEW_IMAGE_TOOL_NAME = "view_image";
export const WEB_SEARCH_TOOL_NAME = "web_run";
