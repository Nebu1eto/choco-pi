import { isAbsolute } from "node:path";
import type { ToolCallContent, ToolCallLocation } from "@agentclientprotocol/sdk/unstable";
import {
  arr,
  compile,
  int,
  nullable,
  num,
  obj,
  oneOf,
  opt,
  type Static,
  str,
} from "@earendil-works/pi-schema";
import { parseJsonLine } from "../boundary.ts";

export const NATIVE_DIFF_ENV = "CHOCO_PI_ACP_NATIVE_DIFF";
export const NATIVE_DIFF_NOTIFY_PREFIX = "choco-pi-native-diff/v1\n";
export const NATIVE_DIFF_MAX_FILES = 30;
export const NATIVE_DIFF_MAX_TEXT_BYTES = 1024 * 1024;
const MAX_SKIPPED = 200;
const MAX_LABEL_LENGTH = 1_000;

const FILE_STATUSES = [
  "modified",
  "added",
  "deleted",
  "renamed",
  "copied",
  "untracked",
  "conflicted",
  "type-changed",
] as const;
export type NativeDiffFileStatus = (typeof FILE_STATUSES)[number];

export type NativeDiffFile = {
  path: string;
  displayPath: string;
  oldPath?: string;
  oldDisplayPath?: string;
  oldText: string | null;
  newText: string;
  status?: NativeDiffFileStatus;
  additions?: number | null;
  deletions?: number | null;
};

export type NativeDiffSkip = { path: string; reason: string };

export type NativeDiffPresentation = {
  title: string;
  files: NativeDiffFile[];
  skipped: NativeDiffSkip[];
  omitted: number;
};

const SENSITIVE_NAMES: readonly RegExp[] = [
  /^\.env$/u,
  /^\.env\..+$/u,
  /\.pem$/u,
  /\.key$/u,
  /\.p12$/u,
  /\.pfx$/u,
  /^id_rsa/u,
  /^id_ed25519/u,
  /\.keystore$/u,
  /^auth\.json$/u,
  /^\.npmrc$/u,
  /^\.netrc$/u,
];

export function isSensitiveDiffPath(path: string): boolean {
  const lower = path.toLowerCase().replaceAll("\\", "/");
  if (lower.includes("secret") || lower.includes("credential")) return true;
  const name = lower.split("/").at(-1) ?? lower;
  return SENSITIVE_NAMES.some((pattern) => pattern.test(name));
}

function label(value: string): string {
  return value.length > MAX_LABEL_LENGTH ? `${value.slice(0, MAX_LABEL_LENGTH - 1)}…` : value;
}

const LineCountSchema = opt(nullable(int({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })));

const NativeDiffFileSchema = obj(
  {
    path: str(),
    displayPath: str(),
    oldPath: opt(str()),
    oldText: nullable(str()),
    newText: str(),
    status: opt(oneOf(FILE_STATUSES)),
    additions: LineCountSchema,
    deletions: LineCountSchema,
  },
  { open: true },
);

const NativeDiffSkipSchema = obj({ path: str(), reason: str() }, { open: true });

const NativeDiffEnvelopeSchema = obj(
  {
    title: str(),
    files: arr(NativeDiffFileSchema),
    skipped: arr(NativeDiffSkipSchema),
    omitted: num({ minimum: 0, maximum: Number.MAX_VALUE }),
  },
  { open: true },
);

const isNativeDiffEnvelope = compile(NativeDiffEnvelopeSchema).check;

type NativeDiffEnvelope = Static<typeof NativeDiffEnvelopeSchema>;
type NativeDiffFileWire = Static<typeof NativeDiffFileSchema>;

function decodeFile(wire: NativeDiffFileWire): NativeDiffFile | undefined {
  if (!isAbsolute(wire.path)) return undefined;
  const file: NativeDiffFile = {
    path: wire.path,
    displayPath: wire.displayPath,
    oldText: wire.oldText,
    newText: wire.newText,
  };
  if (wire.status !== undefined) file.status = wire.status;
  if (wire.oldPath !== undefined) {
    const moved = file.status === "renamed" || file.status === "copied";
    if (!moved || !isAbsolute(wire.oldPath)) return undefined;
    file.oldPath = wire.oldPath;
  }
  if (wire.additions !== undefined) file.additions = wire.additions;
  if (wire.deletions !== undefined) file.deletions = wire.deletions;
  return file;
}

