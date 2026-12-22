import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import {
  isJsonObject,
  jsonValueOf,
  type JsonField,
  type JsonObject,
  type JsonValue,
} from "../json.ts";
import { parseLookResponse, type LookResponse } from "../outline.ts";
import { assertPlatformArchitecture } from "./architecture.ts";
import {
  arrayOrKeyedField,
  toBoolean,
  toFiniteNumber,
  toOptionalInteger,
  toOptionalString,
} from "./coerce.ts";
import {
  decodeFocusWindowResult,
  decodeHelperActResult,
  decodePlatformDiagnostics,
  decodeReadTextResponse,
  decodeWaitForResponse,
} from "./helper-contracts.ts";
import { protocolMismatchError, type HelperCommandOptions } from "./helper-process.ts";
import type {
  ComputerUsePlatformBackend,
  FramePoints,
  HelperActResult,
  PlatformActRequest,
  PlatformApp,
  PlatformDiagnostics,
  PlatformFocusWindowResult,
  PlatformFrontmostResult,
  PlatformObserveRequest,
  PlatformReadTextRequest,
  PlatformReadTextResponse,
  PlatformReadyState,
  PlatformRoot,
  PlatformRootKind,
  PlatformRootQuery,
  PlatformTarget,
  PlatformWaitForRequest,
  PlatformWaitForResponse,
} from "./types.ts";

interface HelperRootDialect {
  supportsSheets: boolean;
  bundleId(raw: JsonObject): JsonField;
}

interface HelperBackendOptions {
  name: "linux" | "windows";
  label: "Linux" | "Windows";
  platform: "linux" | "win32";
  protocolVersion: number;
  helper: {
    ensureInstalled(signal?: AbortSignal): Promise<void>;
    command(cmd: string, args: RuntimeValue, options?: HelperCommandOptions): Promise<JsonField>;
    dispose(): void;
  };
  roots: HelperRootDialect;
  readTextCommand: "atspiReadText" | "uiaReadText";
  waitForCommand: "atspiWaitFor" | "uiaWaitFor";
  assertUsable?: (diagnostics: PlatformDiagnostics) => void;
}

function frameRecord(raw: JsonField): JsonObject {
  if (!isJsonObject(raw)) return {};
  if (isJsonObject(raw.framePoints)) return raw.framePoints;
  if (isJsonObject(raw.bounds)) return raw.bounds;
  return {};
}

function parseFramePoints(raw: JsonField): FramePoints {
  const frame = frameRecord(raw);
  return {
    x: toFiniteNumber(frame.x, 0),
    y: toFiniteNumber(frame.y, 0),
    w: Math.max(1, toFiniteNumber(frame.w ?? frame.width, 1)),
    h: Math.max(1, toFiniteNumber(frame.h ?? frame.height, 1)),
  };
}

function parseRootKind(raw: JsonField, supportsSheets: boolean): PlatformRootKind {
  if (raw === "sheet") return supportsSheets ? "sheet" : "window";
  return raw === "menu" || raw === "dialog" || raw === "popover" ? raw : "window";
}

function parseRoots(result: JsonValue, dialect: HelperRootDialect): PlatformRoot[] {
  const roots = arrayOrKeyedField(result, "roots");
  if (!Array.isArray(roots)) return [];
  return roots.map((value, index): PlatformRoot => {
    const raw = isJsonObject(value) ? value : {};
    return {
      kind: parseRootKind(raw.kind, dialect.supportsSheets),
      rootRef: toOptionalString(raw.rootRef ?? raw.windowRef ?? raw.ref),
      windowRef: toOptionalString(raw.windowRef ?? raw.rootRef ?? raw.ref),
      windowId: toOptionalInteger(raw.windowId),
      pid: toOptionalInteger(raw.pid),
      appName: toOptionalString(raw.appName ?? raw.processName),
      bundleId: toOptionalString(dialect.bundleId(raw)),
      title: toOptionalString(raw.title) ?? "",
      role: toOptionalString(raw.role),
      subrole: toOptionalString(raw.subrole),
      zOrder: Math.trunc(toFiniteNumber(raw.zOrder, index)),
      framePoints: parseFramePoints(raw),
      scaleFactor: Math.max(1, toFiniteNumber(raw.scaleFactor, 1)),
      isOnscreen: raw.isOnscreen === undefined ? true : toBoolean(raw.isOnscreen),
      isFocused: toBoolean(raw.isFocused),
      isMinimized: toBoolean(raw.isMinimized),
      isMain: toBoolean(raw.isMain ?? raw.isFocused),
      isModal: toBoolean(raw.isModal),
      metadata: isJsonObject(raw.metadata) ? raw.metadata : undefined,
    };
  });
}

function appsFromRoots(roots: PlatformRoot[]): PlatformApp[] {
  const seen = new Set<number>();
  return roots.flatMap((root) => {
    if (!root.pid || seen.has(root.pid)) return [];
    seen.add(root.pid);
    return [
      {
        appName: root.appName ?? "Unknown",
        bundleId: root.bundleId,
        pid: root.pid,
        isFrontmost: root.isFocused,
      },
    ];
  });
}

function helperAction(request: PlatformActRequest) {
  if (!("focus" in request.target)) return { ...request };
  return {
    ...request,
    target: request.target.focus,
    params: { ...request.params, preserveFocus: true },
  };
}

