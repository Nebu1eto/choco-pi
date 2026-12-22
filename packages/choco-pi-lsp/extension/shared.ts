import type { RuntimeValue as HostValue } from "@choco-pi/shared/runtime-values";
import { isStaleContextError, rethrowUnlessStaleContext } from "@choco-pi/shared/lifecycle";
import { errorMessage } from "@choco-pi/shared/value-guards";
import type { RuntimeValue } from "../tools/runtime-values.ts";
import { isRuntimeString } from "../tools/runtime-values.ts";
import { recordDegradation } from "../clients/degradation-ledger.ts";
import { isFunction, isObjectRecord, isString, isStringArray } from "../clients/runtime-guards.ts";
import {
  modeSuppressionNote,
  readExtensionMode,
  suppressesUserNotify,
} from "../clients/extension-mode.ts";
import { access, readdir, readFile, unlink } from "node:fs/promises";
import * as path from "node:path";
import { logSessionStart } from "../clients/sessionstart-logger.ts";

export function dbg(msg: string) {
  logSessionStart(msg);
}

export interface UiNotifyContext {
  readonly ui?: {
    notify?: (message: string, level?: "info" | "warning" | "error") => void;
  };
}

export function notifyUi(
  ctx: UiNotifyContext | undefined,
  message: string,
  level: "info" | "warning" | "error" = "info",
): void {
  const mode = readExtensionMode(ctx);
  if (suppressesUserNotify(mode)) {
    recordDegradation({
      kind: "mode-suppression",
      subject: "ctx.ui.notify",
      reason: modeSuppressionNote(mode),
    });
    dbg(`notify ${modeSuppressionNote(mode)}: ${message.split("\n")[0]}`);
    return;
  }
  ctx?.ui?.notify?.(message, level);
}

export function getStableSessionId(ctx: HostValue): string | undefined {
  try {
    if (!isObjectRecord(ctx)) return undefined;
    const sessionManager = ctx.sessionManager;
    if (!isObjectRecord(sessionManager) || !isFunction(sessionManager.getSessionId)) {
      return undefined;
    }
    const sessionId = sessionManager.getSessionId();
    return isString(sessionId) ? sessionId : undefined;
  } catch {
    return undefined;
  }
}

export function log(_msg: string) {}

export function errorStack(err: HostValue): string | undefined {
  return err instanceof Error ? err.stack : undefined;
}

export { settleAsync } from "../tools/shared.ts";

export function snapshotSessionOwner(state: { readonly sessionToken: number }): () => boolean {
  const sessionToken = state.sessionToken;
  return () => state.sessionToken === sessionToken;
}

export function containStaleContext(hook: string, err: HostValue): void {
  if (isStaleContextError(err)) {
    dbg(`${hook}: stopped — its session was replaced or reloaded`);
    return;
  }
  dbg(`${hook} crashed: ${errorMessage(err)}`);
  dbg(`${hook} crash stack: ${errorStack(err)}`);
  rethrowUnlessStaleContext(err);
}

export function normalizeCommandArgs(args: RuntimeValue): string[] {
  if (Array.isArray(args)) {
    return args.filter((arg): arg is string => isRuntimeString(arg));
  }
  if (isRuntimeString(args)) {
    return args.trim().split(/\s+/).filter(Boolean);
  }
  return [];
}

function pathExists(filePath: string): Promise<boolean> {
  return access(filePath).then(
    () => true,
    () => false,
  );
}

async function isStaleTsBuildInfo(infoPath: string): Promise<boolean> {
  const data: unknown = JSON.parse(await readFile(infoPath, "utf-8"));
  const declaredRoot = isObjectRecord(data) ? data.root : undefined;
  const root = isStringArray(declaredRoot) ? declaredRoot : [];
  const dir = path.dirname(infoPath);
  for (const file of root) {
    if (!(await pathExists(path.resolve(dir, file)))) return true;
  }
  return false;
}

async function removeIfStaleTsBuildInfo(infoPath: string): Promise<boolean> {
  try {
    if (!(await isStaleTsBuildInfo(infoPath))) return false;
    await unlink(infoPath);
    return true;
  } catch {
    return false;
  }
}

export async function cleanStaleTsBuildInfo(cwd: string): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(cwd);
  } catch {
    return [];
  }
  const cleaned: string[] = [];
  for (const name of names) {
    if (!name.endsWith(".tsbuildinfo")) continue;
    const infoPath = path.join(cwd, name);
    if (await removeIfStaleTsBuildInfo(infoPath)) cleaned.push(infoPath);
  }
  return cleaned;
}
