import { execFile } from "node:child_process";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { promisify } from "node:util";
import { withAuthFileLock } from "@choco-pi/shared/auth-file-lock";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, type Component } from "@earendil-works/pi-tui";
import { bool, obj, opt } from "@earendil-works/pi-schema";
import { ApiError } from "./errors.ts";
import {
  defaultAuthFile,
  MissingAuthTokenError,
  readAuthToken,
  setAuthTokenOverride,
  type ReadAuthTokenOptions,
} from "./auth.ts";
import {
  isPropertyContainer,
  parseFigmaJson,
  type FigmaRecord,
  type FigmaValue,
} from "../src/figma-values.ts";
import { hostParams } from "../src/schema-bridge.ts";

const execFileAsync = promisify(execFile);

export interface AuthConfiguratorOptions extends ReadAuthTokenOptions {
  service: string;
  displayName: string;
  commandName: string;
  toolName: string;
  tokenUrl?: string;
  scopeInstructions: readonly string[];
}

interface ConfigureAuthParams {
  force?: boolean;
}

const ConfigureAuthParamsSchema = obj(
  {
    force: opt(
      bool({
        description: "Prompt even if a token is already configured. Defaults to false.",
      }),
    ),
  },
  { open: true },
);

export function registerAuthConfigurator(pi: ExtensionAPI, options: AuthConfiguratorOptions): void {
  pi.registerCommand(options.commandName, {
    description: `Configure ${options.displayName} authentication token securely`,
    handler: async (args, ctx) => {
      const force = args.trim().split(/\s+/).includes("--force") || args.trim() === "force";
      try {
        const result = await configureAuthToken(ctx, options, { force });
        ctx.ui.notify(result.message, "info");
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
      }
    },
  });

  pi.registerTool({
    name: options.toolName,
    label: `${options.displayName} Auth`,
    description: `Securely prompt the user for a ${options.displayName} token and store it without exposing it to the model. Use only when auth is missing/expired/invalid, or when the user asks to update the token.`,
    promptSnippet: `Configure ${options.displayName} authentication securely.`,
    parameters: hostParams(ConfigureAuthParamsSchema),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const result = await configureAuthToken(ctx, options, { force: params.force });
      return {
        content: [{ type: "text", text: result.message }],
        details: {
          service: options.service,
          stored: result.stored,
          authPath: options.authPath.join("."),
          envName: options.envName,
          envWasSet: result.envWasSet,
        },
      };
    },
  });
}

export async function runWithAuthRetry<T>(
  ctx: ExtensionContext,
  options: AuthConfiguratorOptions,
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (!isAuthError(error)) throw error;
    if (!ctx.hasUI) throw error;
    await configureAuthToken(ctx, options, { force: true });
    return operation();
  }
}

async function configureAuthToken(
  ctx: ExtensionContext | ExtensionCommandContext,
  options: AuthConfiguratorOptions,
  params: ConfigureAuthParams = {},
): Promise<{ stored: boolean; message: string; envWasSet: boolean }> {
  if (!params.force) {
    try {
      await readAuthToken(options);
      return {
        stored: false,
        envWasSet: Boolean(process.env[options.envName]?.trim()),
        message: `${options.displayName} token is already configured. Use /${options.commandName} --force to replace it.`,
      };
    } catch (error) {
      if (!(error instanceof MissingAuthTokenError)) throw error;
    }
  }

  if (!ctx.hasUI) {
    throw new Error(`${options.displayName} auth setup requires interactive UI.`);
  }

  const token = await promptSecret(ctx, `${options.displayName} token`);
  if (!token) throw new Error(`${options.displayName} token setup cancelled.`);

  await writeAuthToken({ authFile: options.authFile, authPath: options.authPath, token });
  setAuthTokenOverride(options, token);

  const envWasSet = Boolean(process.env[options.envName]?.trim());
  const envNote = envWasSet
    ? ` ${options.envName} is set and normally takes precedence; this pi session will use the new token, but update your environment for future sessions.`
    : "";

  return {
    stored: true,
    envWasSet,
    message: `${options.displayName} token stored in ${options.authFile ?? defaultAuthFile()} at ${options.authPath.join(".")}.${envNote}`,
  };
}

