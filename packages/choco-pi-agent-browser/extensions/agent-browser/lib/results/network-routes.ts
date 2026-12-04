import type { RuntimeValue } from "@choco-pi/shared/runtime-values";

import { hasRuntimeType, isRecord } from "../parsing.ts";
import { redactSensitiveText } from "../runtime.ts";
import type { NetworkRouteDiagnostic, NetworkRouteRecord } from "./contracts.ts";
import { getStringRecordField, isApiLikeNetworkRequest } from "./network.ts";

function getArrayField<Value>(data: Record<string, Value>, key: string): Value[] | undefined {
  const value = data[key];
  return Array.isArray(value) ? value : undefined;
}

function networkRoutePatternMatchesUrl(pattern: string, url: string): boolean {
  if (pattern === url) return true;
  if (pattern.includes("*")) {
    const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
    return new RegExp(`^${escaped}$`).test(url);
  }
  return pattern.length >= 4 && url.includes(pattern);
}

function getSafeRequestId<Value>(item: Record<string, Value>): string | undefined {
  const requestId = getStringRecordField(item, "requestId") ?? getStringRecordField(item, "id");
  if (!requestId || redactSensitiveText(requestId) !== requestId) return undefined;
  return requestId;
}

function getRouteDiagnosticReason<Value>(
  item: Record<string, Value>,
  route: NetworkRouteRecord,
): NetworkRouteDiagnostic["reason"] | undefined {
  const statusMissing = !hasRuntimeType(item.status, "number");
  const error =
    getStringRecordField(item, "error") ??
    getStringRecordField(item, "failureText") ??
    getStringRecordField(item, "errorText");
  if (error && /(?:cors|cross-origin|preflight|access-control-allow-origin)/i.test(error))
    return "cors-likely-routed-request";
  if (statusMissing && isApiLikeNetworkRequest(item)) return "pending-routed-request";
  if (
    route.mode !== "abort" &&
    ((hasRuntimeType(item.status, "number") && item.status >= 400) ||
      item.failed === true ||
      error !== undefined)
  )
    return "unfulfilled-routed-request";
  return undefined;
}

export function getNetworkRouteMode(args: string[]): NetworkRouteRecord["mode"] {
  if (args.includes("--abort")) return "abort";
  if (args.includes("--body")) return "body";
  return "handler";
}

export function applyNetworkRouteRecords(
  routes: NetworkRouteRecord[] | undefined,
  commandTokens: string[] | undefined,
  succeeded: boolean,
): NetworkRouteRecord[] | undefined {
  if (!succeeded || commandTokens?.[0] !== "network") return routes;
  const subcommand = commandTokens[1];
  if (subcommand !== "route" && subcommand !== "unroute") return routes;
  const existing = routes ?? [];
  const pattern = commandTokens[2];
  if (subcommand === "route" && pattern)
    return [
      ...existing.filter((route) => route.pattern !== pattern),
      { mode: getNetworkRouteMode(commandTokens), pattern },
    ];
  if (!pattern) return undefined;
  const next = existing.filter((route) => route.pattern !== pattern);
  return next.length > 0 ? next : undefined;
}

function describeRouteDiagnostic(
  reason: NetworkRouteDiagnostic["reason"],
  requestLabel: string,
  routePattern: string,
): string {
  if (reason === "cors-likely-routed-request")
    return `Routed request ${requestLabel} looks CORS/preflight-related for route ${routePattern}.`;
  if (reason === "unfulfilled-routed-request")
    return `Routed request ${requestLabel} failed instead of returning the configured route ${routePattern}.`;
  return `Routed request ${requestLabel} is still pending/no-status for route ${routePattern}.`;
}

function buildRequestRouteDiagnostic(
  item: RuntimeValue,
  routes: NetworkRouteRecord[],
): NetworkRouteDiagnostic | undefined {
  if (!isRecord(item)) return undefined;
  const url = getStringRecordField(item, "url");
  if (!url) return undefined;
  const route = routes.find((candidate) => networkRoutePatternMatchesUrl(candidate.pattern, url));
  if (!route) return undefined;
  const reason = getRouteDiagnosticReason(item, route);
  if (!reason) return undefined;
  const requestId = getSafeRequestId(item);
  const requestUrl = redactSensitiveText(url);
  const routePattern = redactSensitiveText(route.pattern);
  const summary = describeRouteDiagnostic(reason, requestId ?? requestUrl, routePattern);
  return requestId
    ? { mode: route.mode, reason, requestId, requestUrl, routePattern, summary }
    : { mode: route.mode, reason, requestUrl, routePattern, summary };
}

export function buildNetworkRouteDiagnostics(
  data: RuntimeValue,
  routes: NetworkRouteRecord[] | undefined,
): NetworkRouteDiagnostic[] | undefined {
  if (!routes || routes.length === 0 || !isRecord(data)) return undefined;
  const requests = getArrayField(data, "requests");
  if (!requests) return undefined;
  const diagnostics: NetworkRouteDiagnostic[] = [];
  for (const item of requests) {
    const diagnostic = buildRequestRouteDiagnostic(item, routes);
    if (diagnostic) diagnostics.push(diagnostic);
  }
  return diagnostics.length > 0 ? diagnostics.slice(0, 5) : undefined;
}
