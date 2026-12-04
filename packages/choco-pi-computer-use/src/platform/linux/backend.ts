import {
  decodeFocusWindowResult,
  decodeHelperActResult,
  decodePlatformDiagnostics,
  decodeReadTextResponse,
  decodeWaitForResponse,
} from "../helper-contracts.ts";
import os from "node:os";
import path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  isJsonObject,
  jsonValueOf,
  type JsonField,
  type JsonObject,
  type JsonValue,
} from "../../json.ts";
import { parseLookResponse, type LookResponse } from "../../outline.ts";
import { assertPlatformArchitecture } from "../architecture.ts";
import {
  arrayOrKeyedField,
  toBoolean,
  toFiniteNumber,
  toOptionalInteger,
  toOptionalString,
} from "../coerce.ts";
import type {
  ComputerUsePlatformBackend,
  FramePoints,
  HelperActResult,
  ManagedBrowserKind,
  PlatformActRequest,
  PlatformApp,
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
} from "../types.ts";
import { LINUX_HELPER_PROTOCOL_VERSION, linuxHelper } from "./helper.ts";

function normalizedProcessName(appName: string): string {
  return appName
    .toLowerCase()
    .split("/")
    .pop()!
    .replace(/\.desktop$/i, "");
}

function classifyBrowser(appName: string): false | "chromium" | "firefox" {
  switch (normalizedProcessName(appName)) {
    case "chrome":
    case "google-chrome":
    case "google-chrome-stable":
    case "chromium":
    case "chromium-browser":
    case "microsoft-edge":
    case "microsoft-edge-stable":
    case "brave":
    case "brave-browser":
    case "vivaldi":
    case "vivaldi-stable":
    case "opera":
      return "chromium";
    case "firefox":
    case "firefox-esr":
      return "firefox";
    default:
      return false;
  }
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

function parseRootKind(raw: JsonField): PlatformRootKind {
  return raw === "menu" ||
    raw === "sheet" ||
    raw === "dialog" ||
    raw === "popover" ||
    raw === "window"
    ? raw
    : "window";
}

function parseRoots(result: JsonValue): PlatformRoot[] {
  const roots = arrayOrKeyedField(result, "roots");
  if (!Array.isArray(roots)) return [];
  return roots.map((value, index): PlatformRoot => {
    const raw = isJsonObject(value) ? value : {};
    return {
      kind: parseRootKind(raw.kind),
      rootRef: toOptionalString(raw.rootRef ?? raw.windowRef ?? raw.ref),
      windowRef: toOptionalString(raw.windowRef ?? raw.rootRef ?? raw.ref),
      windowId: toOptionalInteger(raw.windowId),
      pid: toOptionalInteger(raw.pid),
      appName: toOptionalString(raw.appName ?? raw.processName),
      bundleId: toOptionalString(raw.bundleId ?? raw.desktopId),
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

async function ensureReady(
  _ctx: ExtensionContext,
  state: PlatformReadyState,
  signal?: AbortSignal,
): Promise<PlatformReadyState> {
  await linuxHelper.ensureInstalled(signal);
  const diagnostics = decodePlatformDiagnostics(
    await linuxHelper.command("diagnostics", {}, { signal, timeoutMs: 5_000 }),
  );
  if (diagnostics?.protocolVersion !== LINUX_HELPER_PROTOCOL_VERSION) {
    throw new Error(
      `Linux helper protocol mismatch: expected ${LINUX_HELPER_PROTOCOL_VERSION}, got ${diagnostics?.protocolVersion ?? "unknown"}. Restart Pi to use the installed helper.`,
    );
  }
  assertPlatformArchitecture("Linux", diagnostics);
  if (diagnostics?.accessibility === false) {
    throw new Error(
      "Linux accessibility is unavailable. Ensure AT-SPI is enabled and a D-Bus desktop accessibility bus is running.",
    );
  }
  return { ...state, lastPermissionCheckAt: Date.now(), helperDiagnostics: diagnostics };
}

export const linuxBackend: ComputerUsePlatformBackend = {
  name: "linux",
  shutdown(): void {
    linuxHelper.dispose();
  },
  ensureReady,
  async listApps(signal?: AbortSignal): Promise<PlatformApp[]> {
    return appsFromRoots(
      parseRoots(jsonValueOf(await linuxHelper.command("listRoots", {}, { signal }))),
    );
  },
  async listRoots(query: PlatformRootQuery, signal?: AbortSignal): Promise<PlatformRoot[]> {
    const roots = parseRoots(
      jsonValueOf(
        await linuxHelper.command(
          "listRoots",
          Number.isFinite(query.pid) ? { pid: Math.trunc(query.pid!) } : {},
          { signal },
        ),
      ),
    );
    const title = query.title?.trim().toLowerCase();
    return title ? roots.filter((root) => root.title.trim().toLowerCase().includes(title)) : roots;
  },
  async getFrontmost(signal?: AbortSignal): Promise<PlatformFrontmostResult> {
    const roots = parseRoots(jsonValueOf(await linuxHelper.command("listRoots", {}, { signal })));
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
      await linuxHelper.command("focusWindow", { ...target }, { signal }),
    );
  },
  restoreUserFocus(): Promise<never> {
    return Promise.reject(
      new Error("pi-computer-use does not support restoreUserFocus on platform 'linux' yet."),
    );
  },
  async observe(
    request: PlatformObserveRequest,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<LookResponse> {
    return parseLookResponse(
      jsonValueOf(
        await linuxHelper.command(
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
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<HelperActResult> {
    return decodeHelperActResult(
      "act",
      await linuxHelper.command("act", helperAction(request), options),
    );
  },
  async actBatch(
    requests: PlatformActRequest[],
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<HelperActResult> {
    return decodeHelperActResult(
      "actBatch",
      await linuxHelper.command("actBatch", { actions: requests.map(helperAction) }, options),
    );
  },
  async readText(
    args: PlatformReadTextRequest,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<PlatformReadTextResponse> {
    return decodeReadTextResponse(
      "atspiReadText",
      await linuxHelper.command("atspiReadText", { ...args }, options),
    );
  },
  async waitFor(
    args: PlatformWaitForRequest,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<PlatformWaitForResponse> {
    return decodeWaitForResponse(
      "atspiWaitFor",
      await linuxHelper.command("atspiWaitFor", { ...args }, options),
    );
  },
  isBrowserApp(appName: string): boolean {
    return classifyBrowser(appName) !== false;
  },
  isChromeFamilyApp(appName: string): boolean {
    return classifyBrowser(appName) === "chromium";
  },
  async openBrowserLocation(
    target: { appName: string; bundleId?: string },
    url: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    await linuxHelper.command(
      "openBrowserLocation",
      { ...target, url },
      { signal, timeoutMs: 10_000 },
    );
    return true;
  },
  managedBrowserExecutableCandidates(browser: ManagedBrowserKind): string[] {
    const installCandidates =
      browser === "helium"
        ? [
            "/usr/bin/helium",
            "/usr/bin/helium-browser",
            "/opt/helium/chrome",
            path.join(os.homedir(), ".local", "helium", "chrome"),
          ]
        : [
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            "/snap/bin/chromium",
          ];
    const pathNames =
      browser === "helium"
        ? ["helium", "helium-browser"]
        : ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"];
    const pathCandidates = (process.env.PATH ?? "")
      .split(path.delimiter)
      .filter(Boolean)
      .flatMap((directory) => pathNames.map((name) => path.join(directory, name)));
    return [...new Set([...installCandidates, ...pathCandidates])];
  },
};
