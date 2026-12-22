import { CustomEditor, type KeybindingsManager } from "@earendil-works/pi-coding-agent";
import type {
  AutocompleteItem,
  AutocompleteProvider,
  AutocompleteSuggestions,
  EditorOptions,
  EditorTheme,
  TUI,
} from "@earendil-works/pi-tui";
import { IgnoreAwareFileCache } from "./file-cache.ts";
import { rankFileMentions } from "./matcher.ts";

const FILE_MENTION_ITEM = Symbol.for("choco-pi.fuzzy-file-mention.item");
const MENTION_TRIGGER = "@";
const CJK_BREAK =
  /[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Hangul}\p{Script_Extensions=Bopomofo}]/u;
const COMPLETION_SEPARATOR = new RegExp(
  `(?:\\s|(?=\\p{Punctuation})${CJK_BREAK.source}|[，．：；！？（）［］｛｝“”‘’…—])`,
  "u",
);
const SINGLE_SEGMENT_ABSOLUTE_PATH = /^\/[^/]+$/u;

type FileMentionItem = AutocompleteItem & { [FILE_MENTION_ITEM]?: true };

type MentionContext = {
  prefix: string;
  query: string;
  quoted: boolean;
};

export type FuzzyMentionEditorOptions = {
  cwd: string;
  cache: IgnoreAwareFileCache;
  isCurrent: () => boolean;
  editorOptions?: EditorOptions;
};

export function extractFileMention(
  lines: readonly string[],
  cursorLine: number,
  cursorCol: number,
): MentionContext | undefined {
  const beforeCursor = (lines[cursorLine] ?? "").slice(0, cursorCol);
  const quoted = /(?:^|[\s([{])@"([^"\n]*)$/u.exec(beforeCursor);
  if (quoted) {
    const query = quoted[1] ?? "";
    return { prefix: `@"${query}`, query, quoted: true };
  }
  const match = /(?:^|[\s([{])@([^\s@]*)$/u.exec(beforeCursor);
  if (!match) return undefined;
  const query = match[1] ?? "";
  return { prefix: `@${query}`, query, quoted: false };
}
export function mentionValue(path: string, options: { quoted?: boolean } = {}): string {
  const text = path.startsWith("!") ? `./${path}` : path;
  const needsQuotes =
    options.quoted === true ||
    COMPLETION_SEPARATOR.test(text) ||
    SINGLE_SEGMENT_ABSOLUTE_PATH.test(text);
  return needsQuotes ? `${MENTION_TRIGGER}"${text}"` : `${MENTION_TRIGGER}${text}`;
}

function suggestionKeys(item: AutocompleteItem): string[] {
  const valueKey = `value:${item.value}`;
  if (item.trigger !== MENTION_TRIGGER || !item.value.startsWith(MENTION_TRIGGER))
    return [valueKey];
  const unquoted = item.value.slice(MENTION_TRIGGER.length).replace(/^"(.*)"$/u, "$1");
  return [valueKey, `file:${unquoted.startsWith("./") ? unquoted.slice(2) : unquoted}`];
}

export function applyFileMention(
  lines: readonly string[],
  cursorLine: number,
  cursorCol: number,
  value: string,
  prefix: string,
) {
  const nextLines = [...lines];
  const line = nextLines[cursorLine] ?? "";
  const start = Math.max(0, cursorCol - prefix.length);
  const afterCursor = line.slice(cursorCol);
  const closesOpenQuote =
    prefix.startsWith('@"') && value.endsWith('"') && afterCursor.startsWith('"');
  const insertion = `${value} `;
  const rest = closesOpenQuote ? afterCursor.slice(1) : afterCursor;
  nextLines[cursorLine] = `${line.slice(0, start)}${insertion}${rest}`;
  return { lines: nextLines, cursorLine, cursorCol: start + insertion.length };
}

export class FuzzyFileMentionProvider implements AutocompleteProvider {
  readonly triggerCharacters: string[];
  private readonly base: AutocompleteProvider;
  private readonly cache: IgnoreAwareFileCache;
  private readonly isCurrent: () => boolean;

  constructor(base: AutocompleteProvider, cache: IgnoreAwareFileCache, isCurrent: () => boolean) {
    this.base = base;
    this.cache = cache;
    this.isCurrent = isCurrent;
    this.triggerCharacters = [...new Set([...(base.triggerCharacters ?? []), "@"])];
  }

  async getSuggestions(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    options: { signal: AbortSignal; force?: boolean },
  ): Promise<AutocompleteSuggestions | null> {
    const currentBeforeLoad = this.isCurrent();
    const mention = extractFileMention(lines, cursorLine, cursorCol);
    if (!mention) return this.base.getSuggestions(lines, cursorLine, cursorCol, options);
    if (!currentBeforeLoad || options.signal.aborted) return null;

    let paths: readonly string[];
    try {
      paths = await this.cache.getFiles();
    } catch {
      return null;
    }
    if (!this.isCurrent() || options.signal.aborted) return null;

    const items: FileMentionItem[] = rankFileMentions(mention.query, paths).map(({ path }) => ({
      value: mentionValue(path, { quoted: mention.quoted }),
      label: path,
      trigger: MENTION_TRIGGER,
      [FILE_MENTION_ITEM]: true,
    }));
    const baseSuggestions = await this.base.getSuggestions(lines, cursorLine, cursorCol, options);
    if (!this.isCurrent() || options.signal.aborted) return null;
    if (baseSuggestions && baseSuggestions.items.length > 0) {
      const seen = new Set(baseSuggestions.items.flatMap(suggestionKeys));
      const merged = [
        ...baseSuggestions.items,
        ...items.filter((item) => !suggestionKeys(item).some((key) => seen.has(key))),
      ];
      return { prefix: baseSuggestions.prefix, items: merged };
    }
    return items.length > 0 ? { prefix: mention.prefix, items } : null;
  }

  applyCompletion(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    item: AutocompleteItem,
    prefix: string,
  ): { lines: string[]; cursorLine: number; cursorCol: number } {
    if (FILE_MENTION_ITEM in item && item[FILE_MENTION_ITEM]) {
      return applyFileMention(lines, cursorLine, cursorCol, item.value, prefix);
    }
    return this.base.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
  }

  shouldTriggerFileCompletion(lines: string[], cursorLine: number, cursorCol: number): boolean {
    if (extractFileMention(lines, cursorLine, cursorCol)) return false;
    return this.base.shouldTriggerFileCompletion?.(lines, cursorLine, cursorCol) ?? true;
  }
}

export class FuzzyMentionEditor extends CustomEditor {
  private readonly mentionOptions: FuzzyMentionEditorOptions;

  constructor(
    tui: TUI,
    theme: EditorTheme,
    keybindings: KeybindingsManager,
    mentionOptions: FuzzyMentionEditorOptions,
  ) {
    super(tui, theme, keybindings, mentionOptions.editorOptions);
    this.mentionOptions = mentionOptions;
  }

  override setAutocompleteProvider(provider: AutocompleteProvider): void {
    super.setAutocompleteProvider(
      new FuzzyFileMentionProvider(
        provider,
        this.mentionOptions.cache,
        this.mentionOptions.isCurrent,
      ),
    );
  }
}
