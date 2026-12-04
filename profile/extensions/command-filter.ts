import {
  ExtensionRunner,
  type ExtensionAPI,
  type ExtensionContext,
  type ResolvedCommand,
} from "@earendil-works/pi-coding-agent";
import type { AutocompleteProvider, AutocompleteSuggestions } from "@earendil-works/pi-tui";

interface CommandListingPrototype {
  getRegisteredCommands: (this: ExtensionRunner) => ResolvedCommand[];
}

const COMMAND_FILTER_APPLIED = "__chocoPiCommandFilterApplied";

const HIDDEN_BUILTIN_COMMANDS = new Set(["scoped-models", "session"]);

function isExcludedCommand(command: ResolvedCommand): boolean {
  return (
    command.name === "llama" ||
    command.name === "apex-refresh" ||
    command.name === "codex" ||
    command.name.startsWith("synthetic:") ||
    command.name.startsWith("lens-")
  );
}

function isCommandSuggestion(suggestions: AutocompleteSuggestions): boolean {
  return suggestions.prefix.startsWith("/") && !suggestions.prefix.includes(" ");
}

function hideBuiltinCommands(current: AutocompleteProvider): AutocompleteProvider {
  const wrapped: AutocompleteProvider = {
    getSuggestions: async (lines, cursorLine, cursorCol, options) => {
      const suggestions = await current.getSuggestions(lines, cursorLine, cursorCol, options);
      if (!suggestions || !isCommandSuggestion(suggestions)) return suggestions;
      const items = suggestions.items.filter((item) => !HIDDEN_BUILTIN_COMMANDS.has(item.value));
      return items.length === 0 ? null : { ...suggestions, items };
    },
    applyCompletion: (lines, cursorLine, cursorCol, item, prefix) =>
      current.applyCompletion(lines, cursorLine, cursorCol, item, prefix),
  };
  if (current.triggerCharacters) wrapped.triggerCharacters = current.triggerCharacters;
  const shouldTriggerFileCompletion = current.shouldTriggerFileCompletion?.bind(current);
  if (shouldTriggerFileCompletion) {
    wrapped.shouldTriggerFileCompletion = (lines, cursorLine, cursorCol) =>
      shouldTriggerFileCompletion(lines, cursorLine, cursorCol);
  }
  return wrapped;
}

export default function commandFilter(pi: ExtensionAPI): void {
  pi.on("session_start", (_event, ctx: ExtensionContext) => {
    if (ctx.mode !== "tui") return;
    ctx.ui.addAutocompleteProvider(hideBuiltinCommands);
  });

  const prototype: CommandListingPrototype = ExtensionRunner.prototype;
  const applied: unknown = Object.getOwnPropertyDescriptor(
    prototype,
    COMMAND_FILTER_APPLIED,
  )?.value;
  if (applied) return;

  const getRegisteredCommands = prototype.getRegisteredCommands;

  prototype.getRegisteredCommands = function getFilteredCommands(): ResolvedCommand[] {
    return getRegisteredCommands.call(this).filter((command) => !isExcludedCommand(command));
  };
  Object.defineProperty(prototype, COMMAND_FILTER_APPLIED, {
    configurable: true,
    enumerable: true,
    writable: true,
    value: true,
  });
}