type ShortName = { name: string; root: string };

type FileNames = { name: string; oldName?: string; label: string };

function shortName(absolute: string, hint: string): ShortName {
  const tail = hint.startsWith("/") ? "" : hint;
  if (tail !== "" && absolute.endsWith(`/${tail}`)) {
    return { name: tail, root: absolute.slice(0, absolute.length - tail.length) };
  }
  return { name: absolute, root: "" };
}

function namesOf(file: NativeDiffFile): FileNames {
  const { name, root } = shortName(file.path, file.displayPath);
  if (file.oldPath === undefined || file.oldPath === file.path) {
    return { name: label(name), label: label(name) };
  }
  const oldName =
    root !== "" && file.oldPath.startsWith(root) ? file.oldPath.slice(root.length) : file.oldPath;
  return { name: label(name), oldName: label(oldName), label: label(`${oldName} -> ${name}`) };
}

function withheldReason(file: NativeDiffFile): string | undefined {
  const sensitive =
    isSensitiveDiffPath(file.path) ||
    (file.oldPath !== undefined && isSensitiveDiffPath(file.oldPath));
  if (sensitive) return "sensitive file; contents not sent";
  const moved = file.status === "renamed" || file.status === "copied";
  if (moved && file.oldPath === undefined) return "previous path unknown; contents not sent";
  if (file.status === undefined && file.oldText !== null) {
    return "change kind unknown; contents not sent";
  }
  return undefined;
}

class SkipCollector {
  readonly entries: NativeDiffSkip[] = [];
  extraOmitted = 0;

  add(entry: NativeDiffSkip): void {
    if (this.entries.length < MAX_SKIPPED) this.entries.push(entry);
    else this.extraOmitted += 1;
  }
}

function parseNativeDiffEnvelope(message: string): NativeDiffEnvelope | undefined {
  if (!message.startsWith(NATIVE_DIFF_NOTIFY_PREFIX)) return undefined;
  const value = parseJsonLine(message.slice(NATIVE_DIFF_NOTIFY_PREFIX.length));
  return isNativeDiffEnvelope(value) ? value : undefined;
}

function exclusionReason(
  file: NativeDiffFile,
  keptCount: number,
  usedBytes: number,
  bytes: number,
): string | undefined {
  const withheld = withheldReason(file);
  if (withheld !== undefined) return withheld;
  if (keptCount >= NATIVE_DIFF_MAX_FILES) return `over the ${NATIVE_DIFF_MAX_FILES}-file limit`;
  if (usedBytes + bytes > NATIVE_DIFF_MAX_TEXT_BYTES) {
    return `too large for the remaining text budget (${bytes} bytes)`;
  }
  return undefined;
}

function keepShownFiles(
  files: readonly NativeDiffFileWire[],
  skips: SkipCollector,
): NativeDiffFile[] | undefined {
  const kept: NativeDiffFile[] = [];
  let used = 0;
  for (const entry of files) {
    const file = decodeFile(entry);
    if (!file) return undefined;
    const names = namesOf(file);
    const bytes =
      Buffer.byteLength(file.oldText ?? "", "utf8") + Buffer.byteLength(file.newText, "utf8");
    const reason = exclusionReason(file, kept.length, used, bytes);
    if (reason !== undefined) {
      skips.add({ path: names.label, reason });
      continue;
    }
    used += bytes;
    const decoded: NativeDiffFile = { ...file, displayPath: names.name };
    if (names.oldName !== undefined) decoded.oldDisplayPath = names.oldName;
    kept.push(decoded);
  }
  return kept;
}

export function decodeNativeDiff(message: string): NativeDiffPresentation | undefined {
  const envelope = parseNativeDiffEnvelope(message);
  if (!envelope) return undefined;
  const skips = new SkipCollector();
  for (const entry of envelope.skipped) {
    skips.add({ path: label(entry.path), reason: label(entry.reason) });
  }
  const kept = keepShownFiles(envelope.files, skips);
  if (!kept) return undefined;
  return {
    title: label(envelope.title),
    files: kept,
    skipped: skips.entries,
    omitted: Math.floor(envelope.omitted) + skips.extraOmitted,
  };
}

