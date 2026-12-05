import { isObjectRecord, type LspBoundaryValue } from "./runtime-guards.ts";
import * as fs from "node:fs";
import { readFile, stat } from "node:fs/promises";
import * as path from "node:path";
import { FS_FAN_OUT_LIMIT, mapBounded } from "./bounded-map.ts";
import { TERRAGRUNT_FILENAMES } from "./file-kinds.ts";
import { logLatency } from "./latency-logger.ts";
import { resolvePackagePath } from "./package-root.ts";
import { pathExists } from "./path-exists.ts";
import { findNearestContaining, findNearestContainingAsync, walkUpDirs } from "./path-utils.ts";
import {
  manifestDependencyValue,
  parsePackageManifest,
  type PackageManifest,
} from "./package-manifest.ts";
import type { ProjectConventions } from "./project-conventions.ts";
import { loadProjectSnapshotWithoutWordIndex } from "./project-snapshot.ts";

type GetRubocopCommandResultContract = {
  cmd: string;
  args: string[];
};

export type ToolGate = "config-first" | "smart-default" | "mixed";

export interface FormatterPolicy {
  formatterNames: string[];
  defaultFormatter?: string;
  defaultWhenUnconfigured: boolean;
  gate: ToolGate;
}

const FORMATTER_POLICY_BY_EXTENSION = new Map<string, FormatterPolicy>([
  [
    ".js",
    {
      formatterNames: ["biome", "prettier", "oxfmt"],
      defaultFormatter: "biome",
      defaultWhenUnconfigured: true,
      gate: "smart-default",
    },
  ],
  [
    ".jsx",
    {
      formatterNames: ["biome", "prettier", "oxfmt"],
      defaultFormatter: "biome",
      defaultWhenUnconfigured: true,
      gate: "smart-default",
    },
  ],
  [
    ".mjs",
    {
      formatterNames: ["biome", "prettier", "oxfmt"],
      defaultFormatter: "biome",
      defaultWhenUnconfigured: true,
      gate: "smart-default",
    },
  ],
  [
    ".cjs",
    {
      formatterNames: ["biome", "prettier", "oxfmt"],
      defaultFormatter: "biome",
      defaultWhenUnconfigured: true,
      gate: "smart-default",
    },
  ],
  [
    ".ts",
    {
      formatterNames: ["biome", "prettier", "oxfmt"],
      defaultFormatter: "biome",
      defaultWhenUnconfigured: true,
      gate: "smart-default",
    },
  ],
  [
    ".tsx",
    {
      formatterNames: ["biome", "prettier", "oxfmt"],
      defaultFormatter: "biome",
      defaultWhenUnconfigured: true,
      gate: "smart-default",
    },
  ],
  [
    ".mts",
    {
      formatterNames: ["biome", "prettier", "oxfmt"],
      defaultFormatter: "biome",
      defaultWhenUnconfigured: true,
      gate: "smart-default",
    },
  ],
  [
    ".cts",
    {
      formatterNames: ["biome", "prettier", "oxfmt"],
      defaultFormatter: "biome",
      defaultWhenUnconfigured: true,
      gate: "smart-default",
    },
  ],
  [
    ".py",
    {
      formatterNames: ["black", "ruff"],
      defaultFormatter: "ruff",
      defaultWhenUnconfigured: true,
      gate: "smart-default",
    },
  ],
  [
    ".pyi",
    {
      formatterNames: ["black", "ruff"],
      defaultFormatter: "ruff",
      defaultWhenUnconfigured: true,
      gate: "smart-default",
    },
  ],
  [
    ".json",
    {
      formatterNames: ["biome", "prettier"],
      defaultFormatter: "biome",
      defaultWhenUnconfigured: false,
      gate: "mixed",
    },
  ],
  [
    ".jsonc",
    {
      formatterNames: ["biome", "prettier"],
      defaultFormatter: "biome",
      defaultWhenUnconfigured: false,
      gate: "mixed",
    },
  ],
  [
    ".css",
    {
      formatterNames: ["biome", "prettier", "oxfmt"],
      defaultFormatter: "biome",
      defaultWhenUnconfigured: true,
      gate: "smart-default",
    },
  ],
  [
    ".scss",
    {
      formatterNames: ["biome", "prettier", "oxfmt"],
      defaultFormatter: "biome",
      defaultWhenUnconfigured: true,
      gate: "smart-default",
    },
  ],
  [
    ".sass",
    {
      formatterNames: ["biome", "prettier"],
      defaultFormatter: "biome",
      defaultWhenUnconfigured: true,
      gate: "smart-default",
    },
  ],
  [
    ".less",
    {
      formatterNames: ["prettier"],
      defaultFormatter: "prettier",
      defaultWhenUnconfigured: true,
      gate: "smart-default",
    },
  ],
  [
    ".html",
    {
      formatterNames: ["prettier"],
      defaultFormatter: "prettier",
      defaultWhenUnconfigured: true,
      gate: "smart-default",
    },
  ],
  [
    ".htm",
    {
      formatterNames: ["prettier"],
      defaultFormatter: "prettier",
      defaultWhenUnconfigured: true,
      gate: "smart-default",
    },
  ],
  [
    ".yaml",
    {
      formatterNames: ["prettier"],
      defaultFormatter: "prettier",
      defaultWhenUnconfigured: true,
      gate: "smart-default",
    },
  ],
  [
    ".yml",
    {
      formatterNames: ["prettier"],
      defaultFormatter: "prettier",
      defaultWhenUnconfigured: true,
      gate: "smart-default",
    },
  ],
  [
    ".md",
    {
      formatterNames: ["prettier"],
      defaultFormatter: "prettier",
      defaultWhenUnconfigured: false,
      gate: "smart-default",
    },
  ],
  [
    ".mdx",
    {
      formatterNames: ["prettier"],
      defaultFormatter: "prettier",
      defaultWhenUnconfigured: false,
      gate: "smart-default",
    },
  ],
  [
    ".graphql",
    {
      formatterNames: ["prettier"],
      defaultFormatter: "prettier",
      defaultWhenUnconfigured: true,
      gate: "smart-default",
    },
  ],
  [
    ".gql",
    {
      formatterNames: ["prettier"],
      defaultFormatter: "prettier",
      defaultWhenUnconfigured: true,
      gate: "smart-default",
    },
  ],
  [
    ".kt",
    {
      formatterNames: ["ktfmt", "ktlint"],
      defaultFormatter: "ktlint",
      defaultWhenUnconfigured: false,
      gate: "smart-default",
    },
  ],
  [
    ".kts",
    {
      formatterNames: ["ktfmt", "ktlint"],
      defaultFormatter: "ktlint",
      defaultWhenUnconfigured: false,
      gate: "smart-default",
    },
  ],
  [
    ".swift",
    {
      formatterNames: ["swiftformat"],
      defaultFormatter: "swiftformat",
      defaultWhenUnconfigured: false,
      gate: "config-first",
    },
  ],
  [
    ".fs",
    {
      formatterNames: ["fantomas"],
      defaultFormatter: "fantomas",
      defaultWhenUnconfigured: false,
      gate: "config-first",
    },
  ],
  [
    ".fsi",
    {
      formatterNames: ["fantomas"],
      defaultFormatter: "fantomas",
      defaultWhenUnconfigured: false,
      gate: "config-first",
    },
  ],
  [
    ".fsx",
    {
      formatterNames: ["fantomas"],
      defaultFormatter: "fantomas",
      defaultWhenUnconfigured: false,
      gate: "config-first",
    },
  ],
  [
    ".nix",
    {
      formatterNames: ["nixfmt"],
      defaultFormatter: "nixfmt",
      defaultWhenUnconfigured: false,
      gate: "smart-default",
    },
  ],
  [
    ".ex",
    {
      formatterNames: ["mix"],
      defaultFormatter: "mix",
      defaultWhenUnconfigured: false,
      gate: "config-first",
    },
  ],
  [
    ".exs",
    {
      formatterNames: ["mix"],
      defaultFormatter: "mix",
      defaultWhenUnconfigured: false,
      gate: "config-first",
    },
  ],
  [
    ".eex",
    {
      formatterNames: ["mix"],
      defaultFormatter: "mix",
      defaultWhenUnconfigured: false,
      gate: "config-first",
    },
  ],
  [
    ".heex",
    {
      formatterNames: ["mix"],
      defaultFormatter: "mix",
      defaultWhenUnconfigured: false,
      gate: "config-first",
    },
  ],
  [
    ".leex",
    {
      formatterNames: ["mix"],
      defaultFormatter: "mix",
      defaultWhenUnconfigured: false,
      gate: "config-first",
    },
  ],
  [
    ".gleam",
    {
      formatterNames: ["gleam"],
      defaultFormatter: "gleam",
      defaultWhenUnconfigured: true,
      gate: "smart-default",
    },
  ],
  [
    ".c",
    {
      formatterNames: ["clang-format"],
      defaultFormatter: "clang-format",
      defaultWhenUnconfigured: false,
      gate: "config-first",
    },
  ],
  [
    ".cc",
    {
      formatterNames: ["clang-format"],
      defaultFormatter: "clang-format",
      defaultWhenUnconfigured: false,
      gate: "config-first",
    },
  ],
  [
    ".cpp",
    {
      formatterNames: ["clang-format"],
      defaultFormatter: "clang-format",
      defaultWhenUnconfigured: false,
      gate: "config-first",
    },
  ],
  [
    ".cxx",
    {
      formatterNames: ["clang-format"],
      defaultFormatter: "clang-format",
      defaultWhenUnconfigured: false,
      gate: "config-first",
    },
  ],
  [
    ".h",
    {
      formatterNames: ["clang-format"],
      defaultFormatter: "clang-format",
      defaultWhenUnconfigured: false,
      gate: "config-first",
    },
  ],
  [
    ".hpp",
    {
      formatterNames: ["clang-format"],
      defaultFormatter: "clang-format",
      defaultWhenUnconfigured: false,
      gate: "config-first",
    },
  ],
  [
    ".ino",
    {
      formatterNames: ["clang-format"],
      defaultFormatter: "clang-format",
      defaultWhenUnconfigured: false,
      gate: "config-first",
    },
  ],
  [
    ".php",
    {
      formatterNames: ["php-cs-fixer"],
      defaultFormatter: "php-cs-fixer",
      defaultWhenUnconfigured: false,
      gate: "config-first",
    },
  ],
  [
    ".cs",
    {
      formatterNames: ["csharpier"],
      defaultFormatter: "csharpier",
      defaultWhenUnconfigured: false,
      gate: "config-first",
    },
  ],
  [
    ".lua",
    {
      formatterNames: ["stylua"],
      defaultFormatter: "stylua",
      defaultWhenUnconfigured: false,
      gate: "config-first",
    },
  ],
  [
    ".hs",
    {
      formatterNames: ["ormolu"],
      defaultFormatter: "ormolu",
      defaultWhenUnconfigured: false,
      gate: "config-first",
    },
  ],
  [
    ".lhs",
    {
      formatterNames: ["ormolu"],
      defaultFormatter: "ormolu",
      defaultWhenUnconfigured: false,
      gate: "config-first",
    },
  ],
  [
    ".ml",
    {
      formatterNames: ["ocamlformat"],
      defaultFormatter: "ocamlformat",
      defaultWhenUnconfigured: false,
      gate: "config-first",
    },
  ],
  [
    ".mli",
    {
      formatterNames: ["ocamlformat"],
      defaultFormatter: "ocamlformat",
      defaultWhenUnconfigured: false,
      gate: "config-first",
    },
  ],
  [
    ".go",
    {
      formatterNames: ["gofmt"],
      defaultFormatter: "gofmt",
      defaultWhenUnconfigured: true,
      gate: "smart-default",
    },
  ],
  [
    ".rs",
    {
      formatterNames: ["rustfmt"],
      defaultFormatter: "rustfmt",
      defaultWhenUnconfigured: true,
      gate: "smart-default",
    },
  ],
  [
    ".sh",
    {
      formatterNames: ["shfmt"],
      defaultFormatter: "shfmt",
      defaultWhenUnconfigured: true,
      gate: "smart-default",
    },
  ],
  [
    ".bash",
    {
      formatterNames: ["shfmt"],
      defaultFormatter: "shfmt",
      defaultWhenUnconfigured: true,
      gate: "smart-default",
    },
  ],
  [
    ".toml",
    {
      formatterNames: ["taplo"],
      defaultFormatter: "taplo",
      defaultWhenUnconfigured: false,
      gate: "config-first",
    },
  ],
  [
    ".tf",
    {
      formatterNames: ["terraform"],
      defaultFormatter: "terraform",
      defaultWhenUnconfigured: false,
      gate: "config-first",
    },
  ],
  [
    ".tfvars",
    {
      formatterNames: ["terraform"],
      defaultFormatter: "terraform",
      defaultWhenUnconfigured: false,
      gate: "config-first",
    },
  ],
  [
    ".dart",
    {
      formatterNames: ["dart"],
      defaultFormatter: "dart",
      defaultWhenUnconfigured: true,
      gate: "smart-default",
    },
  ],
  [
    ".zig",
    {
      formatterNames: ["zig"],
      defaultFormatter: "zig",
      defaultWhenUnconfigured: true,
      gate: "smart-default",
    },
  ],
  [
    ".zon",
    {
      formatterNames: ["zig"],
      defaultFormatter: "zig",
      defaultWhenUnconfigured: true,
      gate: "smart-default",
    },
  ],
  [
    ".java",
    {
      formatterNames: ["google-java-format"],
      defaultFormatter: "google-java-format",
      defaultWhenUnconfigured: false,
      gate: "config-first",
    },
  ],
  [
    ".clj",
    {
      formatterNames: ["cljfmt"],
      defaultFormatter: "cljfmt",
      defaultWhenUnconfigured: false,
      gate: "config-first",
    },
  ],
  [
    ".cljc",
    {
      formatterNames: ["cljfmt"],
      defaultFormatter: "cljfmt",
      defaultWhenUnconfigured: false,
      gate: "config-first",
    },
  ],
  [
    ".cljs",
    {
      formatterNames: ["cljfmt"],
      defaultFormatter: "cljfmt",
      defaultWhenUnconfigured: false,
      gate: "config-first",
    },
  ],
  [
    ".cmake",
    {
      formatterNames: ["cmake-format"],
      defaultFormatter: "cmake-format",
      defaultWhenUnconfigured: false,
      gate: "config-first",
    },
  ],
  [
    ".ps1",
    {
      formatterNames: ["psscriptanalyzer-format"],
      defaultFormatter: "psscriptanalyzer-format",
      defaultWhenUnconfigured: false,
      gate: "smart-default",
    },
  ],
  [
    ".psm1",
    {
      formatterNames: ["psscriptanalyzer-format"],
      defaultFormatter: "psscriptanalyzer-format",
      defaultWhenUnconfigured: false,
      gate: "smart-default",
    },
  ],
  [
    ".psd1",
    {
      formatterNames: ["psscriptanalyzer-format"],
      defaultFormatter: "psscriptanalyzer-format",
      defaultWhenUnconfigured: false,
      gate: "smart-default",
    },
  ],
  [
    ".cue",
    {
      formatterNames: ["cue"],
      defaultFormatter: "cue",
      defaultWhenUnconfigured: true,
      gate: "smart-default",
    },
  ],
]);

