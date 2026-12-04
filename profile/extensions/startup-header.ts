import { readFile } from "node:fs/promises";
import {
  InteractiveMode,
  VERSION,
  keyHint,
  keyText,
  rawKeyHint,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { compile, obj, str } from "@earendil-works/pi-schema";
import {
  backgroundAnsi,
  foregroundAnsi,
  isAppleTerminalSession,
  rgbColor,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
  type RgbColorValue,
  type TerminalColorMode,
} from "@earendil-works/pi-tui";
import { isBoolean, isFunction, isRuntimeRecord, type RuntimeValue } from "./lib/runtime-values.ts";

export const CHOCO_PI_DESCRIPTION = "choco-pi is an opinionated coding agent harness built on Pi.";

const ROOT_MANIFEST_URL = new URL("../../package.json", import.meta.url);
const isVersionedManifest = compile(obj({ version: str() }, { open: true })).check;

export async function readHarnessVersion(
  manifestUrl: URL = ROOT_MANIFEST_URL,
): Promise<string | undefined> {
  let parsed: RuntimeValue;
  try {
    const decoded: unknown = JSON.parse(await readFile(manifestUrl, "utf8"));
    parsed = decoded;
  } catch {
    return undefined;
  }
  return isVersionedManifest(parsed) && parsed.version.length > 0 ? parsed.version : undefined;
}

export function versionLabel(harnessVersion: string | undefined, piVersion: string): string {
  return harnessVersion === undefined
    ? `(pi v${piVersion})`
    : `v${harnessVersion} (pi v${piVersion})`;
}

const LOGO_PIXELS = [
  "....BBBBBB....",
  "..BBWBBHHHBB..",
  ".BBBBHHHBBBHB.",
  "BBBBBBBBBBBBBB",
  "BYBYYYBYYYYBYB",
  "BCCCCCCCCCCCCB",
  "BYYYYYYYYYYYYB",
  ".DDDDDDDDDDDD.",
];

const LOGO_COLORS = {
  B: rgbColor(107, 53, 25),
  D: rgbColor(82, 40, 18),
  H: rgbColor(142, 81, 48),
  W: rgbColor(200, 170, 150),
  Y: rgbColor(234, 176, 74),
  C: rgbColor(255, 248, 234),
} satisfies Record<string, RgbColorValue>;

function isLogoPixel(code: string): code is keyof typeof LOGO_COLORS {
  return Object.hasOwn(LOGO_COLORS, code);
}

function pixelColor(code: string | undefined): RgbColorValue | undefined {
  return code !== undefined && isLogoPixel(code) ? LOGO_COLORS[code] : undefined;
}

export type HeaderTheme = Pick<Theme, "fg" | "bold" | "getColorMode">;

const RESET = "\u001b[0m";

export function logoLines(mode: TerminalColorMode): string[] {
  const lines: string[] = [];
  for (let row = 0; row < LOGO_PIXELS.length; row += 2) {
    const upper = LOGO_PIXELS[row] ?? "";
    const lower = LOGO_PIXELS[row + 1] ?? "";
    let line = "";
    for (let column = 0; column < upper.length; column += 1) {
      const top = pixelColor(upper[column]);
      const bottom = pixelColor(lower[column]);
      if (top === undefined)
        line += bottom === undefined ? " " : `${foregroundAnsi(bottom, mode)}▄${RESET}`;
      else if (bottom === undefined) line += `${foregroundAnsi(top, mode)}▀${RESET}`;
      else if (top === bottom) line += `${foregroundAnsi(top, mode)}█${RESET}`;
      else line += `${foregroundAnsi(top, mode)}${backgroundAnsi(bottom, mode)}▀${RESET}`;
    }
    lines.push(line);
  }
  return lines;
}

export const LOGO_WIDTH = LOGO_PIXELS[0]?.length ?? 0;

function keyHints(theme: HeaderTheme, expanded: boolean): HeaderLine[] {
  if (!expanded) {
    return [
      {
        segments: [
          keyHint("app.interrupt", "interrupt"),
          rawKeyHint(`${keyText("app.clear")}/${keyText("app.exit")}`, "clear/exit"),
          rawKeyHint("/", "commands"),
          rawKeyHint("!", "bash"),
          keyHint("app.tools.expand", "more"),
        ],
        separator: theme.fg("muted", " · "),
      },
    ];
  }
  return [
    keyHint("app.interrupt", "to interrupt"),
    keyHint("app.clear", "to clear"),
    rawKeyHint(`${keyText("app.clear")} twice`, "to exit"),
    keyHint("app.exit", "to exit (empty)"),
    keyHint("app.suspend", "to suspend"),
    keyHint("tui.editor.deleteToLineEnd", "to delete to end"),
    keyHint("app.thinking.cycle", "to cycle thinking level"),
    rawKeyHint(
      `${keyText("app.model.cycleForward")}/${keyText("app.model.cycleBackward")}`,
      "to cycle models",
    ),
    keyHint("app.model.select", "to select model"),
    keyHint("app.tools.expand", "to expand tools"),
    keyHint("app.thinking.toggle", "to expand thinking"),
    keyHint("app.editor.external", "for external editor"),
    rawKeyHint("/", "for commands"),
    rawKeyHint("!", "to run bash"),
    rawKeyHint("!!", "to run bash (no context)"),
    keyHint("app.message.followUp", "to queue follow-up"),
    keyHint("app.message.dequeue", "to edit all queued messages"),
    keyHint("app.clipboard.pasteImage", "to paste files on macOS, images, or text"),
    rawKeyHint("drop files", "to attach"),
  ].map(plain);
}

export interface StartupHeaderContent {
  logo: readonly string[];
  lines: readonly HeaderLine[];
}

export interface HeaderLine {
  segments: readonly string[];
  separator: string;
}

function plain(text: string): HeaderLine {
  return { segments: [text], separator: "" };
}

const MARGIN = 1;
const GAP = 1;
export const MIN_TEXT_COLUMN = 30;

export function textColumnWidth(width: number, withLogo: boolean): number {
  return width - 2 * MARGIN - (withLogo ? LOGO_WIDTH + GAP : 0);
}

export function logoFits(width: number): boolean {
  return textColumnWidth(width, true) >= MIN_TEXT_COLUMN;
}

function wrapLine(line: HeaderLine, width: number): string[] {
  const rows: string[] = [];
  let current = "";
  for (const segment of line.segments) {
    const joined = current === "" ? segment : `${current}${line.separator}${segment}`;
    if (current !== "" && visibleWidth(joined) > width) {
      rows.push(current);
      current = segment;
    } else current = joined;
  }
  if (current !== "") rows.push(current);
  if (rows.length === 0) return [""];
  return rows.flatMap((row) => (visibleWidth(row) > width ? wrapTextWithAnsi(row, width) : [row]));
}

export function layoutHeader(content: StartupHeaderContent, width: number): string[] {
  const withLogo = content.logo.length > 0;
  const column = Math.max(1, textColumnWidth(width, withLogo));
  const text = content.lines.flatMap((line) => wrapLine(line, column));
  const margin = " ".repeat(MARGIN);
  const indent = withLogo ? " ".repeat(LOGO_WIDTH + GAP) : "";
  const rows = Math.max(content.logo.length, text.length);
  const out: string[] = [];
  for (let row = 0; row < rows; row += 1) {
    const logo = content.logo[row];
    const line = text[row] ?? "";
    const left = logo === undefined ? indent : `${logo}${" ".repeat(GAP)}`;
    const composed = line === "" ? (logo ?? "") : `${left}${line}`;
    out.push(composed === "" ? "" : truncateToWidth(`${margin}${composed}`, width));
  }
  return out;
}

export function startupHeaderContent(
  theme: HeaderTheme,
  options: { expanded: boolean; harnessVersion: string | undefined; showLogo: boolean },
): StartupHeaderContent {
  const versions = theme.fg("dim", versionLabel(options.harnessVersion, VERSION));
  const title = theme.bold("choco-pi");
  const heading = options.showLogo
    ? [plain(title), plain(versions)]
    : [plain(`${title} ${versions}`)];
  const description = theme.fg("dim", CHOCO_PI_DESCRIPTION);
  const lines: HeaderLine[] = options.expanded
    ? [...heading, ...keyHints(theme, true), plain(""), plain(description)]
    : [
        ...heading,
        ...keyHints(theme, false),
        plain(theme.fg("dim", `Press ${keyText("app.tools.expand")} to show full startup help.`)),
        plain(description),
      ];
  return { logo: options.showLogo ? logoLines(theme.getColorMode()) : [], lines };
}

export class StartupHeader implements Component {
  private readonly theme: HeaderTheme;
  private readonly harnessVersion: string | undefined;
  private readonly showLogo: boolean;
  private expanded = false;

  constructor(theme: HeaderTheme, harnessVersion: string | undefined, showLogo: boolean) {
    this.theme = theme;
    this.harnessVersion = harnessVersion;
    this.showLogo = showLogo;
  }

  setExpanded(expanded: boolean): void {
    this.expanded = expanded;
  }

  invalidate(): void {}

  render(width: number): string[] {
    const content = startupHeaderContent(this.theme, {
      expanded: this.expanded,
      harnessVersion: this.harnessVersion,
      showLogo: this.showLogo && logoFits(width),
    });
    return layoutHeader(content, width);
  }
}

const STARTUP_POLICY = Symbol.for("choco-pi.startup-policy");

interface StartupPolicy {
  headerShown?: boolean;
}

type HostPredicate = (this: RuntimeValue) => RuntimeValue;

type PolicyRecord = Record<PropertyKey, RuntimeValue>;

type PolicyPrototype = PolicyRecord | InteractiveMode;

type PolicyStore = PolicyRecord | typeof globalThis;

function isHostPredicate(value: RuntimeValue): value is HostPredicate {
  return isFunction(value);
}

function isStartupPolicy(value: RuntimeValue): value is StartupPolicy {
  return (
    isRuntimeRecord(value) && (value.headerShown === undefined || isBoolean(value.headerShown))
  );
}

function ownValue(owner: PolicyPrototype | PolicyStore, key: PropertyKey): RuntimeValue {
  const value: unknown = Object.getOwnPropertyDescriptor(owner, key)?.value;
  return value;
}

function verboseHost(host: RuntimeValue): boolean {
  return isRuntimeRecord(host) && isRuntimeRecord(host.options) && host.options.verbose === true;
}

function patchStartupPredicates(
  prototype: PolicyPrototype,
  originalShowHeader: HostPredicate,
  policy: StartupPolicy,
): void {
  const patchedShouldShowStartupHeader: HostPredicate = function patchedShouldShowStartupHeader() {
    const shown = originalShowHeader.call(this) === true;
    policy.headerShown = shown;
    return shown;
  };
  const patchedShouldShowStartupDetails: HostPredicate =
    function patchedShouldShowStartupDetails() {
      return verboseHost(this);
    };
  Object.defineProperty(prototype, "shouldShowStartupHeader", {
    value: patchedShouldShowStartupHeader,
  });
  Object.defineProperty(prototype, "shouldShowStartupDetails", {
    value: patchedShouldShowStartupDetails,
  });
}

export function installStartupPolicy(
  prototype?: PolicyRecord,
  store?: PolicyRecord,
): StartupPolicy {
  const target: PolicyPrototype = prototype ?? InteractiveMode.prototype;
  const slots: PolicyStore = store ?? globalThis;
  const existing = ownValue(slots, STARTUP_POLICY);
  if (isStartupPolicy(existing)) return existing;
  const policy: StartupPolicy = {};
  const showHeader = ownValue(target, "shouldShowStartupHeader");
  const showDetails = ownValue(target, "shouldShowStartupDetails");
  if (!isHostPredicate(showHeader) || !isFunction(showDetails)) return policy;
  Object.defineProperty(slots, STARTUP_POLICY, {
    configurable: true,
    writable: true,
    value: policy,
  });
  patchStartupPredicates(target, showHeader, policy);
  return policy;
}

export default async function startupHeader(pi: ExtensionAPI): Promise<void> {
  const policy = installStartupPolicy();
  const harnessVersion = await readHarnessVersion();
  pi.on("session_start", (_event, ctx) => {
    if (!ctx.hasUI || policy.headerShown !== true) return;
    const showLogo = !isAppleTerminalSession();
    ctx.ui.setHeader((_tui, theme) => new StartupHeader(theme, harnessVersion, showLogo));
  });
}
