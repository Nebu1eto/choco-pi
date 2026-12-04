import {
  CombinedAutocompleteProvider,
  Editor,
  fuzzyFilter,
  type AutocompleteItem,
  type AutocompleteSuggestions,
} from "@earendil-works/pi-tui";
import { arr, compile, num, obj, str } from "@earendil-works/pi-schema";
import { readGlobalSlot } from "@choco-pi/shared/symbols";
import {
  isFunction,
  isRuntimeRecord,
  isRuntimeArray,
  isString,
  type RuntimeValue,
} from "./runtime-values.ts";

export const AUTOCOMPLETE_ANYWHERE_BRIDGE = Symbol.for("choco-pi.autocomplete-anywhere-bridge");

export const SLASH_COMPLETION_ITEM = Symbol.for("choco-pi.slash-completion-item");

export interface AutocompleteCursorState {
  lines: string[];
  cursorLine: number;
  cursorCol: number;
}

const isCursorState = compile(
  obj({ lines: arr(str()), cursorLine: num(), cursorCol: num() }, { open: true }),
).check;

type StartOfMessageProbe = (this: Editor) => boolean;

type SlashCommandContextProbe = (this: Editor, textBeforeCursor: string) => boolean;

type GetSuggestions = (
  this: CombinedAutocompleteProvider,
  lines: string[],
  cursorLine: number,
  cursorCol: number,
  options: { signal: AbortSignal; force?: boolean },
) => Promise<AutocompleteSuggestions | null>;

type ApplyCompletion = (
  this: CombinedAutocompleteProvider,
  lines: string[],
  cursorLine: number,
  cursorCol: number,
  item: AutocompleteItem,
  prefix: string,
) => { lines: string[]; cursorLine: number; cursorCol: number };

interface AutocompleteAnywhereBehavior {
  isAtStartOfMessage: (host: Editor) => boolean;
  isInSlashCommandContext: (host: Editor, textBeforeCursor: string) => boolean;
  getSuggestions: GetSuggestions;
  applyCompletion: ApplyCompletion;
}

interface AutocompleteOriginals {
  originalIsAtStartOfMessage: StartOfMessageProbe;
  originalIsInSlashCommandContext: SlashCommandContextProbe;
  originalGetSuggestions: GetSuggestions;
  originalApplyCompletion: ApplyCompletion;
}

interface AutocompleteAnywhereBridge extends AutocompleteOriginals {
  behavior: AutocompleteAnywhereBehavior;
}

function isAutocompleteAnywhereBridge(value: RuntimeValue): value is AutocompleteAnywhereBridge {
  return (
    isRuntimeRecord(value) &&
    isFunction(value.originalIsAtStartOfMessage) &&
    isFunction(value.originalIsInSlashCommandContext) &&
    isFunction(value.originalGetSuggestions) &&
    isFunction(value.originalApplyCompletion)
  );
}

function readBridge(): AutocompleteAnywhereBridge | undefined {
  const candidate = readGlobalSlot(AUTOCOMPLETE_ANYWHERE_BRIDGE);
  return isAutocompleteAnywhereBridge(candidate) ? candidate : undefined;
}

function isStartOfMessageProbe(value: RuntimeValue): value is StartOfMessageProbe {
  return isFunction(value);
}

function isSlashCommandContextProbe(value: RuntimeValue): value is SlashCommandContextProbe {
  return isFunction(value);
}

function isGetSuggestions(value: RuntimeValue): value is GetSuggestions {
  return isFunction(value);
}

function isApplyCompletion(value: RuntimeValue): value is ApplyCompletion {
  return isFunction(value);
}

type PropertyOwner = Editor | CombinedAutocompleteProvider | AutocompleteItem;

function ownValue(owner: PropertyOwner, key: PropertyKey): RuntimeValue {
  const value: unknown = Object.getOwnPropertyDescriptor(owner, key)?.value;
  return value;
}