export const OXFMT_SUPPORTED_EXTENSIONS = new Set([
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".vue",
  ".svelte",
  ".css",
  ".scss",
  ".less",
  ".html",
  ".htm",
  ".json",
  ".jsonc",
  ".yaml",
  ".yml",
  ".md",
  ".mdx",
  ".graphql",
  ".gql",
  ".toml",
]);

FORMATTER_POLICY_BY_EXTENSION.set(".vue", {
  formatterNames: ["prettier"],
  defaultFormatter: "prettier",
  defaultWhenUnconfigured: false,
  gate: "config-first",
});

FORMATTER_POLICY_BY_EXTENSION.set(".svelte", {
  formatterNames: [],
  defaultFormatter: "oxfmt",
  defaultWhenUnconfigured: false,
  gate: "config-first",
});

for (const [ext, policy] of FORMATTER_POLICY_BY_EXTENSION) {
  if (OXFMT_SUPPORTED_EXTENSIONS.has(ext) && !policy.formatterNames.includes("oxfmt")) {
    policy.formatterNames.push("oxfmt");
  }
}

const AUTO_INSTALLABLE_DEFAULT_FORMATTERS = new Map<string, string>([
  ["biome", "biome"],
  ["ruff", "ruff"],
  ["prettier", "prettier"],
  ["shfmt", "shfmt"],
  ["taplo", "taplo"],
  ["ktlint", "ktlint"],
]);

const TERRAGRUNT_FORMATTER_POLICY: FormatterPolicy = {
  formatterNames: ["terragrunt-hcl"],
  defaultFormatter: "terragrunt-hcl",
  defaultWhenUnconfigured: true,
  gate: "smart-default",
};

const FORMATTER_POLICY_BY_FILENAME = new Map<string, FormatterPolicy>(
  TERRAGRUNT_FILENAMES.map((name) => [name, TERRAGRUNT_FORMATTER_POLICY]),
);

export {
  AUTO_INSTALLABLE_DEFAULT_FORMATTERS,
  FORMATTER_POLICY_BY_EXTENSION,
  FORMATTER_POLICY_BY_FILENAME,
};

export function getFormatterPolicyForExtension(ext: string): FormatterPolicy | undefined {
  return FORMATTER_POLICY_BY_EXTENSION.get(ext.toLowerCase());
}

export function getFormatterPolicyForFile(filePath: string): FormatterPolicy | undefined {
  const byFilename = FORMATTER_POLICY_BY_FILENAME.get(path.basename(filePath).toLowerCase());
  if (byFilename) return byFilename;
  return getFormatterPolicyForExtension(path.extname(filePath));
}

export function getSmartDefaultFormatterName(filePath: string): string | undefined {
  const policy = getFormatterPolicyForFile(filePath);
  if (!policy?.defaultWhenUnconfigured) return undefined;
  return policy.defaultFormatter;
}

export function getAutoInstallToolIdForFormatter(formatterName: string): string | undefined {
  return AUTO_INSTALLABLE_DEFAULT_FORMATTERS.get(formatterName);
}

export function getToolExecutionPolicy(toolId: string): ToolExecutionPolicy | undefined {
  return TOOL_EXECUTION_POLICY.get(toolId);
}

export function shouldAutoInstallTool(toolId: string): boolean {
  return getToolExecutionPolicy(toolId)?.autoInstall ?? false;
}

export function getAutofixCapability(toolId: string): AutofixCapability | undefined {
  return AUTOFIX_CAPABILITIES.get(toolId);
}

export function listSafePipelineAutofixTools(): string[] {
  return [...AUTOFIX_CAPABILITIES.entries()]
    .filter(([, cap]) => cap.safePipelineAutofix)
    .map(([id]) => id);
}

export function canToolAutoFix(toolId: string): boolean {
  return getAutofixCapability(toolId)?.toolSupportsFix ?? false;
}

export function isSafePipelineAutofixTool(toolId: string): boolean {
  return getAutofixCapability(toolId)?.safePipelineAutofix ?? false;
}

export function getToolCommandSpec(toolId: string): ToolCommandSpec | undefined {
  return TOOL_COMMAND_SPECS.get(toolId);
}

export type AutofixToolName =
  | "biome"
  | "eslint"
  | "ruff"
  | "stylelint"
  | "sqlfluff"
  | "rubocop"
  | "ktlint"
  | "ktfmt"
  | "rust-clippy"
  | "dart-analyze"
  | "golangci-lint"
  | "detekt"
  | "markdownlint"
  | "oxlint";

export type LintRunnerName =
  | JstsLintRunnerName
  | "ruff-lint"
  | "stylelint"
  | "sqlfluff"
  | "rubocop"
  | "yamllint"
  | "actionlint"
  | "markdownlint"
  | "htmlhint"
  | "hadolint"
  | "helm-lint"
  | "golangci-lint"
  | "phpstan"
  | "ktlint"
  | "taplo"
  | "rust-clippy"
  | "shellcheck"
  | "fish-indent"
  | "tflint"
  | "terragrunt"
  | "credo"
  | "cpp-check"
  | "dart-analyze"
  | "gleam-check"
  | "psscriptanalyzer"
  | "prisma-validate"
  | "mypy"
  | "detekt"
  | "swiftlint"
  | "vale";

export interface LinterPolicy {
  runnerNames: LintRunnerName[];
  preferredRunners: LintRunnerName[];
  defaultRunner?: LintRunnerName;
  defaultWhenUnconfigured: boolean;
  gate: ToolGate;
  frameworkHints?: string[];
}

export interface AutofixPolicy {
  toolNames: AutofixToolName[];
  preferredTools: AutofixToolName[];
  defaultTool?: AutofixToolName;
  defaultWhenUnconfigured: boolean;
  gate: ToolGate;
  safe: boolean;
  scope?: "file" | "cargo-project" | "dart-project";
}

export interface AutofixCapability {
  toolSupportsFix: boolean;
  safePipelineAutofix: boolean;
  fixKind: "pipeline" | "manual" | "suggestion" | "none";
}

export interface ToolExecutionPolicy {
  gate: ToolGate;
  autoInstall: boolean;
}

export interface ToolCommandSpec {
  command: string;
  windowsExt?: string;
  versionArgs?: string[];
  managedToolId?: string;
}

const AUTOFIX_CAPABILITIES = new Map<string, AutofixCapability>([
  ["biome", { toolSupportsFix: true, safePipelineAutofix: true, fixKind: "pipeline" }],
  ["eslint", { toolSupportsFix: true, safePipelineAutofix: true, fixKind: "pipeline" }],
  ["ruff", { toolSupportsFix: true, safePipelineAutofix: true, fixKind: "pipeline" }],
  ["stylelint", { toolSupportsFix: true, safePipelineAutofix: true, fixKind: "pipeline" }],
  ["sqlfluff", { toolSupportsFix: true, safePipelineAutofix: true, fixKind: "pipeline" }],
  ["rubocop", { toolSupportsFix: true, safePipelineAutofix: true, fixKind: "pipeline" }],
  ["ktlint", { toolSupportsFix: true, safePipelineAutofix: true, fixKind: "pipeline" }],
  ["ktfmt", { toolSupportsFix: true, safePipelineAutofix: true, fixKind: "pipeline" }],
  ["rust-clippy", { toolSupportsFix: true, safePipelineAutofix: true, fixKind: "pipeline" }],
  ["dart-analyze", { toolSupportsFix: true, safePipelineAutofix: true, fixKind: "pipeline" }],
  ["golangci-lint", { toolSupportsFix: true, safePipelineAutofix: true, fixKind: "pipeline" }],
  ["detekt", { toolSupportsFix: true, safePipelineAutofix: true, fixKind: "pipeline" }],
  ["markdownlint", { toolSupportsFix: true, safePipelineAutofix: true, fixKind: "pipeline" }],
  ["oxlint", { toolSupportsFix: true, safePipelineAutofix: true, fixKind: "pipeline" }],
]);

