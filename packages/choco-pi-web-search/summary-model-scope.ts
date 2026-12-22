import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type JsonData, jsonObjectOf, parseJsonValue } from "@choco-pi/shared/json";
import { isStringValue, nonEmptyString } from "./value-guards.ts";

export type SummaryThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

interface SummarySettings {
  enabledModels?: JsonData;
}

export interface SummaryModelSelector {
  value: string;
  thinkingLevel?: SummaryThinkingLevel;
}

interface SummaryModelScopeContext {
  cwd: string;
  isProjectTrusted(): boolean;
}

export interface ModelLike {
  provider: string;
  id: string;
}

export const PREFERRED_SUMMARY_MODELS: readonly Readonly<ModelLike>[] = [
  { provider: "anthropic", id: "claude-haiku-5-5" },
  { provider: "openai", id: "gpt-6-luna" },
  { provider: "openai-codex", id: "gpt-6-luna" },
  { provider: "synthetic", id: "hf:deepseek-ai/DeepSeek-V4.1-Flash-1214" },
  { provider: "anthropic", id: "claude-haiku-4-5" },
  { provider: "openai", id: "gpt-5.6-luna" },
  { provider: "openai", id: "gpt-6.1-terra" },
  { provider: "openai-codex", id: "gpt-5.6-luna" },
  { provider: "openai-codex", id: "gpt-6.1-terra" },
  { provider: "google", id: "gemini-3.6-flash" },
  { provider: "openai", id: "gpt-5-mini" },
  { provider: "deepseek", id: "deepseek-v4-flash" },
];

export interface ModelRegistryLike<T extends ModelLike = ModelLike> {
  find(provider: string, id: string): T | undefined;
  getAvailable(): readonly T[];
}

export function findModelWithProviderRouting<T extends ModelLike>(
  registry: ModelRegistryLike<T>,
  provider: string,
  id: string,
): T | undefined {
  const available = registry.getAvailable();
  const direct = available.find((model) => model.provider === provider && model.id === id);
  if (direct) return direct;

  const routedId = `${provider}/${id}`;
  const routed = available.find((model) => model.id === routedId);
  return routed ?? registry.find(provider, id);
}

function getAgentDir(): string {
  return nonEmptyString(process.env.PI_CODING_AGENT_DIR) ?? join(homedir(), ".pi", "agent");
}

function parseSettings(value: JsonData): SummarySettings {
  const settings = jsonObjectOf(value);
  if (!settings) throw new Error("settings must contain a JSON object");
  return Object.hasOwn(settings, "enabledModels") ? { enabledModels: settings.enabledModels } : {};
}

function readSettings(path: string): SummarySettings {
  if (!existsSync(path)) return {};
  const raw = readFileSync(path, "utf8");
  try {
    return parseSettings(parseJsonValue(raw));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to parse ${path}: ${message}`);
  }
}

export function loadEnabledModelPatterns(ctx: SummaryModelScopeContext): string[] | null {
  const globalSettings = readSettings(join(getAgentDir(), "settings.json"));
  const projectSettings = ctx.isProjectTrusted()
    ? readSettings(join(ctx.cwd, ".pi", "settings.json"))
    : {};
  const value = Object.hasOwn(projectSettings, "enabledModels")
    ? projectSettings.enabledModels
    : globalSettings.enabledModels;
  if (value === undefined) return null;
  if (!Array.isArray(value)) throw new Error("enabledModels must be an array");
  return value
    .filter(isStringValue)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function summaryModelValue(model: ModelLike): string {
  return `${model.provider}/${model.id}`;
}

function isSummaryThinkingLevel(value: string): value is SummaryThinkingLevel {
  switch (value) {
    case "off":
    case "minimal":
    case "low":
    case "medium":
    case "high":
    case "xhigh":
    case "max":
      return true;
    default:
      return false;
  }
}

export function splitThinkingSuffix(value: string): SummaryModelSelector {
  const index = value.lastIndexOf(":");
  if (index < 0) return { value };
  const suffix = value.slice(index + 1);
  return isSummaryThinkingLevel(suffix)
    ? { value: value.slice(0, index), thinkingLevel: suffix }
    : { value };
}

function stripThinkingSuffix(pattern: string): string {
  return splitThinkingSuffix(pattern).value;
}

function globToRegExp(pattern: string): RegExp {
  let source = "^";
  for (const char of pattern) {
    if (char === "*") {
      source += ".*";
    } else if (char === "?") {
      source += ".";
    } else {
      source += char.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
    }
  }
  return new RegExp(`${source}$`, "i");
}

export function modelMatchesEnabledPatterns(model: ModelLike, patterns: string[] | null): boolean {
  if (patterns === null) return true;
  const value = summaryModelValue(model).toLowerCase();
  const id = model.id.toLowerCase();
  for (const rawPattern of patterns) {
    const pattern = stripThinkingSuffix(rawPattern.trim()).toLowerCase();
    if (!pattern) continue;
    if (pattern.includes("*") || pattern.includes("?")) {
      const regex = globToRegExp(pattern);
      if (regex.test(value) || regex.test(id)) return true;
      continue;
    }
    if (pattern === value || pattern === id) return true;
  }
  return false;
}
