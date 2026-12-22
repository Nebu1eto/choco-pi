import path from "node:path";
import { executableCandidatesOnPath } from "../browser-path.ts";
import { createHelperBackend } from "../helper-backend.ts";
import type { ComputerUsePlatformBackend, ManagedBrowserKind } from "../types.ts";
import { WINDOWS_HELPER_PROTOCOL_VERSION, windowsHelper } from "./helper.ts";

function normalizedProcessName(appName: string): string {
  return appName.toLowerCase().replace(/\.exe$/i, "");
}

function classifyBrowser(
  appName: string,
): false | "chrome" | "edge" | "brave" | "firefox" | "vivaldi" | "opera" {
  switch (normalizedProcessName(appName)) {
    case "chrome":
    case "chromium":
      return "chrome";
    case "msedge":
    case "edge":
      return "edge";
    case "brave":
    case "brave-browser":
      return "brave";
    case "firefox":
      return "firefox";
    case "vivaldi":
      return "vivaldi";
    case "opera":
    case "opera_gx":
      return "opera";
    default:
      return false;
  }
}

export const windowsBackend: ComputerUsePlatformBackend = {
  ...createHelperBackend({
    name: "windows",
    label: "Windows",
    platform: "win32",
    protocolVersion: WINDOWS_HELPER_PROTOCOL_VERSION,
    helper: windowsHelper,
    roots: { supportsSheets: false, bundleId: (raw) => raw.bundleId },
    readTextCommand: "uiaReadText",
    waitForCommand: "uiaWaitFor",
  }),
  isBrowserApp(appName: string): boolean {
    return classifyBrowser(appName) !== false;
  },
  isChromeFamilyApp(appName: string): boolean {
    return (
      classifyBrowser(appName) === "chrome" ||
      classifyBrowser(appName) === "edge" ||
      classifyBrowser(appName) === "brave"
    );
  },
  managedBrowserExecutableCandidates(browser: ManagedBrowserKind): string[] {
    const installCandidates =
      browser === "helium"
        ? [
            process.env.LOCALAPPDATA &&
              path.join(process.env.LOCALAPPDATA, "Helium", "Application", "helium.exe"),
            process.env.PROGRAMFILES &&
              path.join(process.env.PROGRAMFILES, "Helium", "Application", "helium.exe"),
          ]
        : [
            process.env.LOCALAPPDATA &&
              path.join(process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe"),
            process.env.PROGRAMFILES &&
              path.join(process.env.PROGRAMFILES, "Google", "Chrome", "Application", "chrome.exe"),
            process.env["PROGRAMFILES(X86)"] &&
              path.join(
                process.env["PROGRAMFILES(X86)"],
                "Google",
                "Chrome",
                "Application",
                "chrome.exe",
              ),
          ];
    const pathNames = browser === "helium" ? ["helium.exe"] : ["chrome.exe"];
    return [
      ...new Set([
        ...installCandidates.filter((candidate): candidate is string => Boolean(candidate)),
        ...executableCandidatesOnPath(pathNames),
      ]),
    ];
  },
};