const TOOL_EXECUTION_POLICY = new Map<string, ToolExecutionPolicy>([
  ["pyright", { gate: "smart-default", autoInstall: true }],
  ["shellcheck", { gate: "smart-default", autoInstall: true }],
  ["shfmt", { gate: "smart-default", autoInstall: true }],
  ["tflint", { gate: "smart-default", autoInstall: true }],
  ["terragrunt", { gate: "smart-default", autoInstall: true }],
  ["biome", { gate: "smart-default", autoInstall: true }],
  ["ruff", { gate: "smart-default", autoInstall: true }],
  ["ast-grep", { gate: "smart-default", autoInstall: true }],
  ["oxlint", { gate: "smart-default", autoInstall: true }],
  ["stylelint", { gate: "smart-default", autoInstall: true }],
  ["sqlfluff", { gate: "smart-default", autoInstall: true }],
  ["rubocop", { gate: "smart-default", autoInstall: true }],
  ["yamllint", { gate: "smart-default", autoInstall: true }],
  ["actionlint", { gate: "smart-default", autoInstall: true }],
  ["markdownlint", { gate: "smart-default", autoInstall: true }],
  ["mypy", { gate: "config-first", autoInstall: true }],
  ["taplo", { gate: "smart-default", autoInstall: true }],
  ["hadolint", { gate: "smart-default", autoInstall: true }],
  ["helm", { gate: "smart-default", autoInstall: true }],
  ["htmlhint", { gate: "smart-default", autoInstall: true }],
  ["ktlint", { gate: "smart-default", autoInstall: true }],
  ["ktfmt", { gate: "config-first", autoInstall: true }],
  ["golangci-lint", { gate: "config-first", autoInstall: true }],
  ["spotbugs", { gate: "config-first", autoInstall: true }],
  ["opengrep", { gate: "config-first", autoInstall: true }],
  ["phpstan", { gate: "config-first", autoInstall: false }],
  ["eslint", { gate: "config-first", autoInstall: false }],
  ["prettier", { gate: "smart-default", autoInstall: true }],
  ["vale", { gate: "config-first", autoInstall: false }],
  ["swiftlint", { gate: "smart-default", autoInstall: true }],
]);

const TOOL_COMMAND_SPECS = new Map<string, ToolCommandSpec>([
  [
    "eslint",
    {
      command: "eslint",
      windowsExt: ".cmd",
      versionArgs: ["--version"],
      managedToolId: "eslint",
    },
  ],
  [
    "stylelint",
    {
      command: "stylelint",
      windowsExt: ".cmd",
      versionArgs: ["--version"],
      managedToolId: "stylelint",
    },
  ],
  [
    "sqlfluff",
    {
      command: "sqlfluff",
      windowsExt: ".exe",
      versionArgs: ["--version"],
      managedToolId: "sqlfluff",
    },
  ],
  [
    "oxlint",
    {
      command: "oxlint",
      windowsExt: ".exe",
      versionArgs: ["--version"],
      managedToolId: "oxlint",
    },
  ],
  [
    "ruff",
    {
      command: "ruff",
      windowsExt: ".exe",
      versionArgs: ["--version"],
      managedToolId: "ruff",
    },
  ],
  [
    "biome",
    {
      command: "biome",
      windowsExt: ".cmd",
      versionArgs: ["--version"],
      managedToolId: "biome",
    },
  ],
  [
    "rubocop",
    {
      command: "rubocop",
      versionArgs: ["--version"],
      managedToolId: "rubocop",
    },
  ],
  [
    "yamllint",
    {
      command: "yamllint",
      windowsExt: ".exe",
      versionArgs: ["--version"],
      managedToolId: "yamllint",
    },
  ],
  [
    "actionlint",
    {
      command: "actionlint",
      windowsExt: ".exe",
      versionArgs: ["--version"],
      managedToolId: "actionlint",
    },
  ],
  [
    "markdownlint",
    {
      command: "markdownlint-cli2",
      windowsExt: ".cmd",
      versionArgs: ["--version"],
      managedToolId: "markdownlint",
    },
  ],
  [
    "vale",
    {
      command: "vale",
      windowsExt: ".exe",
      versionArgs: ["--version"],
      managedToolId: "vale",
    },
  ],
  [
    "swiftlint",
    {
      command: "swiftlint",
      versionArgs: ["--version"],
      managedToolId: "swiftlint",
    },
  ],
  [
    "mypy",
    {
      command: "mypy",
      versionArgs: ["--version"],
      managedToolId: "mypy",
    },
  ],
  [
    "phpstan",
    {
      command: "phpstan",
      windowsExt: ".bat",
      versionArgs: ["--version"],
      managedToolId: "phpstan",
    },
  ],
  [
    "taplo",
    {
      command: "taplo",
      windowsExt: ".exe",
      versionArgs: ["--version"],
      managedToolId: "taplo",
    },
  ],
  [
    "hadolint",
    {
      command: "hadolint",
      windowsExt: ".exe",
      versionArgs: ["--version"],
      managedToolId: "hadolint",
    },
  ],
  [
    "htmlhint",
    {
      command: "htmlhint",
      versionArgs: ["--version"],
      managedToolId: "htmlhint",
    },
  ],
  [
    "ktlint",
    {
      command: "ktlint",
      windowsExt: ".exe",
      versionArgs: ["--version"],
      managedToolId: "ktlint",
    },
  ],
  [
    "prettier",
    {
      command: "prettier",
      windowsExt: ".cmd",
      versionArgs: ["--version"],
      managedToolId: "prettier",
    },
  ],
]);

const STYLELINT_CONFIGS = [
  ".stylelintrc",
  ".stylelintrc.json",
  ".stylelintrc.jsonc",
  ".stylelintrc.yaml",
  ".stylelintrc.yml",
  ".stylelintrc.js",
  ".stylelintrc.cjs",
  "stylelint.config.js",
  "stylelint.config.cjs",
  "stylelint.config.mjs",
];

const SQLFLUFF_CONFIGS = [".sqlfluff", "pyproject.toml", "setup.cfg", "tox.ini"];

const RUBOCOP_CONFIGS = [".rubocop.yml", ".rubocop.yaml"];

const MYPY_CONFIGS = ["mypy.ini", ".mypy.ini", "setup.cfg", "pyproject.toml"];

const YAMLLINT_CONFIGS = [
  ".yamllint",
  ".yamllint.yml",
  ".yamllint.yaml",
  "pyproject.toml",
  "setup.cfg",
  "tox.ini",
];

const MARKDOWNLINT_CONFIGS = [
  ".markdownlint-cli2.jsonc",
  ".markdownlint-cli2.yaml",
  ".markdownlint-cli2.yml",
  ".markdownlint-cli2.cjs",
  ".markdownlint-cli2.mjs",
  ".markdownlint.jsonc",
  ".markdownlint.json",
  ".markdownlint.yaml",
  ".markdownlint.yml",
  ".markdownlint.cjs",
  ".markdownlint.mjs",
  ".markdownlintrc",
];

const PRETTIER_CONFIGS = [
  ".prettierrc",
  ".prettierrc.json",
  ".prettierrc.yml",
  ".prettierrc.yaml",
  ".prettierrc.js",
  ".prettierrc.cjs",
  ".prettierrc.mjs",
  "prettier.config.js",
  "prettier.config.cjs",
  "prettier.config.mjs",
  "prettier.config.ts",
];

const RUFF_PROJECT_CONFIGS = ["ruff.toml", ".ruff.toml"];

const GOLANGCI_CONFIGS = [".golangci.yml", ".golangci.yaml", ".golangci.toml", ".golangci.json"];

const PHPSTAN_CONFIGS = ["phpstan.neon", "phpstan.neon.dist", "phpstan.dist.neon"];

const VITE_CONFIGS = [
  "vite.config.ts",
  "vite.config.mts",
  "vite.config.cts",
  "vite.config.js",
  "vite.config.mjs",
  "vite.config.cjs",
];

export type JstsLintRunnerName = "eslint" | "oxlint" | "biome-check-json";

export interface JstsLintPolicyContext {
  hasEslintConfig?: boolean;
  hasOxlintConfig?: boolean;
  hasBiomeConfig?: boolean;
}

export interface JstsLintPolicy extends Required<JstsLintPolicyContext> {
  preferredRunners: JstsLintRunnerName[];
  hasExplicitNonBiomeLinter: boolean;
}

export interface LinterPolicyContext {
  hasEslintConfig?: boolean;
  hasOxlintConfig?: boolean;
  hasBiomeConfig?: boolean;
  hasStylelintConfig?: boolean;
  hasSqlfluffConfig?: boolean;
  hasRubocopConfig?: boolean;
  hasYamllintConfig?: boolean;
  hasMarkdownlintConfig?: boolean;
  hasGolangciConfig?: boolean;
  hasPhpstanConfig?: boolean;
  hasMypyConfig?: boolean;
  hasDetektConfig?: boolean;
  hasKtfmtConfig?: boolean;
  hasKtlintConfig?: boolean;
  hasTflintConfig?: boolean;
}

export interface AutofixPolicyContext {
  hasEslintConfig?: boolean;
  hasStylelintConfig?: boolean;
  hasSqlfluffConfig?: boolean;
  hasRubocopConfig?: boolean;
  hasBiomeConfig?: boolean;
  hasGolangciConfig?: boolean;
  hasDetektConfig?: boolean;
  hasOxlintConfig?: boolean;
  hasKtfmtConfig?: boolean;
  hasKtlintConfig?: boolean;
}

const JSTS_EXTENSIONS = [".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs"];

type LinterPolicyBuilder = (context: LinterPolicyContext) => LinterPolicy;

function smartDefaultLinter(runner: LintRunnerName): LinterPolicy {
  return {
    runnerNames: [runner],
    preferredRunners: [runner],
    defaultRunner: runner,
    defaultWhenUnconfigured: true,
    gate: "smart-default",
  };
}

function configFirstLinter(
  runner: LintRunnerName,
  preferredRunners: LintRunnerName[],
): LinterPolicy {
  return {
    runnerNames: [runner],
    preferredRunners,
    defaultRunner: runner,
    defaultWhenUnconfigured: false,
    gate: "config-first",
  };
}

function runnersWhenConfigured(
  runner: LintRunnerName,
  configured: boolean | undefined,
): LintRunnerName[] {
  return configured ? [runner] : [];
}

function jstsLinterPolicy(context: LinterPolicyContext): LinterPolicy {
  const policy = getJstsLintPolicy({
    hasEslintConfig: context.hasEslintConfig,
    hasOxlintConfig: context.hasOxlintConfig,
    hasBiomeConfig: context.hasBiomeConfig,
  });
  return {
    runnerNames: ["eslint", "oxlint", "biome-check-json"],
    preferredRunners: policy.preferredRunners,
    defaultRunner: policy.preferredRunners[0],
    defaultWhenUnconfigured: !policy.hasEslintConfig && !policy.hasOxlintConfig,
    gate: policy.hasEslintConfig ? "config-first" : "smart-default",
  };
}