export async function writeAuthToken(options: {
  authPath: readonly string[];
  token: string;
  authFile?: string;
}): Promise<void> {
  const authFile = options.authFile ?? defaultAuthFile();
  await mkdir(dirname(authFile), { recursive: true });
  await safeChmod(dirname(authFile), 0o700);

  await withAuthFileLock(authFile, async (assertLockHeld) => {
    const next = await readExistingAuth(authFile);
    setPath(next, options.authPath, options.token);
    assertLockHeld();
    await writeFile(authFile, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    await safeChmod(authFile, 0o600);
  });
}

function isAuthError(cause: unknown): boolean {
  if (cause instanceof MissingAuthTokenError) return true;
  if (cause instanceof ApiError && (cause.status === 401 || cause.status === 403)) return true;
  const message = cause instanceof Error ? cause.message : String(cause);
  return /token expired|invalid token|missing token|no .*token|unauthorized|forbidden|authentication|api key/i.test(
    message,
  );
}

const SECRET_PROMPT_WIDTH = 48;
const CLEAR_LINE_KEY = "\u0015";
const PASTE_KEY = "\u0016";

function secretRow(content: string, contentWidth: number): string {
  const safe = content.length > contentWidth ? content.slice(0, contentWidth) : content;
  return `│ ${safe.padEnd(contentWidth)} │`;
}

function maskedSecret(value: string, contentWidth: number): string {
  if (value.length === 0) return "> ▌";
  const inputChromeWidth = 3;
  const availableMaskWidth = Math.max(1, contentWidth - inputChromeWidth);
  const suffix = value.length > availableMaskWidth ? ` ${value.length} chars` : "";
  const bulletCount = Math.max(1, Math.min(value.length, availableMaskWidth - suffix.length));
  return `> ${"•".repeat(bulletCount)}${suffix}▌`;
}

class SecretPrompt implements Component {
  private value = "";
  private cached: string[] | undefined;
  private readonly title: string;
  private readonly requestRender: () => void;
  private readonly done: (result: string | null) => void;

  constructor(title: string, requestRender: () => void, done: (result: string | null) => void) {
    this.title = title;
    this.requestRender = requestRender;
    this.done = done;
  }

  private refresh(): void {
    this.cached = undefined;
    this.requestRender();
  }

  private append(data: string): void {
    const sanitized = sanitizeSecretInput(data);
    if (!sanitized) return;
    this.value += sanitized;
    this.refresh();
  }

  render(width: number): string[] {
    if (this.cached) return this.cached;
    const boxWidth = Math.max(4, Math.min(width, SECRET_PROMPT_WIDTH));
    const contentWidth = Math.max(0, boxWidth - 4);
    const rule = "─".repeat(Math.max(0, boxWidth - 2));
    this.cached = [
      `┌${rule}┐`,
      secretRow(this.title, contentWidth),
      secretRow(maskedSecret(this.value, contentWidth), contentWidth),
      `└${rule}┘`,
    ];
    return this.cached;
  }

  handleInput(data: string): void {
    if (matchesKey(data, Key.escape)) {
      this.done(null);
      return;
    }
    if (matchesKey(data, Key.enter)) {
      this.done(this.value.trim() || null);
      return;
    }
    if (matchesKey(data, Key.backspace)) {
      this.value = this.value.slice(0, -1);
      this.refresh();
      return;
    }
    if (data === CLEAR_LINE_KEY) {
      this.value = "";
      this.refresh();
      return;
    }
    if (data === PASTE_KEY) {
      void readClipboardText().then((text) => {
        this.append(text);
      });
      return;
    }
    this.append(data);
  }

  invalidate(): void {
    this.cached = undefined;
  }
}

async function promptSecret(
  ctx: ExtensionContext | ExtensionCommandContext,
  title: string,
): Promise<string | null> {
  return ctx.ui.custom<string | null>(
    (tui, _theme, _keybindings, done) =>
      new SecretPrompt(
        title,
        () => {
          tui.requestRender();
        },
        done,
      ),
    {
      overlay: true,
      overlayOptions: {
        width: SECRET_PROMPT_WIDTH,
        minWidth: 32,
        maxHeight: 4,
        margin: 1,
      },
    },
  );
}

function sanitizeSecretInput(data: string): string {
  if (!data) return "";

  if (data.includes("\u001b[200~") || data.includes("\u001b[201~")) {
    return data
      .split("\u001b[200~")
      .join("")
      .split("\u001b[201~")
      .join("")
      .replaceAll("\r", "")
      .replaceAll("\n", "")
      .replaceAll("\t", "")
      .trim();
  }

  if (data.startsWith("\u001b")) return "";

  let printable = "";
  for (const character of data) {
    const code = character.codePointAt(0) ?? 0;
    if (code > 0x1f && code !== 0x7f) printable += character;
  }
  return printable.trim();
}

async function readClipboardText(): Promise<string> {
  try {
    if (process.platform === "darwin") return (await execFileAsync("pbpaste", [])).stdout;
    if (process.platform === "win32") {
      return (await execFileAsync("powershell.exe", ["-NoProfile", "-Command", "Get-Clipboard"]))
        .stdout;
    }

    for (const [command, args] of [
      ["wl-paste", ["--no-newline"]],
      ["xclip", ["-selection", "clipboard", "-out"]],
      ["xsel", ["--clipboard", "--output"]],
    ] as const) {
      try {
        return (await execFileAsync(command, args)).stdout;
      } catch {}
    }
  } catch {}
  return "";
}

async function readExistingAuth(authFile: string): Promise<FigmaRecord> {
  try {
    const parsed = parseFigmaJson(await readFile(authFile, "utf8"));
    return isPropertyContainer(parsed) ? parsed : {};
  } catch (cause) {
    if (!isMissingFileError(cause)) throw cause;
    return {};
  }
}

function isMissingFileError(cause: unknown): cause is NodeJS.ErrnoException {
  return cause instanceof Error && "code" in cause && cause.code === "ENOENT";
}

function setPath(target: FigmaRecord, path: readonly string[], value: string): void {
  let current = target;
  for (const [index, segment] of path.entries()) {
    if (index === path.length - 1) {
      current[segment] = value;
      return;
    }
    const next: FigmaValue = current[segment];
    if (!isPropertyContainer(next) || Array.isArray(next)) current[segment] = {};
    const child = current[segment];
    if (isPropertyContainer(child)) current = child;
  }
}

async function safeChmod(path: string, mode: number): Promise<void> {
  try {
    await chmod(path, mode);
  } catch (error) {
    if (process.platform !== "win32") throw error;
  }
}
