import type { DiffSource } from "../../lib/changes/git/model.ts";
import type { DiffPaneWrap } from "../../lib/agent-preferences.ts";

export type DiffCommand =
  | { kind: "toggle" | "open" | "close" | "focus" | "refresh" }
  | { kind: "width"; width: number }
  | { kind: "wrap"; mode: DiffPaneWrap | undefined }
  | { kind: "source"; source: DiffSource }
  | { kind: "source-turn"; turn: number | undefined }
  | { kind: "source-branch"; base: string | undefined }
  | { kind: "auto"; enabled: boolean | undefined }
  | { kind: "notes"; action: "send" | "clear" }
  | { kind: "review" }
  | { kind: "invalid"; message: string };

export const DIFF_USAGE =
  "Usage: /diff [open | close | focus | width <columns> | wrap ellipsis | wrap soft-wrap | refresh | source session | source uncommitted | source turn [<n>] | source branch [<base>] | auto on | auto off | notes send | notes clear | review]";

const SOURCE_USAGE = "Usage: /diff source session | uncommitted | turn [<n>] | branch [<base>]";

export const FALLBACK_BRANCH_BASE = "main";

export const DIFF_SUBCOMMANDS = [
  { value: "open", description: "Open the diff pane on this session's changes" },
  { value: "close", description: "Close the diff pane" },
  { value: "focus", description: "Move keyboard focus into the pane" },
  { value: "width", description: "Set the pane width in columns" },
  { value: "wrap ellipsis", description: "Truncate overflowing lines in the diff pane with …" },
  { value: "wrap soft-wrap", description: "Soft-wrap overflowing lines onto the next row" },
  { value: "refresh", description: "Re-read the working tree now" },
  { value: "source session", description: "Changes made since this session began (default)" },
  { value: "source uncommitted", description: "Compare HEAD with the working tree" },
  { value: "source turn", description: "Compare the working tree with a turn's checkpoint" },
  { value: "source branch", description: "Compare the merge base with a branch" },
  { value: "auto on", description: "Open the pane by itself when the agent changes code" },
  { value: "auto off", description: "Never open the pane by itself" },
  {
    value: "notes send",
    description: "Put all notes into the editor as one message and clear them",
  },
  { value: "notes clear", description: "Remove all notes" },
  { value: "review", description: "Put an agent review instruction into the editor" },
] as const;

type VerbParser = (rest: readonly string[]) => DiffCommand;

function bareVerb(kind: "open" | "close" | "focus" | "refresh" | "review"): VerbParser {
  return (rest) => (rest.length === 0 ? { kind } : { kind: "invalid", message: DIFF_USAGE });
}

function parseWidth(rest: readonly string[]): DiffCommand {
  const value = rest.length === 1 ? Number(rest[0]) : Number.NaN;
  if (!Number.isInteger(value) || value <= 0) {
    return { kind: "invalid", message: "Usage: /diff width <columns>" };
  }
  return { kind: "width", width: value };
}

function parseWrap(rest: readonly string[]): DiffCommand {
  const [mode, ...extra] = rest;
  if (extra.length === 0 && (mode === undefined || mode === "ellipsis" || mode === "soft-wrap")) {
    return { kind: "wrap", mode };
  }
  return { kind: "invalid", message: "Usage: /diff wrap ellipsis | wrap soft-wrap" };
}

function parseSourceTurn(base: string | undefined): DiffCommand {
  if (base === undefined) return { kind: "source-turn", turn: undefined };
  const turn = Number(base);
  if (Number.isInteger(turn) && turn > 0 && /^\d+$/u.test(base)) {
    return { kind: "source-turn", turn };
  }
  return { kind: "invalid", message: "Usage: /diff source turn [<n>] (n is a turn number)" };
}

function parseSource(rest: readonly string[]): DiffCommand {
  const [kind, base, ...extra] = rest;
  if ((kind === "session" || kind === "uncommitted") && base === undefined) {
    return { kind: "source", source: { kind } };
  }
  if (extra.length > 0) return { kind: "invalid", message: SOURCE_USAGE };
  if (kind === "turn") return parseSourceTurn(base);
  if (kind === "branch") return { kind: "source-branch", base };
  return { kind: "invalid", message: SOURCE_USAGE };
}

function parseAuto(rest: readonly string[]): DiffCommand {
  const [setting, ...extra] = rest;
  if (extra.length === 0 && (setting === undefined || setting === "on" || setting === "off")) {
    return { kind: "auto", enabled: setting === undefined ? undefined : setting === "on" };
  }
  return { kind: "invalid", message: "Usage: /diff auto on | auto off" };
}

function parseNotes(rest: readonly string[]): DiffCommand {
  const [action, ...extra] = rest;
  if ((action === "send" || action === "clear") && extra.length === 0) {
    return { kind: "notes", action };
  }
  return { kind: "invalid", message: "Usage: /diff notes send | notes clear" };
}

const VERB_PARSERS: ReadonlyMap<string, VerbParser> = new Map<string, VerbParser>([
  ["open", bareVerb("open")],
  ["close", bareVerb("close")],
  ["focus", bareVerb("focus")],
  ["refresh", bareVerb("refresh")],
  ["review", bareVerb("review")],
  ["width", parseWidth],
  ["wrap", parseWrap],
  ["source", parseSource],
  ["auto", parseAuto],
  ["notes", parseNotes],
]);

export function parseDiffCommand(args: string): DiffCommand {
  const words = args
    .trim()
    .split(/\s+/u)
    .filter((word) => word.length > 0);
  const [verb, ...rest] = words;
  if (verb === undefined) return { kind: "toggle" };
  const parse = VERB_PARSERS.get(verb);
  return parse ? parse(rest) : { kind: "invalid", message: DIFF_USAGE };
}
