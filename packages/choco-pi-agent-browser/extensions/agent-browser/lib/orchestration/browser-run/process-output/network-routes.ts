import { isCloseCommand } from "../../../command-taxonomy.ts";
import { hasRuntimeType, isRecord, isRuntimeArray, type RuntimeValue } from "../../../parsing.ts";
import type { AgentBrowserEnvelope, NetworkRouteRecord } from "../../../results/contracts.ts";
import { applyNetworkRouteRecords } from "../../../results/network-routes.ts";
import { extractUpstreamCommandTokens } from "../../../runtime.ts";

type RoutesBySession = Map<string, NetworkRouteRecord[]>;

function setNetworkRouteState(options: {
  routes?: NetworkRouteRecord[];
  routesBySession: RoutesBySession;
  sessionName: string | undefined;
}): RoutesBySession {
  if (!options.sessionName) return options.routesBySession;
  const previousRoutes = options.routesBySession.get(options.sessionName);
  if (options.routes === previousRoutes) return options.routesBySession;
  const next = new Map(options.routesBySession);
  if (options.routes && options.routes.length > 0) next.set(options.sessionName, options.routes);
  else next.delete(options.sessionName);
  return next;
}

export function applyNetworkRouteState(options: {
  commandTokens: string[];
  routesBySession: RoutesBySession;
  sessionName: string | undefined;
  succeeded: boolean;
}): RoutesBySession {
  const routes = options.sessionName
    ? applyNetworkRouteRecords(
        options.routesBySession.get(options.sessionName),
        options.commandTokens,
        options.succeeded,
      )
    : undefined;
  return setNetworkRouteState({
    routes,
    routesBySession: options.routesBySession,
    sessionName: options.sessionName,
  });
}

function readBatchStepCommand(item: RuntimeValue): string[] | undefined {
  if (
    !isRecord(item) ||
    !isRuntimeArray(item.command) ||
    !item.command.every((token: RuntimeValue): token is string => hasRuntimeType(token, "string"))
  )
    return undefined;
  return item.command;
}

function applyBatchStepRoutes(
  routes: NetworkRouteRecord[] | undefined,
  item: RuntimeValue,
): NetworkRouteRecord[] | undefined {
  const command = readBatchStepCommand(item);
  if (!command || !isRecord(item)) return routes;
  const commandTokens = extractUpstreamCommandTokens(command);
  const stepSucceeded = item.success !== false;
  if (stepSucceeded && isCloseCommand(commandTokens[0])) return undefined;
  return applyNetworkRouteRecords(routes, commandTokens, stepSucceeded);
}

export function applyBatchNetworkRouteState(options: {
  data: AgentBrowserEnvelope["data"];
  routesBySession: RoutesBySession;
  sessionName: string | undefined;
  succeeded: boolean;
}): RoutesBySession {
  if (!options.succeeded || !options.sessionName || !isRuntimeArray(options.data))
    return options.routesBySession;
  let routes = options.routesBySession.get(options.sessionName);
  for (const item of options.data) routes = applyBatchStepRoutes(routes, item);
  return setNetworkRouteState({
    routes,
    routesBySession: options.routesBySession,
    sessionName: options.sessionName,
  });
}
