import { isFunctionValue, isNumberValue, isObjectValue, isStringValue } from "../boundary.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  buildCodeModeToolsPrompt,
  DEFAULT_INLINE_TOKEN_BUDGET,
  injectCodeModeToolsPrompt,
  type BuildCodeModeToolsPromptOptions,
} from "./custom-tool-prompt.ts";
import type { SharedCodeModeRuntime } from "./shared-runtime.ts";

/** Reads `codemode.mode` and `codemode.inlineBudget` from Pi settings with safe defaults. */
export function readCodemodePromptOptions(
  pi: ExtensionAPI,
): Required<BuildCodeModeToolsPromptOptions> {
  const settings =
    "getSettings" in pi && isFunctionValue(pi.getSettings) ? pi.getSettings() : undefined;
  const codemode =
    settings &&
    isObjectValue(settings) &&
    "codemode" in settings &&
    isObjectValue(settings.codemode)
      ? settings.codemode
      : undefined;
  const mode = codemode && codemode["mode"] === "only" ? "only" : "on";
  const rawBudget = codemode ? codemode["inlineBudget"] : undefined;
  const inlineBudget =
    isNumberValue(rawBudget) && Number.isFinite(rawBudget) && rawBudget >= 0
      ? rawBudget
      : DEFAULT_INLINE_TOKEN_BUDGET;
  return { mode, inlineBudget };
}

export function registerCodeModeEvents(pi: ExtensionAPI, runtime: SharedCodeModeRuntime): void {
  pi.on("session_start", (_event, ctx) => {
    runtime.resetPromptTools(ctx);
  });
  pi.on("model_select", (_event, ctx) => {
    runtime.resetPromptTools(ctx);
  });
  pi.on("before_agent_start", (event, ctx) => {
    const activeProviders = runtime.activeProviders(ctx);
    if (activeProviders.length === 0) return undefined;
    void runtime.prepare(ctx)?.catch(() => undefined);
    const documentationPath = activeProviders.find(
      (provider) => provider.documentationPath,
    )?.documentationPath;
    const promptTools = runtime.collectPromptTools(ctx);
    const promptOptions = readCodemodePromptOptions(pi);
    runtime.setPromptSection(
      buildCodeModeToolsPrompt(promptTools, documentationPath, event.systemPrompt, promptOptions),
    );
    const systemPrompt = injectCodeModeToolsPrompt(
      event.systemPrompt,
      promptTools,
      documentationPath,
      promptOptions,
    );
    return systemPrompt === event.systemPrompt ? undefined : { systemPrompt };
  });
  pi.on("tool_result", (event) => {
    if (
      (event.toolName === "exec" || event.toolName === "wait") &&
      event.details &&
      isObjectValue(event.details) &&
      "codeMode" in event.details &&
      event.details.codeMode === true &&
      "scriptError" in event.details &&
      isStringValue(event.details.scriptError)
    )
      return { isError: true };
    return undefined;
  });
}
