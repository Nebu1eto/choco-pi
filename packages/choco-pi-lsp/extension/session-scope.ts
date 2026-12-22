import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { resetLSPService } from "../clients/lsp/index.ts";
import {
  type ProjectTrustGrant,
  readProjectTrustFromContext,
  runWithProjectTrust,
  sessionTrustState,
} from "../clients/project-trust.ts";
import type { RuntimeCoordinator } from "../clients/runtime-coordinator.ts";
import { isObjectRecord, isString } from "../clients/runtime-guards.ts";
import type { RuntimeValue } from "../tools/runtime-values.ts";
import { getStableSessionId } from "./shared.ts";

function contextCwd(ctx: RuntimeValue): string {
  return isObjectRecord(ctx) && isString(ctx.cwd) ? ctx.cwd : process.cwd();
}

function readTrustGrant(ctx: RuntimeValue): ProjectTrustGrant {
  const sessionId = getStableSessionId(ctx);
  const grant = { sessionId, state: readProjectTrustFromContext(ctx), projectDir: contextCwd(ctx) };
  if (sessionTrustState(sessionId) === "trusted" && grant.state !== "trusted") {
    resetLSPService({ fast: true, reason: "project_trust_revoked" });
  }
  return grant;
}

export function runWithSessionTrust<T>(ctx: RuntimeValue, fn: () => T): T {
  return runWithProjectTrust(readTrustGrant(ctx), fn);
}

type RegisteredCommand = Parameters<ExtensionAPI["registerCommand"]>[1];

export function registerSessionCommand(
  pi: Pick<ExtensionAPI, "registerCommand">,
  name: string,
  command: RegisteredCommand,
): void {
  pi.registerCommand(name, {
    ...command,
    handler: (args, ctx) => runWithSessionTrust(ctx, () => command.handler(args, ctx)),
  });
}

export function runInSessionOf<T>(runtime: RuntimeCoordinator, ctx: RuntimeValue, fn: () => T): T {
  const grant = readTrustGrant(ctx);
  return runtime.runInSession(grant.sessionId, () => runWithProjectTrust(grant, fn));
}

export function bindSessionOf(
  runtime: RuntimeCoordinator,
  ctx: RuntimeValue,
): <T>(fn: () => T) => T {
  const runInTurn = runtime.bindCurrentSession();
  return (fn) => runInTurn(() => runWithProjectTrust(readTrustGrant(ctx), fn));
}