function pythonLinterPolicy(context: LinterPolicyContext): LinterPolicy {
  const preferredRunners: LintRunnerName[] = ["ruff-lint"];
  if (context.hasMypyConfig) preferredRunners.push("mypy");
  return {
    runnerNames: ["ruff-lint", "mypy"],
    preferredRunners,
    defaultRunner: "ruff-lint",
    defaultWhenUnconfigured: true,
    gate: context.hasMypyConfig ? "mixed" : "smart-default",
  };
}

function kotlinLinterGate(context: LinterPolicyContext): ToolGate {
  if (context.hasKtfmtConfig) return "config-first";
  return context.hasDetektConfig ? "mixed" : "smart-default";
}

function kotlinLinterPolicy(context: LinterPolicyContext): LinterPolicy {
  const preferredRunners: LintRunnerName[] = [];
  if (!context.hasKtfmtConfig) preferredRunners.push("ktlint");
  if (context.hasDetektConfig) preferredRunners.push("detekt");
  return {
    runnerNames: ["ktlint", "detekt"],
    preferredRunners,
    defaultRunner: preferredRunners[0],
    defaultWhenUnconfigured: true,
    gate: kotlinLinterGate(context),
  };
}

function tflintLinterPolicy(context: LinterPolicyContext): LinterPolicy {
  return {
    ...smartDefaultLinter("tflint"),
    gate: context.hasTflintConfig ? "config-first" : "smart-default",
  };
}

function smartDefaultLinterFor(runner: LintRunnerName): LinterPolicyBuilder {
  return () => smartDefaultLinter(runner);
}

const LINTER_POLICY_BUILDERS: ReadonlyArray<readonly [readonly string[], LinterPolicyBuilder]> = [
  [JSTS_EXTENSIONS, jstsLinterPolicy],
  [[".py", ".pyi"], pythonLinterPolicy],
  [[".css", ".scss", ".sass", ".less"], smartDefaultLinterFor("stylelint")],
  [[".sql"], () => configFirstLinter("sqlfluff", ["sqlfluff"])],
  [[".rb", ".rake", ".gemspec", ".ru"], smartDefaultLinterFor("rubocop")],
  [[".yaml", ".yml"], smartDefaultLinterFor("yamllint")],
  [[".md", ".mdx"], smartDefaultLinterFor("markdownlint")],
  [[".html", ".htm"], smartDefaultLinterFor("htmlhint")],
  [[".kt", ".kts"], kotlinLinterPolicy],
  [[".toml"], smartDefaultLinterFor("taplo")],
  [
    [".go"],
    (context) =>
      configFirstLinter(
        "golangci-lint",
        runnersWhenConfigured("golangci-lint", context.hasGolangciConfig),
      ),
  ],
  [
    [".php"],
    (context) =>
      configFirstLinter("phpstan", runnersWhenConfigured("phpstan", context.hasPhpstanConfig)),
  ],
  [[".rs"], smartDefaultLinterFor("rust-clippy")],
  [[".sh", ".bash"], smartDefaultLinterFor("shellcheck")],
  [[".fish"], smartDefaultLinterFor("fish-indent")],
  [[".tf", ".tfvars"], tflintLinterPolicy],
  [[".ex", ".exs", ".eex", ".heex", ".leex"], smartDefaultLinterFor("credo")],
  [[".c", ".cc", ".cpp", ".cxx", ".h", ".hpp", ".ino"], smartDefaultLinterFor("cpp-check")],
  [[".dart"], smartDefaultLinterFor("dart-analyze")],
  [[".gleam"], smartDefaultLinterFor("gleam-check")],
  [[".ps1", ".psm1", ".psd1"], smartDefaultLinterFor("psscriptanalyzer")],
  [[".prisma"], smartDefaultLinterFor("prisma-validate")],
];

const LINTER_POLICY_BY_EXTENSION = new Map<string, LinterPolicyBuilder>(
  LINTER_POLICY_BUILDERS.flatMap(([extensions, build]) =>
    extensions.map((extension): [string, LinterPolicyBuilder] => [extension, build]),
  ),
);

function linterPolicyForFileName(fileName: string): LinterPolicy | undefined {
  if (fileName === "dockerfile") return smartDefaultLinter("hadolint");
  if (TERRAGRUNT_FILENAMES.includes(fileName)) return smartDefaultLinter("terragrunt");
  return undefined;
}

export function getLinterPolicyForFile(
  filePath: string,
  context: LinterPolicyContext = {},
): LinterPolicy | undefined {
  const buildForExtension = LINTER_POLICY_BY_EXTENSION.get(path.extname(filePath).toLowerCase());
  if (buildForExtension) return buildForExtension(context);
  return linterPolicyForFileName(path.basename(filePath).toLowerCase());
}

export function getCachedProjectConventions(cwd: string): ProjectConventions | undefined {
  const snapshot = loadProjectSnapshotWithoutWordIndex(cwd);
  return snapshot?.conventions;
}

export function getLinterPolicyForCwd(filePath: string, cwd: string): LinterPolicy | undefined {
  const context: LinterPolicyContext = {
    hasEslintConfig: hasEslintConfig(cwd),
    hasOxlintConfig: hasOxlintConfig(cwd),
    hasBiomeConfig: hasBiomeConfig(cwd),
    hasStylelintConfig: hasStylelintConfig(cwd),
    hasSqlfluffConfig: hasSqlfluffConfig(cwd),
    hasRubocopConfig: hasRubocopConfig(cwd),
    hasYamllintConfig: hasYamllintConfig(cwd),
    hasMarkdownlintConfig: hasMarkdownlintConfig(cwd),
    hasGolangciConfig: hasGolangciConfig(cwd),
    hasPhpstanConfig: hasPhpstanConfig(cwd),
    hasMypyConfig: hasMypyConfig(cwd),
    hasDetektConfig: hasDetektConfig(cwd),
    hasKtfmtConfig: hasKtfmtConfig(cwd),
    hasTflintConfig: hasTflintConfig(path.dirname(path.resolve(cwd, filePath))),
  };
  return selectLinterPolicy(filePath, cwd, context);
}

function selectLinterPolicy(
  filePath: string,
  cwd: string,
  context: LinterPolicyContext,
): LinterPolicy | undefined {
  const policy = getLinterPolicyForFile(filePath, context);
  if (policy) {
    const conventions = getCachedProjectConventions(cwd);
    if (conventions && conventions.frameworks.length > 0) {
      policy.frameworkHints = conventions.frameworks.map((f) => f.id);
    }
  }
  logLatency({
    type: "phase",
    phase: "linter_selected",
    filePath,
    durationMs: 0,
    metadata: {
      runner: policy?.defaultRunner ?? null,
      gate: policy?.gate ?? null,
      cwd,
      context,
      frameworkHints: policy?.frameworkHints ?? null,
    },
  });
  return policy;
}

type AutofixPolicyBuilder = (context: AutofixPolicyContext) => AutofixPolicy | undefined;

function smartDefaultAutofix(tool: AutofixToolName): AutofixPolicy {
  return {
    toolNames: [tool],
    preferredTools: [tool],
    defaultTool: tool,
    defaultWhenUnconfigured: true,
    gate: "smart-default",
    safe: true,
  };
}

function configFirstAutofix(
  defaultTool: AutofixToolName,
  toolNames: AutofixToolName[] = [defaultTool],
  preferredTools: AutofixToolName[] = [defaultTool],
): AutofixPolicy {
  return {
    toolNames,
    preferredTools,
    defaultTool,
    defaultWhenUnconfigured: false,
    gate: "config-first",
    safe: true,
  };
}

function smartDefaultAutofixFor(tool: AutofixToolName): AutofixPolicyBuilder {
  return () => smartDefaultAutofix(tool);
}

function jstsAutofixTools(): AutofixToolName[] {
  return ["eslint", "oxlint", "biome"];
}

function jstsAutofixPolicy(context: AutofixPolicyContext): AutofixPolicy {
  if (context.hasEslintConfig) return configFirstAutofix("eslint", jstsAutofixTools());
  if (context.hasOxlintConfig) {
    return {
      toolNames: jstsAutofixTools(),
      preferredTools: ["oxlint"],
      defaultTool: "oxlint",
      defaultWhenUnconfigured: false,
      gate: "smart-default",
      safe: true,
    };
  }
  return {
    toolNames: jstsAutofixTools(),
    preferredTools: ["biome"],
    defaultTool: "biome",
    defaultWhenUnconfigured: true,
    gate: "smart-default",
    safe: true,
    scope: "cargo-project",
  };
}

function kotlinAutofixPolicy(context: AutofixPolicyContext): AutofixPolicy {
  if (context.hasKtlintConfig) return configFirstAutofix("ktlint", ["ktlint", "ktfmt", "detekt"]);
  if (context.hasKtfmtConfig) return configFirstAutofix("ktfmt", ["ktfmt", "detekt", "ktlint"]);
  if (context.hasDetektConfig) return configFirstAutofix("detekt", ["detekt", "ktlint"]);
  return { ...smartDefaultAutofix("ktlint"), toolNames: ["ktlint", "detekt"] };
}

const AUTOFIX_POLICY_BUILDERS: ReadonlyArray<readonly [readonly string[], AutofixPolicyBuilder]> = [
  [JSTS_EXTENSIONS, jstsAutofixPolicy],
  [
    [".json", ".jsonc"],
    (context) => (context.hasBiomeConfig ? configFirstAutofix("biome") : undefined),
  ],
  [[".py", ".pyi"], smartDefaultAutofixFor("ruff")],
  [[".css", ".scss", ".sass", ".less"], smartDefaultAutofixFor("stylelint")],
  [[".sql"], () => configFirstAutofix("sqlfluff")],
  [[".rb", ".rake", ".gemspec", ".ru"], smartDefaultAutofixFor("rubocop")],
  [[".kt", ".kts"], kotlinAutofixPolicy],
  [
    [".go"],
    (context) =>
      configFirstAutofix(
        "golangci-lint",
        ["golangci-lint"],
        context.hasGolangciConfig ? ["golangci-lint"] : [],
      ),
  ],
  [[".md", ".mdx"], smartDefaultAutofixFor("markdownlint")],
  [[".rs"], smartDefaultAutofixFor("rust-clippy")],
  [[".dart"], () => ({ ...smartDefaultAutofix("dart-analyze"), scope: "dart-project" })],
];

const AUTOFIX_POLICY_BY_EXTENSION = new Map<string, AutofixPolicyBuilder>(
  AUTOFIX_POLICY_BUILDERS.flatMap(([extensions, build]) =>
    extensions.map((extension): [string, AutofixPolicyBuilder] => [extension, build]),
  ),
);

export function getAutofixPolicyForFile(
  filePath: string,
  context: AutofixPolicyContext = {},
): AutofixPolicy | undefined {
  return AUTOFIX_POLICY_BY_EXTENSION.get(path.extname(filePath).toLowerCase())?.(context);
}

export function getPreferredAutofixTools(
  filePath: string,
  context: AutofixPolicyContext,
): AutofixToolName[] {
  return getAutofixPolicyForFile(filePath, context)?.preferredTools ?? [];
}

const ESLINT_CONFIGS = [
  ".eslintrc",
  ".eslintrc.js",
  ".eslintrc.cjs",
  ".eslintrc.json",
  ".eslintrc.yaml",
  ".eslintrc.yml",
  "eslint.config.js",
  "eslint.config.mjs",
  "eslint.config.cjs",
  "eslint.config.ts",
];

