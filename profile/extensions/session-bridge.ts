import {
  createAgentSession,
  SessionManager,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  installAgentTools as registerAgentTools,
  installUserCommands,
} from "./lib/session-bridge/commands-and-tools.ts";
import { installLiveSessionBridge } from "./lib/session-bridge/live-bridge.ts";
import {
  managedSessionSnapshot,
  manageSession,
  resolveEffort,
  resolveModel,
  startManagedTask,
} from "./lib/session-bridge/sessions.ts";
import type { SessionSnapshot } from "./lib/session-bridge/types.ts";

export { installLiveSessionBridge } from "./lib/session-bridge/live-bridge.ts";
export { registerManagedSession } from "./lib/session-bridge/sessions.ts";
export type { LiveSessionBridgeDependencies } from "./lib/session-bridge/types.ts";

type ToolSurfaceModule = typeof import("./lib/tool-surface.ts");

let toolSurfaceModule: Promise<ToolSurfaceModule> | undefined;

function loadToolSurface(): Promise<ToolSurfaceModule> {
  toolSurfaceModule ??= import("./lib/tool-surface.ts").catch((cause: unknown) => {
    toolSurfaceModule = undefined;
    throw cause;
  });
  return toolSurfaceModule;
}

async function createIndependentSession(
  ctx: ExtensionContext,
  input: { initialPrompt: string; model?: string; effort?: string; name?: string },
): Promise<SessionSnapshot> {
  const initialPrompt = input.initialPrompt.trim();
  if (!initialPrompt) throw new Error("Initial prompt must not be empty.");
  const model = resolveModel(ctx, input.model);
  const effort = resolveEffort(input.effort, ctx.thinkingLevel);
  const cwd = ctx.cwd;
  const sessionManager = SessionManager.create(cwd);
  const { createToolSearchResourceLoader } = await loadToolSurface();
  const resourceLoader = await createToolSearchResourceLoader(cwd);
  const { session } = await createAgentSession({
    cwd,
    model,
    thinkingLevel: effort,
    sessionManager,
    resourceLoader,
  });

  try {
    await session.bindExtensions({ mode: "print" });
    if (input.name?.trim()) session.setSessionName(input.name.trim());
  } catch (error) {
    session.dispose();
    throw error;
  }

  const managed = manageSession(session);
  void startManagedTask(managed, () => session.sendUserMessage(initialPrompt)).catch(
    () => undefined,
  );

  return managedSessionSnapshot(managed);
}

export function installAgentTools(pi: ExtensionAPI): void {
  registerAgentTools(pi, createIndependentSession);
}

export default function sessionBridge(pi: ExtensionAPI): void {
  installAgentTools(pi);
  installUserCommands(pi, createIndependentSession);
  installLiveSessionBridge(pi);
}
