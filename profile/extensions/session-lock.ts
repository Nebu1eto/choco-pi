import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  claimSession,
  type SessionClaimResult,
  type SessionHolder,
} from "@choco-pi/shared/session-lock";
import { createProcessSources } from "./lib/host-bridge/sources.ts";
import { piAgentDir } from "./lib/pi-paths.ts";

const SESSION_LOCK_STATUS_KEY = "choco-pi.session-lock";
const ROAM = "roam";

type Claimed = Extract<SessionClaimResult, { kind: "claimed" }>;

function heldMessage(holder: SessionHolder): string {
  const where = holder.host === ROAM ? "in Pi Roam" : "in another choco-pi";
  return `This session is open ${where} (process ${holder.pid}). Close it there first.`;
}

function refuse(ctx: ExtensionContext, holder: SessionHolder): void {
  const message = heldMessage(holder);
  if (ctx.mode === "rpc") {
    ctx.ui.setStatus(SESSION_LOCK_STATUS_KEY, JSON.stringify({ schema: 1, holder, message }));
  } else {
    process.exitCode = 1;
    process.once("exit", () => process.stderr.write(`${message}\n`));
  }
  ctx.shutdown();
}

export default function sessionLock(pi: ExtensionAPI): void {
  const host = process.env.CHOCO_PI_HOST ?? null;
  const sources = createProcessSources();
  const loadedInChild = sources.inChildLoad();
  let claimed: Claimed | undefined;
  let refused = false;

  const claim = (sessionFile: string): Promise<SessionClaimResult> =>
    claimSession({
      directory: path.join(piAgentDir(), "choco-pi", "session-locks"),
      sessionFile,
      host,
      excludes: (holder) => host === ROAM || holder.host === ROAM,
    });

  const release = async (): Promise<void> => {
    const current = claimed;
    claimed = undefined;
    await current?.release();
  };

  pi.on("session_start", async (_event, ctx) => {
    if (loadedInChild || sources.isChildSession(ctx.sessionManager.getSessionId())) return;
    const sessionFile = ctx.sessionManager.getSessionFile();
    if (sessionFile === undefined) return;
    const result = await claim(sessionFile);
    if (result.kind === "claimed") {
      claimed = result;
      return;
    }
    refused = true;
    refuse(ctx, result.holder);
  });
  pi.on("session_before_switch", async (event, ctx) => {
    if (event.targetSessionFile === undefined) return undefined;
    const result = await claim(event.targetSessionFile);
    if (result.kind === "claimed") {
      await result.release();
      return undefined;
    }
    ctx.ui.notify(heldMessage(result.holder), "warning");
    return { cancel: true };
  });
  pi.on("input", () => (refused ? { action: "handled" } : { action: "continue" }));
  pi.on("session_shutdown", release);
}
