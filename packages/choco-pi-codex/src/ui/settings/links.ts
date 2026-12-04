import { spawn } from "node:child_process";

export const GITHUB_URL =
  "https://github.com/IgorWarzocha/howaboua-pi-stuff/tree/main/packages/pi-codex-conversion";
export const CHANGELOG_URL = `${GITHUB_URL}/CHANGELOG.md`;
export const DISCORD_URL = "https://discord.com/channels/1456806362351669492/1482388023994748948";
export const ISSUE_URL = "https://github.com/IgorWarzocha/howaboua-pi-stuff/issues/new";

export function openExternalUrl(url: string): void {
  const command = openCommandForPlatform(process.platform);
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  const child = spawn(command, args, { detached: true, stdio: "ignore" });
  child.on("error", (error) => {
    console.warn(`[pi-codex-conversion] Failed to open ${url}: ${error.message}`);
  });
  child.unref();
}

function openCommandForPlatform(platform: NodeJS.Platform): string {
  if (platform === "darwin") return "open";
  if (platform === "win32") return "cmd";
  return "xdg-open";
}
