import type { ToolLoadout } from "@earendil-works/pi-coding-agent";
import {
  BRIDGE_EXCLUDED_TOOLS,
  codeModeToolAccess,
  isBridgeableTool,
} from "./registered-tool-bridge.ts";
import type { CodeModeToolDefinition } from "./types.ts";

export interface ExecDirectCallSources {
  readonly hasUI: boolean;
  readonly cellTools: () => readonly CodeModeToolDefinition[];
}

export function execDirectCallError(
  toolName: string,
  loadout: ToolLoadout,
  sources: ExecDirectCallSources,
): string | undefined {
  if (loadout.declared.some((tool) => tool.name === toolName)) return undefined;
  if (!isReachableFromExec(toolName, loadout, sources)) return undefined;
  return `Tool ${toolName} is not available as a direct tool call: call it from an exec script, as \`await ${codeModeToolAccess(toolName)}(args)\``;
}

function isReachableFromExec(
  toolName: string,
  loadout: ToolLoadout,
  sources: ExecDirectCallSources,
): boolean {
  const callable = loadout.callable.some((tool) => tool.name === toolName);
  if (
    callable &&
    isBridgeableTool(toolName, loadout.getExposure(toolName), {
      hasUI: sources.hasUI,
      excludeEditWrite: true,
    })
  ) {
    return true;
  }
  const registered = loadout.registered.some((tool) => tool.name === toolName);
  if (registered && !BRIDGE_EXCLUDED_TOOLS.has(toolName)) return false;
  return sources
    .cellTools()
    .some(
      (tool) =>
        tool.name === toolName &&
        ("command" in tool || (tool.exposure !== "hidden" && tool.exposure !== "model-only")),
    );
}