function* walkUpDirsUntilPackageJson(cwd: string): Generator<string> {
  for (const dir of walkUpDirs(cwd)) {
    yield dir;
    if (fs.existsSync(path.join(dir, "package.json"))) return;
  }
}

function* packageJsonCandidates(cwd: string): Generator<string> {
  let dir = cwd;
  const root = path.parse(dir).root;
  while (true) {
    yield path.join(dir, "package.json");
    if (dir === root) return;
    const parent = path.dirname(dir);
    if (parent === dir) return;
    dir = parent;
  }
}

function findNearestPackageJsonPath(cwd: string): string | undefined {
  for (const pkgPath of packageJsonCandidates(cwd)) {
    if (fs.existsSync(pkgPath)) return pkgPath;
  }
  return undefined;
}

function readJsonObjectAt(filePath: string): PackageManifest | undefined {
  try {
    return parsePackageManifest(fs.readFileSync(filePath, "utf-8"));
  } catch {
    return undefined;
  }
}

function readExistingJsonObject(filePath: string): PackageManifest | undefined {
  return fs.existsSync(filePath) ? readJsonObjectAt(filePath) : undefined;
}

function declaresAnyDependency(
  manifest: PackageManifest | undefined,
  dependencyNames: readonly string[],
): boolean {
  return dependencyNames.some((name) =>
    Boolean(manifestDependencyValue(manifest, name, ["devDependencies", "dependencies"])),
  );
}

export function hasNearestPackageJsonDependency(cwd: string, dependencyName: string): boolean {
  const pkgPath = findNearestPackageJsonPath(cwd);
  if (!pkgPath) return false;
  return Boolean(manifestDependencyValue(readJsonObjectAt(pkgPath), dependencyName));
}

export function hasNearestPackageJsonField(cwd: string, fieldName: string): boolean {
  const pkgPath = findNearestPackageJsonPath(cwd);
  if (!pkgPath) return false;
  return readJsonObjectAt(pkgPath)?.[fieldName] !== undefined;
}

function readTextFile(filePath: string): string | undefined {
  try {
    return fs.readFileSync(filePath, "utf-8");
  } catch {
    return undefined;
  }
}

function fileIncludes(filePath: string, needle: string): boolean {
  return readTextFile(filePath)?.includes(needle) === true;
}

function fileMentionsCaseInsensitive(filePath: string, lowercaseNeedle: string): boolean {
  return readTextFile(filePath)?.toLowerCase().includes(lowercaseNeedle) === true;
}

function anyFileExistsIn(dir: string, fileNames: readonly string[]): boolean {
  return fileNames.some((fileName) => fs.existsSync(path.join(dir, fileName)));
}

function readPackageJsonRecord(dir: string): Record<string, LspBoundaryValue> | undefined {
  const text = readTextFile(path.join(dir, "package.json"));
  if (text === undefined) return undefined;
  try {
    const pkg: LspBoundaryValue = JSON.parse(text);
    return isObjectRecord(pkg) ? pkg : undefined;
  } catch {
    return undefined;
  }
}

function configFileDeclaresTool(configPath: string, requiredSection: string | undefined): boolean {
  if (!fs.existsSync(configPath)) return false;
  return requiredSection === undefined || fileIncludes(configPath, requiredSection);
}

function hasSectionedConfig(
  cwd: string,
  configFiles: readonly string[],
  requiredSections: ReadonlyMap<string, string>,
): boolean {
  for (const dir of walkUpDirs(cwd)) {
    const declared = configFiles.some((configFile) =>
      configFileDeclaresTool(path.join(dir, configFile), requiredSections.get(configFile)),
    );
    if (declared) return true;
  }
  return false;
}

const PYTHON_DEPENDENCY_FILES = ["requirements.txt", "Pipfile", "pyproject.toml"];

function hasDependencyMention(
  cwd: string,
  dependencyFiles: readonly string[],
  dependencyName: string,
): boolean {
  for (const dir of walkUpDirs(cwd)) {
    const mentioned = dependencyFiles.some((dependencyFile) =>
      fileMentionsCaseInsensitive(path.join(dir, dependencyFile), dependencyName),
    );
    if (mentioned) return true;
  }
  return false;
}

export function hasEslintConfig(cwd: string): boolean {
  for (const dir of walkUpDirsUntilPackageJson(cwd)) {
    if (anyFileExistsIn(dir, ESLINT_CONFIGS)) return true;
    if (readPackageJsonRecord(dir)?.eslintConfig) return true;
  }
  return false;
}

export function hasBiomeConfig(cwd: string): boolean {
  return getBiomeConfigPath(cwd) !== undefined;
}

export function getBiomeConfigPath(cwd: string): string | undefined {
  for (const dir of walkUpDirs(cwd)) {
    const jsoncPath = path.join(dir, "biome.jsonc");
    if (fs.existsSync(jsoncPath)) return jsoncPath;
    const jsonPath = path.join(dir, "biome.json");
    if (fs.existsSync(jsonPath)) return jsonPath;
  }
  return undefined;
}

export function hasOxfmtConfig(cwd: string): boolean {
  for (const dir of walkUpDirs(cwd)) {
    if (fs.existsSync(path.join(dir, "oxfmt.toml"))) return true;
    if (fs.existsSync(path.join(dir, ".oxfmtrc.json"))) return true;
    if (hasVitePlusConfig(dir)) return true;
    const pkg = readExistingJsonObject(path.join(dir, "package.json"));
    if (declaresAnyDependency(pkg, ["oxfmt", "@oxc-project/oxfmt"])) return true;
  }
  return false;
}

