import { homedir } from "node:os";
import { join } from "node:path";
import { agentSettingsPath } from "@choco-pi/shared/agent-settings";
import { legacyPiFallbacks, piAgentDir } from "@choco-pi/shared/pi-paths";
import { isStringValue } from "./value-guards.ts";

const LEGACY_CONFIG_FILE = "web-search.json";

export function getWebSearchConfigDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
): string {
  if (env.PI_CODING_AGENT_DIR) return env.PI_CODING_AGENT_DIR;
  const [legacyRoot] = legacyPiFallbacks(env, home);
  if (legacyRoot === undefined) return piAgentDir(env, home);
  if (env.XDG_CONFIG_HOME) return join(env.XDG_CONFIG_HOME, "pi");
  return legacyRoot;
}

export function getWebSearchAgentDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
): string {
  return piAgentDir(env, home);
}

export function getWebSearchConfigLocation(agentDir: string = getWebSearchAgentDir()): string {
  return `chocoPi.webSearch of ${agentSettingsPath(agentDir)}`;
}

export function getLegacyWebSearchConfigPaths(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
): readonly string[] {
  if (env.PI_CODING_AGENT_DIR) return [join(env.PI_CODING_AGENT_DIR, LEGACY_CONFIG_FILE)];
  const fallbackRoots = legacyPiFallbacks(env, home);
  if (fallbackRoots.length === 0) return [join(piAgentDir(env, home), LEGACY_CONFIG_FILE)];
  const roots = env.XDG_CONFIG_HOME
    ? [join(env.XDG_CONFIG_HOME, "pi"), ...fallbackRoots]
    : fallbackRoots;
  return roots.map((root) => join(root, LEGACY_CONFIG_FILE));
}

type ConfigValue = null | boolean | number | string | ConfigValue[] | ConfigObject;
interface ConfigObject {
  [key: string]: ConfigValue | undefined;
}

interface ApiBaseUrlOptions {
  configKey: string;
  configuredValue: unknown;
  defaultValue: string;
  environmentKey: string;
  environmentValue: string | undefined;
}

export function resolveApiBaseUrl(options: ApiBaseUrlOptions): string {
  const fromEnvironment = options.environmentValue !== undefined;
  const value = fromEnvironment ? options.environmentValue : options.configuredValue;
  if (value === undefined) return options.defaultValue;

  const source = fromEnvironment
    ? options.environmentKey
    : `${options.configKey} in ${getWebSearchConfigLocation()}`;
  const stringValue = isStringValue(value) ? value : "";
  if (stringValue.trim().length === 0) {
    throw new Error(`${source} must be an absolute HTTP(S) URL`);
  }

  let url: URL;
  try {
    url = new URL(stringValue.trim());
  } catch {
    throw new Error(`${source} must be an absolute HTTP(S) URL`);
  }
  if (url.protocol !== "https:") {
    throw new Error(`${source} must be an absolute HTTPS URL`);
  }
  if (url.username || url.password) {
    throw new Error(`${source} must not include credentials`);
  }
  if (url.search || url.hash) {
    throw new Error(`${source} must not include query parameters or fragments`);
  }

  url.search = "";
  url.hash = "";
  url.pathname = url.pathname.replace(/\/+$/, "");
  return url.toString().replace(/\/+$/, "");
}

const API_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const API_REQUEST_BODY_HEADERS = [
  "Content-Encoding",
  "Content-Language",
  "Content-Location",
  "Content-Type",
];
const MAX_API_REDIRECTS = 5;

export async function fetchWithCredentialRedirects(
  url: string,
  init: RequestInit,
  credentialHeaders: readonly string[],
): Promise<Response> {
  let current = new URL(url);
  let requestInit = init;

  for (let redirects = 0; ; redirects++) {
    const response = await fetch(current, { ...requestInit, redirect: "manual" });
    const next = apiRedirectTarget(response, current, redirects, url);
    if (!next) return response;
    requestInit = redirectedRequestInit(requestInit, response.status);
    if (next.origin !== current.origin) {
      requestInit = withoutHeaders(requestInit, credentialHeaders);
    }
    current = next;
  }
}

function apiRedirectTarget(
  response: Response,
  current: URL,
  redirects: number,
  originalUrl: string,
): URL | null {
  if (!API_REDIRECT_STATUSES.has(response.status)) return null;
  const location = response.headers.get("location");
  if (!location) return null;
  if (redirects === MAX_API_REDIRECTS) {
    throw new Error(`Too many API redirects from ${originalUrl}`);
  }
  const next = new URL(location, current);
  if (next.protocol !== "http:" && next.protocol !== "https:") {
    throw new Error(`API redirect from ${current.origin} must use HTTP(S)`);
  }
  return next;
}

function redirectDropsBody(status: number, method: string): boolean {
  if (status === 303) return method !== "GET" && method !== "HEAD";
  return (status === 301 || status === 302) && method === "POST";
}

function redirectedRequestInit(init: RequestInit, status: number): RequestInit {
  if (!redirectDropsBody(status, init.method?.toUpperCase() ?? "GET")) return init;
  const { body: _body, ...withoutBody } = withoutHeaders(init, API_REQUEST_BODY_HEADERS);
  return { ...withoutBody, method: "GET" };
}

function withoutHeaders(init: RequestInit, names: readonly string[]): RequestInit {
  const headers = new Headers(init.headers);
  for (const name of names) headers.delete(name);
  return { ...init, headers };
}
