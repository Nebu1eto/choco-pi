import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { compile, obj, opt, str } from "@earendil-works/pi-schema";
import { parseJsonValue } from "@choco-pi/shared/json";
import {
  createLifecycleOwner,
  rethrowUnlessStaleContext,
  type OwnerLease,
} from "./lib/lifecycle.ts";

const RETIRED_PROVIDER = "google";

export const RETIRED_GOOGLE_OAUTH_WARNING =
  "Google Antigravity is disabled in choco-pi. Its leftover Google sign-in blocks the Gemini API provider: run /logout and select Google, then set GEMINI_API_KEY or run /login google with an API key.";

const isAuthFile = compile(
  obj({ [RETIRED_PROVIDER]: opt(obj({ type: str() }, { open: true })) }, { open: true }),
).check;

export function storesRetiredGoogleOAuth(authJson: string): boolean {
  try {
    const parsed = parseJsonValue(authJson.replace(/^\uFEFF/u, ""));
    return isAuthFile(parsed) && parsed[RETIRED_PROVIDER]?.type === "oauth";
  } catch {
    return false;
  }
}

export function authFilePath(agentDir: string): string {
  return path.join(agentDir, "auth.json");
}

async function readAuthFile(agentDir: string): Promise<string | undefined> {
  try {
    return await readFile(authFilePath(agentDir), "utf8");
  } catch {
    return undefined;
  }
}

function activeProviderHandlesOAuth(ctx: ExtensionContext): boolean {
  return ctx.modelRegistry.getProvider(RETIRED_PROVIDER)?.auth.oauth !== undefined;
}

export default function googleAntigravityRetired(pi: ExtensionAPI): void {
  const owner = createLifecycleOwner<ExtensionContext>();
  let warned = false;

  const warnOnce = async (lease: OwnerLease<ExtensionContext>, agentDir: string) => {
    const text = await readAuthFile(agentDir);
    if (warned || !owner.isCurrent(lease)) return;
    if (text === undefined || !storesRetiredGoogleOAuth(text)) return;
    warned = true;
    lease.owner.ui.notify(RETIRED_GOOGLE_OAUTH_WARNING, "warning");
  };

  pi.on("session_start", (_event, ctx) => {
    const lease = owner.replace(ctx);
    if (warned || !ctx.hasUI) return;
    try {
      if (activeProviderHandlesOAuth(ctx)) return;
    } catch (error) {
      rethrowUnlessStaleContext(error);
      return;
    }
    void warnOnce(lease, getAgentDir()).catch(rethrowUnlessStaleContext);
  });
  pi.on("session_shutdown", () => {
    owner.invalidate();
  });
}