function cursorStateOf(host: Editor): AutocompleteCursorState | undefined {
  const state = ownValue(host, "state");
  return isCursorState(state) ? state : undefined;
}

function providerCommands(host: CombinedAutocompleteProvider): RuntimeValue[] {
  const commands = ownValue(host, "commands");
  return isRuntimeArray(commands) ? commands : [];
}

export function slashTokenBeforeCursor(lineBeforeCursor: string): string | undefined {
  return /(?:^|[ \t])(\/[^ \t]*)$/.exec(lineBeforeCursor)?.[1];
}

export function isAutocompleteSuppressedContext(state: AutocompleteCursorState): boolean {
  const fencePattern = /^\s{0,3}(`{3,}|~{3,})/;
  let insideFence = false;
  for (let line = 0; line < state.cursorLine; line++) {
    if (fencePattern.test(state.lines[line] ?? "")) insideFence = !insideFence;
  }
  if (insideFence) return true;

  const beforeCursor = (state.lines[state.cursorLine] ?? "").slice(0, state.cursorCol);
  if (fencePattern.test(beforeCursor)) return true;
  if (/^\s*>/.test(beforeCursor)) return true;
  return (beforeCursor.match(/`/g)?.length ?? 0) % 2 === 1;
}

function commandItems(
  host: CombinedAutocompleteProvider,
): Array<AutocompleteItem & { name: string }> {
  return providerCommands(host).flatMap((record) => {
    if (!isRuntimeRecord(record)) return [];
    let name: string | undefined;
    if (isString(record.name)) name = record.name;
    else if (isString(record.value)) name = record.value;
    if (name === undefined) return [];
    const hint =
      isString(record.argumentHint) && record.argumentHint ? record.argumentHint : undefined;
    const description = isString(record.description) ? record.description : "";
    let fullDescription = description;
    if (hint) fullDescription = description ? `${hint} — ${description}` : hint;
    return [
      {
        name,
        value: name,
        label: name,
        ...(fullDescription && { description: fullDescription }),
      },
    ];
  });
}

function markedCommandItem(item: AutocompleteItem): AutocompleteItem {
  Object.defineProperty(item, SLASH_COMPLETION_ITEM, { value: true });
  return item;
}

function isMarkedCommandItem(item: AutocompleteItem): boolean {
  return ownValue(item, SLASH_COMPLETION_ITEM) === true;
}

function createBehavior(bridge: AutocompleteOriginals): AutocompleteAnywhereBehavior {
  return {
    isAtStartOfMessage(host): boolean {
      const state = cursorStateOf(host);
      if (state === undefined || isAutocompleteSuppressedContext(state)) return false;
      const line = state.lines[state.cursorLine] ?? "";
      return slashTokenBeforeCursor(line.slice(0, state.cursorCol)) === "/";
    },
    isInSlashCommandContext(host, textBeforeCursor): boolean {
      const state = cursorStateOf(host);
      return (
        state !== undefined &&
        !isAutocompleteSuppressedContext(state) &&
        slashTokenBeforeCursor(textBeforeCursor) !== undefined
      );
    },
    getSuggestions(lines, cursorLine, cursorCol, options) {
      const state = { lines, cursorLine, cursorCol };
      if (isAutocompleteSuppressedContext(state)) return Promise.resolve(null);

      const currentLine = lines[cursorLine] ?? "";
      const token = slashTokenBeforeCursor(currentLine.slice(0, cursorCol));
      if (!options.force && token !== undefined) {
        const filtered = fuzzyFilter(commandItems(this), token.slice(1), (item) => item.name).map(
          ({ name: _name, ...item }) => markedCommandItem(item),
        );
        if (filtered.length > 0) return Promise.resolve({ items: filtered, prefix: token });
      }
      return bridge.originalGetSuggestions.call(this, lines, cursorLine, cursorCol, options);
    },
    applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
      if (!isMarkedCommandItem(item)) {
        return bridge.originalApplyCompletion.call(
          this,
          lines,
          cursorLine,
          cursorCol,
          item,
          prefix,
        );
      }
      const currentLine = lines[cursorLine] ?? "";
      const beforePrefix = currentLine.slice(0, cursorCol - prefix.length);
      const afterCursor = currentLine.slice(cursorCol);
      const newLines = [...lines];
      newLines[cursorLine] = `${beforePrefix}/${item.value} ${afterCursor}`;
      return {
        lines: newLines,
        cursorLine,
        cursorCol: beforePrefix.length + item.value.length + 2,
      };
    },
  };
}

