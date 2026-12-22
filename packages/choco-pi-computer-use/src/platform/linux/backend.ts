import os from "node:os";
import path from "node:path";
import { executableCandidatesOnPath } from "../browser-path.ts";
import { createHelperBackend } from "../helper-backend.ts";
import type { ComputerUsePlatformBackend, ManagedBrowserKind } from "../types.ts";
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

export const linuxBackend: ComputerUsePlatformBackend = {
  ...createHelperBackend({
    name: "linux",
    label: "Linux",
    platform: "linux",
    protocolVersion: LINUX_HELPER_PROTOCOL_VERSION,
    helper: linuxHelper,
    roots: { supportsSheets: true, bundleId: (raw) => raw.bundleId ?? raw.desktopId },
    readTextCommand: "atspiReadText",
    waitForCommand: "atspiWaitFor",
    assertUsable: (diagnostics) => {
      if (diagnostics.accessibility === false)
        throw new Error(
          "Linux accessibility is unavailable. Ensure AT-SPI is enabled and a D-Bus desktop accessibility bus is running.",
        );
    },
  }),
  isBrowserApp(appName: string): boolean {
    return classifyBrowser(appName) !== false;
  },
  isChromeFamilyApp(appName: string): boolean {
    return classifyBrowser(appName) === "chromium";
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
    return [...new Set([...installCandidates, ...executableCandidatesOnPath(pathNames)])];
  },
};
