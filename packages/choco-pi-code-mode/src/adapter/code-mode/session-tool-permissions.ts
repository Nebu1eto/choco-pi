interface NamedTool {
  name: string;
}

export interface SessionToolSource {
  getActiveTools(): string[];
  getAllTools(): NamedTool[];
}

export function activeRegisteredSessionToolNames(
  source: SessionToolSource,
  preAdapterToolNames?: readonly string[] | undefined,
): ReadonlySet<string> {
  const registeredNames = new Set(source.getAllTools().map((tool) => tool.name));
  const selectedNames = preAdapterToolNames ?? source.getActiveTools();
  return new Set(selectedNames.filter((name) => registeredNames.has(name)));
}

export function codeModeExecutionKindForPermissions(
  requested: "code" | "notebook",
  activeToolNames: ReadonlySet<string>,
): "code" | "notebook" {
  if (requested !== "notebook") return requested;
  const canMutateFiles = activeToolNames.has("edit") || activeToolNames.has("write");
  const canRunShellCommands = activeToolNames.has("bash") || activeToolNames.has("powershell");
  if (canMutateFiles || canRunShellCommands) return "notebook";
  return "code";
}

export function scopeCodeModeToolsToSessionPermissions<Tool extends NamedTool>(
  tools: readonly Tool[],
  activeToolNames: ReadonlySet<string>,
): Tool[] {
  const canMutateFiles = activeToolNames.has("edit") || activeToolNames.has("write");
  const canRunShellCommands = activeToolNames.has("bash") || activeToolNames.has("powershell");
  return tools.filter((tool) => {
    if (tool.name === "apply_patch" || tool.name === "edit" || tool.name === "write") {
      return canMutateFiles;
    }
    if (
      tool.name === "exec_command" ||
      tool.name === "write_stdin" ||
      tool.name === "bash" ||
      tool.name === "powershell"
    ) {
      return canRunShellCommands;
    }
    return true;
  });
}