function readOriginals(): AutocompleteOriginals | undefined {
  const originalIsAtStartOfMessage = ownValue(Editor.prototype, "isAtStartOfMessage");
  const originalIsInSlashCommandContext = ownValue(Editor.prototype, "isInSlashCommandContext");
  const originalGetSuggestions = ownValue(CombinedAutocompleteProvider.prototype, "getSuggestions");
  const originalApplyCompletion = ownValue(
    CombinedAutocompleteProvider.prototype,
    "applyCompletion",
  );
  if (
    !isStartOfMessageProbe(originalIsAtStartOfMessage) ||
    !isSlashCommandContextProbe(originalIsInSlashCommandContext) ||
    !isGetSuggestions(originalGetSuggestions) ||
    !isApplyCompletion(originalApplyCompletion)
  ) {
    return undefined;
  }
  return {
    originalIsAtStartOfMessage,
    originalIsInSlashCommandContext,
    originalGetSuggestions,
    originalApplyCompletion,
  };
}

function patchEditorPrototype(bridge: AutocompleteAnywhereBridge): void {
  const patchedIsAtStartOfMessage: StartOfMessageProbe = function patchedIsAtStartOfMessage() {
    return bridge.originalIsAtStartOfMessage.call(this) || bridge.behavior.isAtStartOfMessage(this);
  };
  const patchedIsInSlashCommandContext: SlashCommandContextProbe =
    function patchedIsInSlashCommandContext(textBeforeCursor) {
      return (
        bridge.originalIsInSlashCommandContext.call(this, textBeforeCursor) ||
        bridge.behavior.isInSlashCommandContext(this, textBeforeCursor)
      );
    };
  Object.defineProperty(Editor.prototype, "isAtStartOfMessage", {
    value: patchedIsAtStartOfMessage,
  });
  Object.defineProperty(Editor.prototype, "isInSlashCommandContext", {
    value: patchedIsInSlashCommandContext,
  });
}

export function installAutocompleteAnywhere(): void {
  const existing = readBridge();
  if (existing) {
    existing.behavior = createBehavior(existing);
    return;
  }

  const originals = readOriginals();
  if (originals === undefined) return;
  const bridge: AutocompleteAnywhereBridge = { ...originals, behavior: createBehavior(originals) };
  Object.defineProperty(globalThis, AUTOCOMPLETE_ANYWHERE_BRIDGE, {
    configurable: true,
    writable: true,
    value: bridge,
  });

  patchEditorPrototype(bridge);
  patchProviderPrototype(bridge);
}

function patchProviderPrototype(bridge: AutocompleteAnywhereBridge): void {
  const providerPrototype = CombinedAutocompleteProvider.prototype;
  providerPrototype.getSuggestions = function patchedGetSuggestions(
    this: CombinedAutocompleteProvider,
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    options: { signal: AbortSignal; force?: boolean },
  ): Promise<AutocompleteSuggestions | null> {
    return bridge.behavior.getSuggestions.call(this, lines, cursorLine, cursorCol, options);
  };
  providerPrototype.applyCompletion = function patchedApplyCompletion(
    this: CombinedAutocompleteProvider,
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    item: AutocompleteItem,
    prefix: string,
  ): { lines: string[]; cursorLine: number; cursorCol: number } {
    return bridge.behavior.applyCompletion.call(this, lines, cursorLine, cursorCol, item, prefix);
  };
}
