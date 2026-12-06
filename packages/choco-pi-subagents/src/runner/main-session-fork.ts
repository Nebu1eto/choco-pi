import type { Api, Model } from "@earendil-works/pi-ai";
import { type ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "../types.ts";

export interface MainSessionFork {
  sessionManager: SessionManager;
  systemPrompt: string;
  model: Model<Api> | undefined;
  thinkingLevel: ThinkingLevel | undefined;
  capturedAt: number;
}

export function captureMainSessionFork(ctx: ExtensionContext): MainSessionFork {
  const parent = ctx.sessionManager;
  const fork = SessionManager.inMemory(
    ctx.cwd,
    { parentSession: parent.getSessionFile?.() },
    parent.getBranch(),
  );

  return {
    sessionManager: fork,
    systemPrompt: ctx.getSystemPrompt(),
    model: ctx.model,
    thinkingLevel: ctx.thinkingLevel === "off" ? undefined : ctx.thinkingLevel,
    capturedAt: Date.now(),
  };
}
