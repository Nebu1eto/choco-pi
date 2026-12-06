import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { claimCodeModeHost, probeCodeModeHostOwner } from "./host-slot.ts";

export const CODE_MODE_PACKAGE_NAME = "choco-pi-code-mode";

export default async function codeModeExtension(pi: ExtensionAPI): Promise<void> {
  if (probeCodeModeHostOwner(pi)) return;
  const release = claimCodeModeHost(pi, { kind: "standalone", name: CODE_MODE_PACKAGE_NAME });
  try {
    const { registerStandaloneCodeMode } = await import("./standalone.ts");
    await registerStandaloneCodeMode(pi);
  } catch (error) {
    release();
    throw error;
  }
}