async function ensureHelperReady(
  { assertUsable, helper, label, protocolVersion }: HelperBackendOptions,
  state: PlatformReadyState,
  signal?: AbortSignal,
): Promise<PlatformReadyState> {
  await helper.ensureInstalled(signal);
  const diagnostics = decodePlatformDiagnostics(
    await helper.command("diagnostics", {}, { signal, timeoutMs: 5_000 }),
  );
  if (diagnostics?.protocolVersion !== protocolVersion)
    throw protocolMismatchError(label, protocolVersion, diagnostics?.protocolVersion);
  assertPlatformArchitecture(label, diagnostics);
  assertUsable?.(diagnostics);
  return { ...state, lastPermissionCheckAt: Date.now(), helperDiagnostics: diagnostics };
}

function rootOperations({
  helper,
  platform,
  roots: dialect,
}: HelperBackendOptions): Pick<
  ComputerUsePlatformBackend,
  "listApps" | "listRoots" | "getFrontmost" | "focusWindow" | "restoreUserFocus"
> {
  const fetchRoots = async (
    args: { pid?: number },
    signal?: AbortSignal,
  ): Promise<PlatformRoot[]> =>
    parseRoots(jsonValueOf(await helper.command("listRoots", args, { signal })), dialect);
  return {
    async listApps(signal?: AbortSignal): Promise<PlatformApp[]> {
      return appsFromRoots(await fetchRoots({}, signal));
    },
    async listRoots(query: PlatformRootQuery, signal?: AbortSignal): Promise<PlatformRoot[]> {
      const roots = await fetchRoots(
        Number.isFinite(query.pid) ? { pid: Math.trunc(query.pid!) } : {},
        signal,
      );
      const title = query.title?.trim().toLowerCase();
      return title
        ? roots.filter((root) => root.title.trim().toLowerCase().includes(title))
        : roots;
    },
    async getFrontmost(signal?: AbortSignal): Promise<PlatformFrontmostResult> {
      const roots = await fetchRoots({}, signal);
      const focused = roots.find((root) => root.isFocused) ?? roots[0];
      if (!focused?.pid) throw new Error("No frontmost window was available.");
      return {
        appName: focused.appName ?? "Unknown",
        bundleId: focused.bundleId,
        pid: focused.pid,
        windowTitle: focused.title,
        windowId: focused.windowId,
        rootRef: focused.rootRef,
      };
    },
    async focusWindow(
      target: PlatformTarget,
      signal?: AbortSignal,
    ): Promise<PlatformFocusWindowResult> {
      return decodeFocusWindowResult(
        await helper.command("focusWindow", { ...target }, { signal }),
      );
    },
    restoreUserFocus(): Promise<never> {
      return Promise.reject(
        new Error(
          `pi-computer-use does not support restoreUserFocus on platform '${platform}' yet.`,
        ),
      );
    },
  };
}

function interactionOperations({
  helper,
  readTextCommand,
  waitForCommand,
}: HelperBackendOptions): Pick<
  ComputerUsePlatformBackend,
  "observe" | "act" | "actBatch" | "readText" | "waitFor" | "openBrowserLocation"
> {
  return {
    async observe(
      request: PlatformObserveRequest,
      options?: HelperCommandOptions,
    ): Promise<LookResponse> {
      return parseLookResponse(
        jsonValueOf(
          await helper.command(
            "look",
            {
              ...request.target,
              baseLookId: request.baseLookId,
              maxDimension: request.maxDimension,
              readText: request.readText,
              scopeRef: request.scopeRef,
              includeImage: request.includeImage,
            },
            options,
          ),
        ),
      );
    },
    async act(
      request: PlatformActRequest,
      options?: HelperCommandOptions,
    ): Promise<HelperActResult> {
      return decodeHelperActResult(
        "act",
        await helper.command("act", helperAction(request), options),
      );
    },
    async actBatch(
      requests: PlatformActRequest[],
      options?: HelperCommandOptions,
    ): Promise<HelperActResult> {
      return decodeHelperActResult(
        "actBatch",
        await helper.command("actBatch", { actions: requests.map(helperAction) }, options),
      );
    },
    async readText(
      args: PlatformReadTextRequest,
      options?: HelperCommandOptions,
    ): Promise<PlatformReadTextResponse> {
      return decodeReadTextResponse(
        readTextCommand,
        await helper.command(readTextCommand, { ...args }, options),
      );
    },
    async waitFor(
      args: PlatformWaitForRequest,
      options?: HelperCommandOptions,
    ): Promise<PlatformWaitForResponse> {
      return decodeWaitForResponse(
        waitForCommand,
        await helper.command(waitForCommand, { ...args }, options),
      );
    },
    async openBrowserLocation(
      target: { appName: string; bundleId?: string },
      url: string,
      signal?: AbortSignal,
    ): Promise<boolean> {
      await helper.command(
        "openBrowserLocation",
        { ...target, url },
        { signal, timeoutMs: 10_000 },
      );
      return true;
    },
  };
}

export function createHelperBackend(
  options: HelperBackendOptions,
): Omit<
  ComputerUsePlatformBackend,
  "isBrowserApp" | "isChromeFamilyApp" | "managedBrowserExecutableCandidates"
> {
  return {
    name: options.name,
    shutdown(): void {
      options.helper.dispose();
    },
    ensureReady: (_ctx, state, signal) => ensureHelperReady(options, state, signal),
    ...rootOperations(options),
    ...interactionOperations(options),
  };
}
