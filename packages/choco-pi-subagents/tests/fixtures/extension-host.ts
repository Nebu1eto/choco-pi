import type { TestContext } from "node:test";
import type {
  AgentSession,
  ExtensionAPI,
  ExtensionContext,
  ExtensionFactory,
} from "@earendil-works/pi-coding-agent";

import { makeExtensionContext, modellessHost, sessionManagerWithId } from "../sdk-fixture.ts";
import { loadExtension, type LoadedExtension } from "./load-extension.ts";

export interface ExtensionHostOptions {
  sessionId: string;
  cwd?: string;
  overrides?: Partial<ExtensionAPI>;
}

export interface ExtensionHost extends LoadedExtension {
  ctx: ExtensionContext;
  session: AgentSession;
  start: () => Promise<void>;
  shutdown: () => Promise<void>;
}

export async function loadExtensionHost(
  t: TestContext,
  factory: ExtensionFactory,
  options: ExtensionHostOptions,
): Promise<ExtensionHost> {
  const sdk = await modellessHost(t);
  const cwd = options.cwd ?? process.cwd();
  const ctx = makeExtensionContext(sdk.ctx, {
    cwd,
    sessionManager: sessionManagerWithId(cwd, options.sessionId),
  });
  const loaded = await loadExtension(factory, options.overrides);
  const emit = async (name: string, event: { type: string; reason: string }) => {
    const handler = loaded.handlers.get(name);
    if (!handler) throw new Error(`the extension registered no ${name} handler`);
    await handler(event, ctx);
  };
  return {
    ...loaded,
    ctx,
    session: sdk.session,
    start: () => emit("session_start", { type: "session_start", reason: "startup" }),
    shutdown: () => emit("session_shutdown", { type: "session_shutdown", reason: "quit" }),
  };
}
