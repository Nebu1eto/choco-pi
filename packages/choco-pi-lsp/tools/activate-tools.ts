import { settleAsync } from "./shared.ts";
import type { ProtocolDictionary } from "./runtime-values.ts";
import type { RuntimeValue } from "./runtime-values.ts";
import { isRuntimeFunction, isRuntimeObject, isRuntimeString } from "./runtime-values.ts";

import { arr, obj, oneOf } from "@earendil-works/pi-schema";
import { hostParams } from "./schema-bridge.ts";

const PREFIX_LOCK_SYMBOL = Symbol.for("choco-pi.prefix.locked");

function isPrefixLocked(): boolean {
  const prefixLock: unknown = Object.getOwnPropertyDescriptor(
    globalThis,
    PREFIX_LOCK_SYMBOL,
  )?.value;
  if (!isRuntimeObject(prefixLock) || prefixLock === null) return false;
  const isLocked: unknown = Object.getOwnPropertyDescriptor(prefixLock, "isLocked")?.value;
  return isRuntimeFunction(isLocked) && isLocked() === true;
}

export interface ActivatableToolInfo {
  name: string;
  summary: string;
}

export type ActiveToolsHost = {
  getActiveTools?: () => string[];
  setActiveTools?: (names: string[]) => void;
};

export interface ActivateToolsOptions {
  deferredToolSupport?: (ctx: RuntimeValue) => boolean;
  onActivated?: (names: string[]) => void;
  onMutation?: (mutation: {
    addedCount: number;
    removedCount: number;
    reason: "lazy_activation";
    deferralApplies: boolean;
  }) => void;
}

interface ActivationResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
  details: { matches: string[]; added: string[] };
}

function textResult(text: string, details: ActivationResult["details"]): ActivationResult {
  return { content: [{ type: "text", text }], details };
}

function noValidToolsResult(lazyNames: string[]): ActivationResult {
  return {
    content: [
      { type: "text", text: `No valid tool names given. Available: ${lazyNames.join(", ")}` },
    ],
    isError: true,
    details: { matches: [], added: [] },
  };
}

function requestedToolNames(params: ProtocolDictionary, lazyNameSet: Set<string>): string[] {
  const tools = params.tools;
  if (!Array.isArray(tools)) return [];
  return tools.filter((t): t is string => isRuntimeString(t) && lazyNameSet.has(t));
}

function lockedPrefixResult(
  lazyTools: ActivatableToolInfo[],
  requested: string[],
): ActivationResult {
  const entries = requested
    .map((name) => {
      const summary = lazyTools.find((tool) => tool.name === name)?.summary ?? "";
      return `- ${name}: ${summary}\n  Call: await tools.${name}({ ...args })`;
    })
    .join("\n");
  return textResult(`The provider tool list is locked. Call through exec instead:\n${entries}`, {
    matches: requested,
    added: [],
  });
}

function activateTools(
  pi: ActiveToolsHost,
  options: ActivateToolsOptions,
  requested: string[],
  ctx: RuntimeValue,
): ActivationResult {
  options.onActivated?.(requested);

  const active = pi.getActiveTools?.() ?? [];
  const activeSet = new Set(active);
  const added = requested.filter((name) => !activeSet.has(name));
  const merged = [...new Set([...active, ...added])];
  if (added.length > 0 && pi.setActiveTools) {
    pi.setActiveTools(merged);
    options.onMutation?.({
      addedCount: added.length,
      removedCount: 0,
      reason: "lazy_activation",
      deferralApplies: options.deferredToolSupport?.(ctx) ?? false,
    });
  }

  return textResult(`Activated: ${requested.join(", ")}. Available starting next turn.`, {
    matches: requested,
    added,
  });
}

function activationDescription(lazyTools: ActivatableToolInfo[]): string {
  const catalog = lazyTools.map((t) => `${t.name} — ${t.summary}`).join("\n");
  return (
    "Activate one or more situational choco-pi-lsp tools that stay registered but inactive by default, so the default tool list stays lean. " +
    "Call this ONCE with the tools you need before using them — they become callable starting the NEXT turn. " +
    `Available:\n${catalog}`
  );
}

function activationParameters(lazyNames: string[]) {
  return hostParams(
    obj(
      {
        tools: arr(oneOf(lazyNames), {
          minItems: 1,
          description:
            "Names of situational tools to activate (see this tool's description for the catalog).",
        }),
      },
      { open: true },
    ),
  );
}

export function createActivateToolsTool(
  pi: ActiveToolsHost,
  lazyTools: ActivatableToolInfo[],
  options: ActivateToolsOptions = {},
) {
  const lazyNames = lazyTools.map((t) => t.name);
  const lazyNameSet = new Set(lazyNames);

  return {
    name: "lsp_activate_tools" as const,
    label: "Activate choco-pi-lsp tools",
    description: activationDescription(lazyTools),
    promptSnippet: "Activate situational ast-grep / lsp_navigation tools before using them",
    parameters: activationParameters(lazyNames),
    execute(
      _toolCallId: string,
      params: ProtocolDictionary,
      _signal: AbortSignal | undefined,
      _onUpdate: RuntimeValue,
      ctx?: RuntimeValue,
    ) {
      return settleAsync(() => {
        const requested = requestedToolNames(params, lazyNameSet);
        if (requested.length === 0) return noValidToolsResult(lazyNames);
        if (isPrefixLocked()) return lockedPrefixResult(lazyTools, requested);
        return activateTools(pi, options, requested, ctx);
      });
    },
  };
}