const OXFMT_SVELTE_TOML_TRUE = /(^|\n)\s*svelte\s*=\s*true\s*(\s*#.*)?(\r?\n|$)/;

export function hasOxfmtSvelteConfig(cwd: string): boolean {
  if (!hasNearestPackageJsonDependency(cwd, "svelte")) return false;
  for (const dir of walkUpDirs(cwd)) {
    if (readExistingJsonObject(path.join(dir, ".oxfmtrc.json"))?.svelte === true) return true;
    if (fileContentMatches(path.join(dir, "oxfmt.toml"), OXFMT_SVELTE_TOML_TRUE)) return true;
  }
  return false;
}

function fileContentMatches(filePath: string, pattern: RegExp): boolean {
  if (!fs.existsSync(filePath)) return false;
  try {
    return pattern.test(fs.readFileSync(filePath, "utf-8"));
  } catch {
    return false;
  }
}

export function hasStylelintConfig(cwd: string): boolean {
  for (const dir of walkUpDirs(cwd)) {
    if (anyFileExistsIn(dir, STYLELINT_CONFIGS)) return true;
    if (readPackageJsonRecord(dir)?.stylelint) return true;
  }
  return false;
}

const SQLFLUFF_CONFIG_SECTIONS = new Map([
  ["pyproject.toml", "[tool.sqlfluff]"],
  ["setup.cfg", "[sqlfluff]"],
  ["tox.ini", "[sqlfluff]"],
]);

export function hasSqlfluffConfig(cwd: string): boolean {
  return (
    hasSectionedConfig(cwd, SQLFLUFF_CONFIGS, SQLFLUFF_CONFIG_SECTIONS) ||
    hasDependencyMention(cwd, PYTHON_DEPENDENCY_FILES, "sqlfluff")
  );
}

export function hasRubocopConfig(cwd: string): boolean {
  for (const dir of walkUpDirs(cwd)) {
    if (anyFileExistsIn(dir, RUBOCOP_CONFIGS)) return true;
    if (fileIncludes(path.join(dir, "Gemfile"), "rubocop")) return true;
  }
  return false;
}

const MYPY_CONFIG_SECTIONS = new Map([
  ["setup.cfg", "[mypy]"],
  ["pyproject.toml", "[tool.mypy]"],
]);

export function hasMypyConfig(cwd: string): boolean {
  return hasSectionedConfig(cwd, MYPY_CONFIGS, MYPY_CONFIG_SECTIONS);
}

const YAMLLINT_CONFIG_SECTIONS = new Map([
  ["pyproject.toml", "[tool.yamllint]"],
  ["setup.cfg", "[yamllint]"],
  ["tox.ini", "[yamllint]"],
]);

export function hasYamllintConfig(cwd: string): boolean {
  return (
    hasSectionedConfig(cwd, YAMLLINT_CONFIGS, YAMLLINT_CONFIG_SECTIONS) ||
    hasDependencyMention(cwd, PYTHON_DEPENDENCY_FILES, "yamllint")
  );
}

export function hasMarkdownlintConfig(cwd: string): boolean {
  return findNearestContaining(cwd, MARKDOWNLINT_CONFIGS) !== undefined;
}

export function hasPrettierConfig(cwd: string): boolean {
  for (const dir of walkUpDirs(cwd)) {
    if (anyFileExistsIn(dir, PRETTIER_CONFIGS)) return true;
    const pkg = readPackageJsonRecord(dir);
    if (pkg && Object.hasOwn(pkg, "prettier")) return true;
  }
  return false;
}

export function hasBlackConfig(cwd: string): boolean {
  for (const dir of walkUpDirs(cwd)) {
    if (fileIncludes(path.join(dir, "pyproject.toml"), "[tool.black]")) return true;
  }
  return hasDependencyMention(cwd, ["requirements.txt", "Pipfile"], "black");
}

export function hasRuffConfig(cwd: string): boolean {
  for (const dir of walkUpDirs(cwd)) {
    if (anyFileExistsIn(dir, RUFF_PROJECT_CONFIGS)) return true;
    if (fileIncludes(path.join(dir, "pyproject.toml"), "[tool.ruff]")) return true;
  }
  return false;
}

function configArgsWithFallback(
  hasConfig: boolean,
  toolArgs: string[],
  packageConfigPath: string,
): string[] {
  return hasConfig ? [] : [...toolArgs, resolvePackagePath(import.meta.url, packageConfigPath)];
}

export function markdownlintConfigArgs(cwd: string): string[] {
  return configArgsWithFallback(
    hasMarkdownlintConfig(cwd),
    ["--config"],
    "config/markdownlint/core.json",
  );
}

export function ruffConfigArgs(cwd: string): string[] {
  return configArgsWithFallback(hasRuffConfig(cwd), ["--config"], "config/ruff/core.toml");
}

export function biomeConfigArgs(cwd: string): string[] {
  if (getBiomeConfigPath(cwd)) return [];
  return ["--config-path=" + resolvePackagePath(import.meta.url, "config/biome/core.jsonc")];
}

export function hasGolangciConfig(cwd: string): boolean {
  return findNearestContaining(cwd, GOLANGCI_CONFIGS) !== undefined;
}

export function hasTflintConfig(startDir: string): boolean {
  return findNearestContaining(startDir, [".tflint.hcl"]) !== undefined;
}

export function hasClangFormatConfig(cwd: string): boolean {
  return findNearestContaining(cwd, [".clang-format", "_clang-format"]) !== undefined;
}

export function hasPhpCsFixerConfig(cwd: string): boolean {
  return findNearestContaining(cwd, [".php-cs-fixer.php", ".php-cs-fixer.dist.php"]) !== undefined;
}

export function hasStyluaConfig(cwd: string): boolean {
  return findNearestContaining(cwd, ["stylua.toml", ".stylua.toml"]) !== undefined;
}

export function hasOcamlformatConfig(cwd: string): boolean {
  return findNearestContaining(cwd, [".ocamlformat"]) !== undefined;
}

export function hasGoogleJavaFormatConfig(cwd: string): boolean {
  return findNearestContaining(cwd, [".google-java-format", ".editorconfig"]) !== undefined;
}

export function hasCljfmtConfig(cwd: string): boolean {
  return findNearestContaining(cwd, [".cljfmt.edn", "cljfmt.edn", ".cljfmt"]) !== undefined;
}

export function hasCmakeFormatConfig(cwd: string): boolean {
  return (
    findNearestContaining(cwd, [
      ".cmake-format",
      ".cmake-format.yaml",
      ".cmake-format.yml",
      ".cmake-format.json",
      ".cmake-format.py",
      "cmake-format.yaml",
      "cmake-format.yml",
    ]) !== undefined
  );
}

const PSSCRIPTANALYZER_SETTINGS_FILES = [
  "PSScriptAnalyzerSettings.psd1",
  "ScriptAnalyzerSettings.psd1",
];

export function findPSScriptAnalyzerConfigPath(cwd: string): string | undefined {
  for (const dir of walkUpDirs(cwd)) {
    for (const name of PSSCRIPTANALYZER_SETTINGS_FILES) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

export function hasPSScriptAnalyzerConfig(cwd: string): boolean {
  return findPSScriptAnalyzerConfigPath(cwd) !== undefined;
}

export function hasCsharpierConfig(cwd: string): boolean {
  return (
    findNearestContaining(cwd, [
      ".csharpierrc",
      ".csharpierrc.json",
      ".csharpierrc.yaml",
      ".csharpierrc.yml",
    ]) !== undefined
  );
}

export function hasOrmoluConfig(cwd: string): boolean {
  return findNearestContaining(cwd, [".ormolu"]) !== undefined;
}

export function hasTaploConfig(cwd: string): boolean {
  return findNearestContaining(cwd, ["taplo.toml", ".taplo.toml"]) !== undefined;
}

export function hasTerraformConfig(cwd: string): boolean {
  return findNearestContaining(cwd, [".terraform.lock.hcl"]) !== undefined;
}

export function hasSwiftformatConfig(cwd: string): boolean {
  return findNearestContaining(cwd, [".swiftformat"]) !== undefined;
}

export function hasFantomasConfig(cwd: string): boolean {
  return findNearestContaining(cwd, [".fantomasignore", ".editorconfig"]) !== undefined;
}

export function hasMixFormatConfig(cwd: string): boolean {
  return findNearestContaining(cwd, [".formatter.exs"]) !== undefined;
}

export function hasPhpstanConfig(cwd: string): boolean {
  return findNearestContaining(cwd, PHPSTAN_CONFIGS) !== undefined;
}

const DETEKT_CONFIGS = [
  "detekt.yml",
  ".detekt.yml",
  path.join("config", "detekt", "detekt.yml"),
  path.join("detekt", "detekt.yml"),
];

export function hasDetektConfig(cwd: string): boolean {
  for (const dir of walkUpDirs(cwd)) {
    if (DETEKT_CONFIGS.some((cfg) => fs.existsSync(path.join(dir, cfg)))) return true;
  }
  return false;
}

const KTFMT_CONFIG_FILES = [".ktfmt", ".ktfmt.kts"];
const KTFMT_GRADLE_FILES = [
  "build.gradle.kts",
  "build.gradle",
  "settings.gradle.kts",
  "settings.gradle",
];

const KOTLIN_GRADLE_FILES = [
  "build.gradle.kts",
  "build.gradle",
  "settings.gradle.kts",
  "settings.gradle",
];

interface SpotlessKotlinConfigCacheEntry {
  mtime: number;
  ktlintConfig: boolean;
  ktfmtConfig: boolean;
}

const spotlessKotlinConfigCache = new Map<string, SpotlessKotlinConfigCacheEntry>();
let spotlessGradleReadCount = 0;

export function _getSpotlessGradleReadCountForTests(): number {
  return spotlessGradleReadCount;
}

type GradleLexState = "code" | "line-comment" | "block-comment" | "string";

interface GradleScan {
  readonly source: string;
  index: number;
  state: GradleLexState;
  quote: string;
  result: string;
}

function isLineBreak(char: string): boolean {
  return char === "\n" || char === "\r";
}

function blankUnlessLineBreak(char: string): string {
  return isLineBreak(char) ? char : " ";
}

function blankTwoCharsAndEnter(scan: GradleScan, state: GradleLexState): void {
  scan.result += "  ";
  scan.index += 1;
  scan.state = state;
}

function scanGradleCode(scan: GradleScan, char: string, next: string): void {
  if (char === "/" && next === "/") {
    blankTwoCharsAndEnter(scan, "line-comment");
    return;
  }
  if (char === "/" && next === "*") {
    blankTwoCharsAndEnter(scan, "block-comment");
    return;
  }
  if (char === '"' || char === "'") {
    scan.result += " ";
    scan.quote = char;
    scan.state = "string";
    return;
  }
  scan.result += char;
}

function scanGradleLineComment(scan: GradleScan, char: string): void {
  if (!isLineBreak(char)) {
    scan.result += " ";
    return;
  }
  scan.result += char;
  scan.state = "code";
}

function scanGradleBlockComment(scan: GradleScan, char: string, next: string): void {
  if (char === "*" && next === "/") {
    blankTwoCharsAndEnter(scan, "code");
    return;
  }
  scan.result += blankUnlessLineBreak(char);
}

function scanGradleString(scan: GradleScan, char: string): void {
  if (char === "\\") {
    scan.result += " ";
    if (scan.index + 1 >= scan.source.length) return;
    scan.result += scan.source.charAt(scan.index + 1) === "\n" ? "\n" : " ";
    scan.index += 1;
    return;
  }
  if (char === scan.quote) {
    scan.result += " ";
    scan.state = "code";
    return;
  }
  scan.result += blankUnlessLineBreak(char);
}

type GradleScanner = (scan: GradleScan, char: string, next: string) => void;

const GRADLE_SCANNERS = {
  code: scanGradleCode,
  "line-comment": scanGradleLineComment,
  "block-comment": scanGradleBlockComment,
  string: scanGradleString,
} satisfies Record<GradleLexState, GradleScanner>;

function stripGradleCommentsAndStrings(source: string): string {
  const scan: GradleScan = { source, index: 0, state: "code", quote: "", result: "" };
  for (; scan.index < source.length; scan.index += 1) {
    GRADLE_SCANNERS[scan.state](scan, source.charAt(scan.index), source.charAt(scan.index + 1));
  }
  return scan.result;
}

function namedGradleBlockBodies(source: string, name: string): string[] {
  const bodies: string[] = [];
  const startPattern = new RegExp(`\\b${name}\\s*\\{`, "g");
  for (const match of source.matchAll(startPattern)) {
    const open = source.indexOf("{", match.index);
    let depth = 1;
    for (let index = open + 1; index < source.length; index += 1) {
      if (source[index] === "{") depth += 1;
      if (source[index] === "}") depth -= 1;
      if (depth === 0) {
        bodies.push(source.slice(open + 1, index));
        break;
      }
    }
  }
  return bodies;
}

export type SpotlessKotlinFormatter = "ktlint" | "ktfmt";

function readSpotlessKotlinConfig(gradlePath: string): SpotlessKotlinConfigCacheEntry {
  const mtime = fs.statSync(gradlePath).mtimeMs;
  const cached = spotlessKotlinConfigCache.get(gradlePath);
  if (cached?.mtime === mtime) return cached;
  return cacheSpotlessKotlinConfig(gradlePath, mtime, fs.readFileSync(gradlePath, "utf-8"));
}

function cacheSpotlessKotlinConfig(
  gradlePath: string,
  mtime: number,
  gradleText: string,
): SpotlessKotlinConfigCacheEntry {
  const source = stripGradleCommentsAndStrings(gradleText);
  spotlessGradleReadCount += 1;
  const kotlinBodies = namedGradleBlockBodies(source, "spotless").flatMap((spotless) =>
    namedGradleBlockBodies(spotless, "kotlin"),
  );
  const config = {
    mtime,
    ktlintConfig: kotlinBodies.some((body) => /\bktlint\s*\(/.test(body)),
    ktfmtConfig: kotlinBodies.some((body) => /\bktfmt\s*\(/.test(body)),
  };
  spotlessKotlinConfigCache.set(gradlePath, config);
  return config;
}

function tryReadSpotlessKotlinConfig(
  gradlePath: string,
): SpotlessKotlinConfigCacheEntry | undefined {
  try {
    return readSpotlessKotlinConfig(gradlePath);
  } catch {
    return undefined;
  }
}

function spotlessKotlinFormatterIn(gradlePath: string): SpotlessKotlinFormatter | undefined {
  if (!fs.existsSync(gradlePath)) return undefined;
  const config = tryReadSpotlessKotlinConfig(gradlePath);
  if (config?.ktlintConfig) return "ktlint";
  if (config?.ktfmtConfig) return "ktfmt";
  return undefined;
}

export function getSpotlessKotlinFormatter(cwd: string): SpotlessKotlinFormatter | undefined {
  for (const dir of walkUpDirs(cwd)) {
    for (const gradle of KOTLIN_GRADLE_FILES) {
      const formatter = spotlessKotlinFormatterIn(path.join(dir, gradle));
      if (formatter) return formatter;
    }
  }
  return undefined;
}

export function hasKtlintConfig(cwd: string): boolean {
  return getSpotlessKotlinFormatter(cwd) === "ktlint";
}

const KTFMT_GRADLE_REFERENCE = /ktfmt|com\.facebook\.ktfmt/i;

export function hasKtfmtConfig(cwd: string): boolean {
  const spotlessFormatter = getSpotlessKotlinFormatter(cwd);
  if (spotlessFormatter) return spotlessFormatter === "ktfmt";
  for (const dir of walkUpDirs(cwd)) {
    if (anyFileExistsIn(dir, KTFMT_CONFIG_FILES)) return true;
    const gradleMentionsKtfmt = KTFMT_GRADLE_FILES.some((gradle) =>
      fileContentMatches(path.join(dir, gradle), KTFMT_GRADLE_REFERENCE),
    );
    if (gradleMentionsKtfmt) return true;
  }
  return false;
}

const JAVA_BUILD_DESCRIPTORS = [
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "settings.gradle",
  "settings.gradle.kts",
];

const COMPILED_CLASSES_DIRS = [
  path.join("target", "classes"),
  path.join("build", "classes"),
  path.join("out", "production"),
  path.join("bin", "main"),
];

export function hasJavaBuildDescriptor(cwd: string): boolean {
  for (const dir of walkUpDirs(cwd)) {
    if (JAVA_BUILD_DESCRIPTORS.some((d) => fs.existsSync(path.join(dir, d)))) return true;
  }
  return false;
}

export function findCompiledClassesDir(cwd: string): string | undefined {
  for (const dir of walkUpDirs(cwd)) {
    for (const rel of COMPILED_CLASSES_DIRS) {
      const candidate = path.join(dir, rel);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

export function hasStandardrbConfig(cwd: string): boolean {
  for (const dir of walkUpDirs(cwd)) {
    if (fileIncludes(path.join(dir, "Gemfile"), "standard")) return true;
  }
  return false;
}

export function getRubocopCommand(cwd: string): GetRubocopCommandResultContract {
  if (fileIncludes(path.join(cwd, "Gemfile"), "rubocop")) {
    return { cmd: "bundle", args: ["exec", "rubocop"] };
  }
  return { cmd: "rubocop", args: [] };
}

export function hasVitePlusConfig(cwd: string): boolean {
  for (const dir of walkUpDirs(cwd)) {
    if (fs.existsSync(path.join(dir, "vite-plus.json"))) return true;
    const pkg = readExistingJsonObject(path.join(dir, "package.json"));
    if (declaresAnyDependency(pkg, ["vite-plus", "@voidzero-dev/vite-plus-core"])) return true;
    if (VITE_CONFIGS.some((cfg) => fileContentMatches(path.join(dir, cfg), /vite-plus/))) {
      return true;
    }
  }
  return false;
}

const OXLINT_CONFIGS = [
  ".oxlintrc.json",
  ".oxlintrc.jsonc",
  "oxlint.json",
  "oxlint.config.ts",
  "oxlint.config.mts",
];

export function hasOxlintConfig(cwd: string): boolean {
  for (const dir of walkUpDirsUntilPackageJson(cwd)) {
    for (const cfg of OXLINT_CONFIGS) {
      if (fs.existsSync(path.join(dir, cfg))) return true;
    }
  }
  return hasVitePlusConfig(cwd);
}

export function getPreferredJstsLintRunners(context: JstsLintPolicyContext): JstsLintRunnerName[] {
  if (context.hasEslintConfig) return ["eslint"];
  if (context.hasOxlintConfig) return ["oxlint"];
  if (context.hasBiomeConfig) return ["biome-check-json"];
  return ["oxlint", "biome-check-json"];
}

export function getJstsLintPolicy(context: JstsLintPolicyContext): JstsLintPolicy {
  const hasEslint = !!context.hasEslintConfig;
  const hasOxlint = !!context.hasOxlintConfig;
  const hasBiome = !!context.hasBiomeConfig;
  return {
    hasEslintConfig: hasEslint,
    hasOxlintConfig: hasOxlint,
    hasBiomeConfig: hasBiome,
    preferredRunners: getPreferredJstsLintRunners({
      hasEslintConfig: hasEslint,
      hasOxlintConfig: hasOxlint,
      hasBiomeConfig: hasBiome,
    }),
    hasExplicitNonBiomeLinter: hasEslint || hasOxlint,
  };
}

export function getJstsLintPolicyForCwd(cwd: string): JstsLintPolicy {
  return getJstsLintPolicy({
    hasEslintConfig: hasEslintConfig(cwd),
    hasOxlintConfig: hasOxlintConfig(cwd),
    hasBiomeConfig: hasBiomeConfig(cwd),
  });
}

async function readTextFileAsync(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, "utf-8");
  } catch {
    return undefined;
  }
}

async function readJsonObjectAtAsync(filePath: string): Promise<PackageManifest | undefined> {
  const text = await readTextFileAsync(filePath);
  if (text === undefined) return undefined;
  try {
    return parsePackageManifest(text);
  } catch {
    return undefined;
  }
}

async function fileIncludesAsync(filePath: string, needle: string): Promise<boolean> {
  return (await readTextFileAsync(filePath))?.includes(needle) === true;
}

async function fileMentionsCaseInsensitiveAsync(
  filePath: string,
  lowercaseNeedle: string,
): Promise<boolean> {
  return (await readTextFileAsync(filePath))?.toLowerCase().includes(lowercaseNeedle) === true;
}

async function fileContentMatchesAsync(filePath: string, pattern: RegExp): Promise<boolean> {
  const text = await readTextFileAsync(filePath);
  return text !== undefined && pattern.test(text);
}

async function someBounded<T>(
  items: readonly T[],
  predicate: (item: T) => Promise<boolean>,
): Promise<boolean> {
  return (await mapBounded(items, FS_FAN_OUT_LIMIT, predicate)).includes(true);
}

async function firstExistingPath(candidates: readonly string[]): Promise<string | undefined> {
  const present = await mapBounded(candidates, FS_FAN_OUT_LIMIT, pathExists);
  const index = present.indexOf(true);
  return index >= 0 ? candidates[index] : undefined;
}

function anyFileExistsInAsync(dir: string, fileNames: readonly string[]): Promise<boolean> {
  return someBounded(fileNames, (fileName) => pathExists(path.join(dir, fileName)));
}

async function readPackageJsonRecordAsync(
  dir: string,
): Promise<Record<string, LspBoundaryValue> | undefined> {
  const text = await readTextFileAsync(path.join(dir, "package.json"));
  if (text === undefined) return undefined;
  try {
    const pkg: LspBoundaryValue = JSON.parse(text);
    return isObjectRecord(pkg) ? pkg : undefined;
  } catch {
    return undefined;
  }
}

async function* walkUpDirsUntilPackageJsonAsync(cwd: string): AsyncGenerator<string> {
  for (const dir of walkUpDirs(cwd)) {
    yield dir;
    if (await pathExists(path.join(dir, "package.json"))) return;
  }
}

async function findNearestPackageJsonPathAsync(cwd: string): Promise<string | undefined> {
  for (const pkgPath of packageJsonCandidates(cwd)) {
    if (await pathExists(pkgPath)) return pkgPath;
  }
  return undefined;
}

export async function hasNearestPackageJsonDependencyAsync(
  cwd: string,
  dependencyName: string,
): Promise<boolean> {
  const pkgPath = await findNearestPackageJsonPathAsync(cwd);
  if (!pkgPath) return false;
  return Boolean(manifestDependencyValue(await readJsonObjectAtAsync(pkgPath), dependencyName));
}

export async function hasNearestPackageJsonFieldAsync(
  cwd: string,
  fieldName: string,
): Promise<boolean> {
  const pkgPath = await findNearestPackageJsonPathAsync(cwd);
  if (!pkgPath) return false;
  return (await readJsonObjectAtAsync(pkgPath))?.[fieldName] !== undefined;
}

async function configFileDeclaresToolAsync(
  configPath: string,
  requiredSection: string | undefined,
): Promise<boolean> {
  if (!(await pathExists(configPath))) return false;
  return requiredSection === undefined || (await fileIncludesAsync(configPath, requiredSection));
}

async function hasSectionedConfigAsync(
  cwd: string,
  configFiles: readonly string[],
  requiredSections: ReadonlyMap<string, string>,
): Promise<boolean> {
  for (const dir of walkUpDirs(cwd)) {
    const declared = await someBounded(configFiles, (configFile) =>
      configFileDeclaresToolAsync(path.join(dir, configFile), requiredSections.get(configFile)),
    );
    if (declared) return true;
  }
  return false;
}

async function hasDependencyMentionAsync(
  cwd: string,
  dependencyFiles: readonly string[],
  dependencyName: string,
): Promise<boolean> {
  for (const dir of walkUpDirs(cwd)) {
    const mentioned = await someBounded(dependencyFiles, (dependencyFile) =>
      fileMentionsCaseInsensitiveAsync(path.join(dir, dependencyFile), dependencyName),
    );
    if (mentioned) return true;
  }
  return false;
}

export async function hasEslintConfigAsync(cwd: string): Promise<boolean> {
  for await (const dir of walkUpDirsUntilPackageJsonAsync(cwd)) {
    if (await anyFileExistsInAsync(dir, ESLINT_CONFIGS)) return true;
    if ((await readPackageJsonRecordAsync(dir))?.eslintConfig) return true;
  }
  return false;
}

export async function getBiomeConfigPathAsync(cwd: string): Promise<string | undefined> {
  for (const dir of walkUpDirs(cwd)) {
    const found = await firstExistingPath([
      path.join(dir, "biome.jsonc"),
      path.join(dir, "biome.json"),
    ]);
    if (found) return found;
  }
  return undefined;
}

export async function hasBiomeConfigAsync(cwd: string): Promise<boolean> {
  return (await getBiomeConfigPathAsync(cwd)) !== undefined;
}

export async function hasVitePlusConfigAsync(cwd: string): Promise<boolean> {
  for (const dir of walkUpDirs(cwd)) {
    if (await pathExists(path.join(dir, "vite-plus.json"))) return true;
    const pkg = await readJsonObjectAtAsync(path.join(dir, "package.json"));
    if (declaresAnyDependency(pkg, ["vite-plus", "@voidzero-dev/vite-plus-core"])) return true;
    const mentionsVitePlus = await someBounded(VITE_CONFIGS, (cfg) =>
      fileContentMatchesAsync(path.join(dir, cfg), /vite-plus/),
    );
    if (mentionsVitePlus) return true;
  }
  return false;
}

export async function hasOxfmtConfigAsync(cwd: string): Promise<boolean> {
  for (const dir of walkUpDirs(cwd)) {
    if (await anyFileExistsInAsync(dir, ["oxfmt.toml", ".oxfmtrc.json"])) return true;
    if (await hasVitePlusConfigAsync(dir)) return true;
    const pkg = await readJsonObjectAtAsync(path.join(dir, "package.json"));
    if (declaresAnyDependency(pkg, ["oxfmt", "@oxc-project/oxfmt"])) return true;
  }
  return false;
}

export async function hasOxfmtSvelteConfigAsync(cwd: string): Promise<boolean> {
  if (!(await hasNearestPackageJsonDependencyAsync(cwd, "svelte"))) return false;
  for (const dir of walkUpDirs(cwd)) {
    if ((await readJsonObjectAtAsync(path.join(dir, ".oxfmtrc.json")))?.svelte === true) {
      return true;
    }
    if (await fileContentMatchesAsync(path.join(dir, "oxfmt.toml"), OXFMT_SVELTE_TOML_TRUE)) {
      return true;
    }
  }
  return false;
}

export async function hasStylelintConfigAsync(cwd: string): Promise<boolean> {
  for (const dir of walkUpDirs(cwd)) {
    if (await anyFileExistsInAsync(dir, STYLELINT_CONFIGS)) return true;
    if ((await readPackageJsonRecordAsync(dir))?.stylelint) return true;
  }
  return false;
}

export async function hasSqlfluffConfigAsync(cwd: string): Promise<boolean> {
  return (
    (await hasSectionedConfigAsync(cwd, SQLFLUFF_CONFIGS, SQLFLUFF_CONFIG_SECTIONS)) ||
    (await hasDependencyMentionAsync(cwd, PYTHON_DEPENDENCY_FILES, "sqlfluff"))
  );
}

export async function hasRubocopConfigAsync(cwd: string): Promise<boolean> {
  for (const dir of walkUpDirs(cwd)) {
    if (await anyFileExistsInAsync(dir, RUBOCOP_CONFIGS)) return true;
    if (await fileIncludesAsync(path.join(dir, "Gemfile"), "rubocop")) return true;
  }
  return false;
}

export function hasMypyConfigAsync(cwd: string): Promise<boolean> {
  return hasSectionedConfigAsync(cwd, MYPY_CONFIGS, MYPY_CONFIG_SECTIONS);
}

export async function hasYamllintConfigAsync(cwd: string): Promise<boolean> {
  return (
    (await hasSectionedConfigAsync(cwd, YAMLLINT_CONFIGS, YAMLLINT_CONFIG_SECTIONS)) ||
    (await hasDependencyMentionAsync(cwd, PYTHON_DEPENDENCY_FILES, "yamllint"))
  );
}

async function hasNearestConfigAsync(cwd: string, names: readonly string[]): Promise<boolean> {
  return (await findNearestContainingAsync(cwd, names)) !== undefined;
}

export function hasMarkdownlintConfigAsync(cwd: string): Promise<boolean> {
  return hasNearestConfigAsync(cwd, MARKDOWNLINT_CONFIGS);
}

export async function hasPrettierConfigAsync(cwd: string): Promise<boolean> {
  for (const dir of walkUpDirs(cwd)) {
    if (await anyFileExistsInAsync(dir, PRETTIER_CONFIGS)) return true;
    const pkg = await readPackageJsonRecordAsync(dir);
    if (pkg && Object.hasOwn(pkg, "prettier")) return true;
  }
  return false;
}

export async function hasBlackConfigAsync(cwd: string): Promise<boolean> {
  for (const dir of walkUpDirs(cwd)) {
    if (await fileIncludesAsync(path.join(dir, "pyproject.toml"), "[tool.black]")) return true;
  }
  return hasDependencyMentionAsync(cwd, ["requirements.txt", "Pipfile"], "black");
}

export async function hasRuffConfigAsync(cwd: string): Promise<boolean> {
  for (const dir of walkUpDirs(cwd)) {
    if (await anyFileExistsInAsync(dir, RUFF_PROJECT_CONFIGS)) return true;
    if (await fileIncludesAsync(path.join(dir, "pyproject.toml"), "[tool.ruff]")) return true;
  }
  return false;
}

export async function markdownlintConfigArgsAsync(cwd: string): Promise<string[]> {
  return configArgsWithFallback(
    await hasMarkdownlintConfigAsync(cwd),
    ["--config"],
    "config/markdownlint/core.json",
  );
}

export async function ruffConfigArgsAsync(cwd: string): Promise<string[]> {
  return configArgsWithFallback(
    await hasRuffConfigAsync(cwd),
    ["--config"],
    "config/ruff/core.toml",
  );
}

export async function biomeConfigArgsAsync(cwd: string): Promise<string[]> {
  if (await getBiomeConfigPathAsync(cwd)) return [];
  return ["--config-path=" + resolvePackagePath(import.meta.url, "config/biome/core.jsonc")];
}

export function hasGolangciConfigAsync(cwd: string): Promise<boolean> {
  return hasNearestConfigAsync(cwd, GOLANGCI_CONFIGS);
}

export function hasTflintConfigAsync(startDir: string): Promise<boolean> {
  return hasNearestConfigAsync(startDir, [".tflint.hcl"]);
}

export function hasClangFormatConfigAsync(cwd: string): Promise<boolean> {
  return hasNearestConfigAsync(cwd, [".clang-format", "_clang-format"]);
}

export function hasPhpCsFixerConfigAsync(cwd: string): Promise<boolean> {
  return hasNearestConfigAsync(cwd, [".php-cs-fixer.php", ".php-cs-fixer.dist.php"]);
}

export function hasStyluaConfigAsync(cwd: string): Promise<boolean> {
  return hasNearestConfigAsync(cwd, ["stylua.toml", ".stylua.toml"]);
}

export function hasOcamlformatConfigAsync(cwd: string): Promise<boolean> {
  return hasNearestConfigAsync(cwd, [".ocamlformat"]);
}

export function hasGoogleJavaFormatConfigAsync(cwd: string): Promise<boolean> {
  return hasNearestConfigAsync(cwd, [".google-java-format", ".editorconfig"]);
}

export function hasCljfmtConfigAsync(cwd: string): Promise<boolean> {
  return hasNearestConfigAsync(cwd, [".cljfmt.edn", "cljfmt.edn", ".cljfmt"]);
}

export function hasCmakeFormatConfigAsync(cwd: string): Promise<boolean> {
  return hasNearestConfigAsync(cwd, [
    ".cmake-format",
    ".cmake-format.yaml",
    ".cmake-format.yml",
    ".cmake-format.json",
    ".cmake-format.py",
    "cmake-format.yaml",
    "cmake-format.yml",
  ]);
}

export async function findPSScriptAnalyzerConfigPathAsync(
  cwd: string,
): Promise<string | undefined> {
  for (const dir of walkUpDirs(cwd)) {
    const found = await firstExistingPath(
      PSSCRIPTANALYZER_SETTINGS_FILES.map((name) => path.join(dir, name)),
    );
    if (found) return found;
  }
  return undefined;
}

export async function hasPSScriptAnalyzerConfigAsync(cwd: string): Promise<boolean> {
  return (await findPSScriptAnalyzerConfigPathAsync(cwd)) !== undefined;
}

export function hasCsharpierConfigAsync(cwd: string): Promise<boolean> {
  return hasNearestConfigAsync(cwd, [
    ".csharpierrc",
    ".csharpierrc.json",
    ".csharpierrc.yaml",
    ".csharpierrc.yml",
  ]);
}

export function hasOrmoluConfigAsync(cwd: string): Promise<boolean> {
  return hasNearestConfigAsync(cwd, [".ormolu"]);
}

export function hasTaploConfigAsync(cwd: string): Promise<boolean> {
  return hasNearestConfigAsync(cwd, ["taplo.toml", ".taplo.toml"]);
}

export function hasTerraformConfigAsync(cwd: string): Promise<boolean> {
  return hasNearestConfigAsync(cwd, [".terraform.lock.hcl"]);
}

export function hasSwiftformatConfigAsync(cwd: string): Promise<boolean> {
  return hasNearestConfigAsync(cwd, [".swiftformat"]);
}

export function hasFantomasConfigAsync(cwd: string): Promise<boolean> {
  return hasNearestConfigAsync(cwd, [".fantomasignore", ".editorconfig"]);
}

export function hasMixFormatConfigAsync(cwd: string): Promise<boolean> {
  return hasNearestConfigAsync(cwd, [".formatter.exs"]);
}

export function hasPhpstanConfigAsync(cwd: string): Promise<boolean> {
  return hasNearestConfigAsync(cwd, PHPSTAN_CONFIGS);
}

export async function hasDetektConfigAsync(cwd: string): Promise<boolean> {
  for (const dir of walkUpDirs(cwd)) {
    if (await anyFileExistsInAsync(dir, DETEKT_CONFIGS)) return true;
  }
  return false;
}

async function readSpotlessKotlinConfigAsync(
  gradlePath: string,
): Promise<SpotlessKotlinConfigCacheEntry | undefined> {
  try {
    const { mtimeMs } = await stat(gradlePath);
    const cached = spotlessKotlinConfigCache.get(gradlePath);
    if (cached?.mtime === mtimeMs) return cached;
    return cacheSpotlessKotlinConfig(gradlePath, mtimeMs, await readFile(gradlePath, "utf-8"));
  } catch {
    return undefined;
  }
}

function spotlessFormatterOf(
  config: SpotlessKotlinConfigCacheEntry | undefined,
): SpotlessKotlinFormatter | undefined {
  if (config?.ktlintConfig) return "ktlint";
  if (config?.ktfmtConfig) return "ktfmt";
  return undefined;
}

export async function getSpotlessKotlinFormatterAsync(
  cwd: string,
): Promise<SpotlessKotlinFormatter | undefined> {
  for (const dir of walkUpDirs(cwd)) {
    for (const gradle of KOTLIN_GRADLE_FILES) {
      const gradlePath = path.join(dir, gradle);
      if (!(await pathExists(gradlePath))) continue;
      const formatter = spotlessFormatterOf(await readSpotlessKotlinConfigAsync(gradlePath));
      if (formatter) return formatter;
    }
  }
  return undefined;
}

export async function hasKtlintConfigAsync(cwd: string): Promise<boolean> {
  return (await getSpotlessKotlinFormatterAsync(cwd)) === "ktlint";
}

export async function hasKtfmtConfigAsync(cwd: string): Promise<boolean> {
  const spotlessFormatter = await getSpotlessKotlinFormatterAsync(cwd);
  if (spotlessFormatter) return spotlessFormatter === "ktfmt";
  for (const dir of walkUpDirs(cwd)) {
    if (await anyFileExistsInAsync(dir, KTFMT_CONFIG_FILES)) return true;
    const gradleMentionsKtfmt = await someBounded(KTFMT_GRADLE_FILES, (gradle) =>
      fileContentMatchesAsync(path.join(dir, gradle), KTFMT_GRADLE_REFERENCE),
    );
    if (gradleMentionsKtfmt) return true;
  }
  return false;
}

export async function hasJavaBuildDescriptorAsync(cwd: string): Promise<boolean> {
  for (const dir of walkUpDirs(cwd)) {
    if (await anyFileExistsInAsync(dir, JAVA_BUILD_DESCRIPTORS)) return true;
  }
  return false;
}

export async function findCompiledClassesDirAsync(cwd: string): Promise<string | undefined> {
  for (const dir of walkUpDirs(cwd)) {
    const found = await firstExistingPath(COMPILED_CLASSES_DIRS.map((rel) => path.join(dir, rel)));
    if (found) return found;
  }
  return undefined;
}

export async function hasStandardrbConfigAsync(cwd: string): Promise<boolean> {
  for (const dir of walkUpDirs(cwd)) {
    if (await fileIncludesAsync(path.join(dir, "Gemfile"), "standard")) return true;
  }
  return false;
}

export async function getRubocopCommandAsync(
  cwd: string,
): Promise<GetRubocopCommandResultContract> {
  if (await fileIncludesAsync(path.join(cwd, "Gemfile"), "rubocop")) {
    return { cmd: "bundle", args: ["exec", "rubocop"] };
  }
  return { cmd: "rubocop", args: [] };
}

export async function hasOxlintConfigAsync(cwd: string): Promise<boolean> {
  for await (const dir of walkUpDirsUntilPackageJsonAsync(cwd)) {
    if (await anyFileExistsInAsync(dir, OXLINT_CONFIGS)) return true;
  }
  return hasVitePlusConfigAsync(cwd);
}

export async function getJstsLintPolicyForCwdAsync(cwd: string): Promise<JstsLintPolicy> {
  return getJstsLintPolicy({
    hasEslintConfig: await hasEslintConfigAsync(cwd),
    hasOxlintConfig: await hasOxlintConfigAsync(cwd),
    hasBiomeConfig: await hasBiomeConfigAsync(cwd),
  });
}

async function loadLinterPolicyContext(
  filePath: string,
  cwd: string,
): Promise<LinterPolicyContext> {
  return {
    hasEslintConfig: await hasEslintConfigAsync(cwd),
    hasOxlintConfig: await hasOxlintConfigAsync(cwd),
    hasBiomeConfig: await hasBiomeConfigAsync(cwd),
    hasStylelintConfig: await hasStylelintConfigAsync(cwd),
    hasSqlfluffConfig: await hasSqlfluffConfigAsync(cwd),
    hasRubocopConfig: await hasRubocopConfigAsync(cwd),
    hasYamllintConfig: await hasYamllintConfigAsync(cwd),
    hasMarkdownlintConfig: await hasMarkdownlintConfigAsync(cwd),
    hasGolangciConfig: await hasGolangciConfigAsync(cwd),
    hasPhpstanConfig: await hasPhpstanConfigAsync(cwd),
    hasMypyConfig: await hasMypyConfigAsync(cwd),
    hasDetektConfig: await hasDetektConfigAsync(cwd),
    hasKtfmtConfig: await hasKtfmtConfigAsync(cwd),
    hasTflintConfig: await hasTflintConfigAsync(path.dirname(path.resolve(cwd, filePath))),
  };
}

export async function getLinterPolicyForCwdAsync(
  filePath: string,
  cwd: string,
): Promise<LinterPolicy | undefined> {
  return selectLinterPolicy(filePath, cwd, await loadLinterPolicyContext(filePath, cwd));
}