function isBidiControl(code: number): boolean {
  return (
    code === 0x061c ||
    code === 0x200e ||
    code === 0x200f ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

export function visibleText(text: string): string {
  let result = "";
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20) result += String.fromCodePoint(0x2400 + code);
    else if (code === 0x7f) result += "\u2421";
    else if ((code >= 0x80 && code <= 0x9f) || isBidiControl(code)) result += "\uFFFD";
    else result += character;
  }
  return result;
}

export function markdownText(text: string): string {
  const escaped = text.replace(/[!-/:-@[-`{-~]/gu, (character) => `\\${character}`);
  return escaped.replace(/^ +/u, (spaces) => "&#32;".repeat(spaces.length));
}

function longestRun(text: string, character: string): number {
  let longest = 0;
  let current = 0;
  for (const each of text) {
    current = each === character ? current + 1 : 0;
    if (current > longest) longest = current;
  }
  return longest;
}

export function markdownName(name: string): string {
  const visible = visibleText(name);
  const delimiter = "`".repeat(longestRun(visible, "`") + 1);
  return `${delimiter} ${visible} ${delimiter}`;
}

function fileFacts(file: NativeDiffFile): string {
  const facts: string[] = [];
  if (file.status !== undefined) facts.push(file.status);
  const { additions, deletions } = file;
  if (
    additions !== undefined &&
    additions !== null &&
    deletions !== undefined &&
    deletions !== null
  ) {
    facts.push(`+${additions} -${deletions}`);
  }
  return facts.join(", ");
}

function fileLine(file: NativeDiffFile): string {
  const facts = fileFacts(file);
  const name =
    file.oldDisplayPath === undefined
      ? markdownName(file.displayPath)
      : `${markdownName(file.oldDisplayPath)} → ${markdownName(file.displayPath)}`;
  return facts === "" ? name : `${name} — ${facts}`;
}

export function nativeDiffSummary(
  presentation: NativeDiffPresentation,
  sanitize: (text: string) => string,
): string {
  const blocks = [markdownText(visibleText(sanitize(presentation.title)))];
  const empty =
    presentation.files.length === 0 &&
    presentation.skipped.length === 0 &&
    presentation.omitted === 0;
  if (empty) blocks.push("No changed files.");
  const count = presentation.files.length;
  if (count > 0) {
    const lines = [
      count === 1 ? "The file shown below:" : `The ${count} files shown below, in order:`,
    ];
    presentation.files.forEach((file, index) => lines.push(`${index + 1}. ${fileLine(file)}`));
    blocks.push(lines.join("\n"));
  }
  if (presentation.skipped.length > 0) {
    const lines = ["Not shown (listed by name only):"];
    for (const entry of presentation.skipped) {
      lines.push(`- ${markdownName(entry.path)}: ${markdownText(visibleText(entry.reason))}`);
    }
    blocks.push(lines.join("\n"));
  }
  if (presentation.omitted > 0) {
    blocks.push(`${presentation.omitted} more changed files not listed.`);
  }
  blocks.push(
    "Display only: this view is not part of the conversation and was not sent to the model.",
  );
  return blocks.join("\n\n");
}

export type NativeDiffToolCallBody = {
  content: ToolCallContent[];
  locations: ToolCallLocation[];
};

export function nativeDiffContent(
  presentation: NativeDiffPresentation,
  sanitize: (text: string) => string,
): NativeDiffToolCallBody {
  const content: ToolCallContent[] = [
    {
      type: "content",
      content: { type: "text", text: nativeDiffSummary(presentation, sanitize) },
    },
  ];
  const count = presentation.files.length;
  presentation.files.forEach((file, index) => {
    const text = `File ${index + 1} of ${count}: ${fileLine(file)}`;
    content.push({ type: "content", content: { type: "text", text } });
    content.push({ type: "diff", path: file.path, oldText: file.oldText, newText: file.newText });
  });
  return { content, locations: presentation.files.map((file) => ({ path: file.path })) };
}
