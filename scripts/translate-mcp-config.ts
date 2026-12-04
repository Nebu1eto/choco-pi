import { open, readFile, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  arr,
  bool,
  compile,
  int,
  lit,
  map,
  num,
  obj,
  oneOf,
  opt,
  str,
  union,
  unknown,
  type Schema,
  type Static,
} from "@earendil-works/pi-schema";
import { jsonObjectOf, parseJsonValue, type JsonData } from "@choco-pi/shared/json";
import { isString } from "../profile/extensions/lib/runtime-values.ts";
import { piAgentDir, type PiPathEnv } from "../profile/extensions/lib/pi-paths.ts";

class McpTranslationError extends Error {}

export function defaultMcpConfigPath(
  env: PiPathEnv = process.env,
  home: string = homedir(),
): string {
  return resolve(piAgentDir(env, home), "mcp.json");
}

function patternMap<T>(pattern: string, value: Schema<T>): Schema<Record<string, T>> {
  return {
    type: "object",
    patternProperties: { [pattern]: value },
    additionalProperties: false,
  };
}

const strings = map(str());
const optionalString = opt(str());
const oauth = obj({
  clientId: optionalString,
  clientSecret: optionalString,
  scope: optionalString,
  clientName: optionalString,
  callbackUrl: optionalString,
  callbackPort: opt(int({ minimum: 1, maximum: 65535 })),
  clientRegistration: opt(oneOf(["auto", "dcr", "cimd"])),
  authServerMetadataUrl: optionalString,
});
const exposure = oneOf(["codemode", "deferred", "direct", "hidden", "codemode-deferred"]);
const STATELESS_PROTOCOL = "2026-07-28";
const MCP_SCHEMA_URL = "https://pi.dev/schemas/mcp.schema.json";
const common = {
  command: optionalString,
  args: opt(arr(str())),
  env: opt(strings),
  cwd: optionalString,
  url: optionalString,
  headers: opt(strings),
  type: opt(oneOf(["stdio", "http", "streamable-http"])),
  enabled: opt(bool()),
  timeout: opt(num({ exclusiveMinimum: 0 })),
  protocol: opt(oneOf(["auto", STATELESS_PROTOCOL])),
  exposure: opt(exposure),
  toolExposure: opt(map(exposure)),
  description: optionalString,
};
const topLevel = {
  $schema: optionalString,
  autoEnableCodemode: opt(bool()),
};
const stdioOnlyFields = ["command", "args", "env", "cwd"];
const httpOnlyFields = ["url", "headers", "oauth", "auth"];
const overrideFields = ["enabled", "exposure", "toolExposure"];
const providerAuth = obj({ provider: str({ minLength: 1 }) });
const isProviderAuth = compile(providerAuth).check;
const builtinServer = obj({
  ...common,
  oauth: opt(oauth),
  auth: opt(providerAuth),
});
const unsupported = [
  "directTools",
  "toolPrefix",
  "sampling",
  "elicitation",
  "oauthDir",
  "bearerTokenEnv",
  "socket",
  "requestHeadersCommand",
  "lifecycle",
  "idleTimeout",
  "exposeResources",
  "includeTools",
  "excludeTools",
  "searchKeywords",
  "approveTools",
  "debug",
  "trace",
  "httpTransport",
  "pluginDataDir",
  "literalEnv",
];
const legacyOauth = obj({
  clientId: optionalString,
  clientSecret: optionalString,
  scope: optionalString,
  clientName: optionalString,
  redirectUri: optionalString,
  grantType: opt(oneOf(["authorization_code", "client_credentials"])),
  authorizationParams: opt(strings),
  clientUri: optionalString,
  logoUri: optionalString,
  skipIssuerMetadataValidation: opt(bool()),
});
const legacyServer = obj({
  ...common,
  auth: opt(union([oneOf(["oauth", "bearer", false]), providerAuth])),
  oauth: opt(union([legacyOauth, oauth, lit(false)])),
  bearerToken: optionalString,
  protocolVersion: optionalString,
  disabled: opt(bool()),
  requestTimeoutMs: opt(num({ exclusiveMinimum: 0 })),
  ...Object.fromEntries(unsupported.map((field) => [field, opt(unknown())])),
});
const legacySchema = obj({
  ...topLevel,
  mcpServers: patternMap("^[A-Za-z0-9_-]+$", legacyServer),
  settings: opt(map(unknown())),
});
const builtinSchema = obj({
  ...topLevel,
  mcpServers: patternMap("^[A-Za-z0-9_-]+$", builtinServer),
});

type LegacyConfig = Static<typeof legacySchema>;
type BuiltinConfig = Static<typeof builtinSchema>;
const isLegacyConfig = compile(legacySchema).check;
const isBuiltinConfig = compile(builtinSchema).check;

const LEGACY_CALLBACK_PORT = 19876;

function legacyCallbackUrl(): string {
  const raw = process.env.MCP_OAUTH_CALLBACK_PORT;
  const parsed = raw === undefined ? Number.NaN : Number(raw);
  const port =
    Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : LEGACY_CALLBACK_PORT;
  return `http://localhost:${port}/callback`;
}

export type McpTranslation = Readonly<{
  config: BuiltinConfig;
  notices: readonly string[];
}>;

export type McpTranslationOptions = Readonly<{
  skip?: readonly string[];
}>;

type LegacyServer = LegacyConfig["mcpServers"][string];
type BuiltinServer = BuiltinConfig["mcpServers"][string];
type BuiltinOauth = NonNullable<BuiltinServer["oauth"]>;
type OauthInput = Partial<Static<typeof legacyOauth> & Static<typeof oauth>>;

const NO_OAUTH_CONFIG: OauthInput = {};

const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];
const UNSUPPORTED_OAUTH_FIELDS = [
  "authorizationParams",
  "clientUri",
  "logoUri",
  "skipIssuerMetadataValidation",
];

function skippedServers(raw: LegacyConfig, skip: ReadonlySet<string>, notices: string[]): void {
  for (const name of skip) {
    if (!Object.hasOwn(raw.mcpServers, name))
      throw new McpTranslationError(`Cannot skip unknown server ${name}`);
    notices.push(`Skipped server ${name}: not translated; configure it manually for Pi`);
  }
}

function bearerAuthorization(bearerToken: string): string {
  if (bearerToken.startsWith("!!")) return `Bearer ${bearerToken.slice(1)}`;
  if (bearerToken.startsWith("!")) return `!echo Bearer $(${bearerToken.slice(1)})`;
  return `Bearer ${bearerToken}`;
}

function applyProtocol(name: string, server: LegacyServer, translated: BuiltinServer): void {
  if (server.protocolVersion !== STATELESS_PROTOCOL) return;
  if (server.protocol !== undefined && server.protocol !== STATELESS_PROTOCOL)
    throw new McpTranslationError(`Conflicting protocol and protocolVersion for ${name}`);
  translated.protocol = STATELESS_PROTOCOL;
}

function applyBearerAuth(
  name: string,
  server: LegacyServer,
  translated: BuiltinServer,
  notices: string[],
): void {
  const bearerToken = server.bearerToken;
  if (server.auth !== "bearer") {
    if (bearerToken !== undefined)
      throw new McpTranslationError(`Unsupported bearerToken without bearer auth for ${name}`);
    return;
  }
  if (!bearerToken || !server.url)
    throw new McpTranslationError(`Bearer authentication for ${name} requires bearerToken and url`);
  if (Object.keys(server.headers ?? {}).some((key) => key.toLowerCase() === "authorization"))
    throw new McpTranslationError(`Conflicting Authorization header for ${name}`);
  const authorization = bearerAuthorization(bearerToken);
  if (authorization.startsWith("!"))
    notices.push(`Wrapped the token command for ${name} so Pi runs it as the whole header`);
  translated.headers = { ...server.headers, Authorization: authorization };
}

function translateOauth(name: string, config: OauthInput, notices: string[]): BuiltinOauth {
  for (const field of UNSUPPORTED_OAUTH_FIELDS) {
    if (Object.hasOwn(config, field))
      throw new McpTranslationError(`Unsupported OAuth field for ${name}: ${field}`);
  }
  const {
    grantType,
    redirectUri,
    authorizationParams: _authorizationParams,
    clientUri: _clientUri,
    logoUri: _logoUri,
    skipIssuerMetadataValidation: _skipIssuerMetadataValidation,
    ...builtin
  } = config;
  if (grantType !== undefined && grantType !== "authorization_code")
    throw new McpTranslationError(`Unsupported OAuth grantType for ${name}`);
  const mapped: BuiltinOauth = { ...builtin };
  if (redirectUri !== undefined) {
    mapped.callbackUrl = redirectUri;
  } else if (
    mapped.clientId !== undefined &&
    config.callbackUrl === undefined &&
    config.callbackPort === undefined
  ) {
    mapped.callbackUrl = legacyCallbackUrl();
    notices.push(`Pinned oauth.callbackUrl for ${name} to the adapter's registered redirect URI`);
  }
  return mapped;
}

function applyOauth(
  name: string,
  server: LegacyServer,
  translated: BuiltinServer,
  notices: string[],
): void {
  const { auth, oauth: oldOauth } = server;
  if (oldOauth === false || auth === false) {
    notices.push(
      `Dropped explicit auth/OAuth disablement for ${name}: Pi only starts OAuth on a 401 challenge`,
    );
  }
  if (auth === "bearer" && oldOauth)
    throw new McpTranslationError(`Conflicting bearer and OAuth authentication for ${name}`);
  if (!oldOauth && auth !== "oauth") return;
  if (!server.url) throw new McpTranslationError(`OAuth for ${name} requires url`);
  const config = oldOauth === false || oldOauth === undefined ? NO_OAUTH_CONFIG : oldOauth;
  translated.oauth = translateOauth(name, config, notices);
}

function translateServer(
  name: string,
  server: LegacyServer,
  notices: string[],
): [string, BuiltinServer] {
  const fields = unsupported.filter((field) => Object.hasOwn(server, field));
  if (fields.length)
    throw new McpTranslationError(`Unsupported fields for ${name}: ${fields.join(", ")}`);
  const {
    auth,
    bearerToken: _bearerToken,
    protocolVersion: _protocolVersion,
    disabled,
    requestTimeoutMs,
    oauth: _oauth,
    ...rest
  } = server;
  const translated: BuiltinServer = { ...rest };
  applyProtocol(name, server, translated);
  if (disabled !== undefined) translated.enabled = !disabled;
  if (requestTimeoutMs !== undefined) translated.timeout = requestTimeoutMs / 1000;
  applyBearerAuth(name, server, translated, notices);
  if (isProviderAuth(auth)) translated.auth = auth;
  applyOauth(name, server, translated, notices);
  return [name, translated];
}

export function translateMcpConfig(
  raw: LegacyConfig,
  options: McpTranslationOptions = {},
): McpTranslation {
  const notices: string[] = [];
  const skip = new Set(options.skip ?? []);
  skippedServers(raw, skip, notices);
  const droppedSettings = Object.keys(raw.settings ?? {});
  if (droppedSettings.length) {
    notices.push(
      `Dropped adapter-only top-level settings (no built-in equivalent): ${droppedSettings.join(", ")}`,
    );
  }
  const servers = Object.fromEntries(
    Object.entries(raw.mcpServers)
      .filter(([name]) => !skip.has(name))
      .map(([name, server]) => translateServer(name, server, notices)),
  );
  const result = {
    $schema: MCP_SCHEMA_URL,
    autoEnableCodemode: raw.autoEnableCodemode,
    mcpServers: servers,
  };
  if (result.autoEnableCodemode === undefined) Reflect.deleteProperty(result, "autoEnableCodemode");
  if (!isBuiltinConfig(result))
    throw new McpTranslationError(
      "Translated MCP configuration failed built-in schema validation (values withheld)",
    );
  validateBuiltinConfig(result, false);
  return { config: result, notices };
}

function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.includes(hostname);
}

function validateHttpTransport(name: string, server: BuiltinServer, url: string): void {
  const misplaced = stdioOnlyFields.filter((field) => Object.hasOwn(server, field));
  if (misplaced.length)
    throw new McpTranslationError(
      `Stdio-only fields for HTTP server ${name}: ${misplaced.join(", ")}`,
    );
  if (server.type === "stdio") throw new McpTranslationError(`Invalid transport type for ${name}`);
  if (!URL.canParse(url) || !["http:", "https:"].includes(new URL(url).protocol))
    throw new McpTranslationError(`Invalid HTTP URL for ${name}`);
  const parsed = new URL(url);
  if (server.auth && parsed.protocol !== "https:" && !isLoopbackHost(parsed.hostname))
    throw new McpTranslationError(`Provider authentication requires HTTPS or loopback for ${name}`);
}

function validateMetadataUrl(name: string, metadata: string): void {
  if (!URL.canParse(metadata))
    throw new McpTranslationError(`Invalid OAuth authServerMetadataUrl for ${name}`);
  const url = new URL(metadata);
  const loopbackHttp = url.protocol === "http:" && isLoopbackHost(url.hostname);
  if (url.protocol !== "https:" && !loopbackHttp)
    throw new McpTranslationError(`Invalid OAuth authServerMetadataUrl for ${name}`);
}

function validateCallbackUrl(name: string, config: BuiltinOauth, callback: string): void {
  if (!URL.canParse(callback))
    throw new McpTranslationError(`Invalid OAuth callbackUrl for ${name}`);
  const url = new URL(callback);
  if (url.protocol !== "http:" || !isLoopbackHost(url.hostname) || url.search || url.hash)
    throw new McpTranslationError(`Invalid OAuth callbackUrl for ${name}`);
  if (url.port && config.callbackPort !== undefined && Number(url.port) !== config.callbackPort)
    throw new McpTranslationError(`Conflicting OAuth callback port for ${name}`);
  if (
    config.clientRegistration === "cimd" &&
    (url.hostname === "[::1]" || url.pathname !== "/callback")
  )
    throw new McpTranslationError(`Invalid OAuth CIMD callbackUrl for ${name}`);
}

function validateOauthConfig(name: string, config: BuiltinOauth | undefined): void {
  if (config === undefined) return;
  if (config.clientName !== undefined && !config.clientName.trim())
    throw new McpTranslationError(`Invalid OAuth clientName for ${name}`);
  if (
    config.clientRegistration === "cimd" &&
    (config.clientId !== undefined || config.clientName !== undefined)
  )
    throw new McpTranslationError(`Conflicting OAuth CIMD fields for ${name}`);
  if (config.authServerMetadataUrl !== undefined)
    validateMetadataUrl(name, config.authServerMetadataUrl);
  if (config.callbackUrl !== undefined) validateCallbackUrl(name, config, config.callbackUrl);
}

function validateStdioServer(name: string, server: BuiltinServer, allowOverrides: boolean): void {
  if (allowOverrides && Object.keys(server).every((key) => overrideFields.includes(key))) return;
  if (!server.command) throw new McpTranslationError(`Server ${name} requires command or url`);
  const misplaced = httpOnlyFields.filter((field) => Object.hasOwn(server, field));
  if (misplaced.length)
    throw new McpTranslationError(
      `HTTP-only fields for stdio server ${name}: ${misplaced.join(", ")}`,
    );
  if (server.type !== undefined && server.type !== "stdio")
    throw new McpTranslationError(`Invalid transport type for ${name}`);
}

function validateBuiltinConfig(config: BuiltinConfig, allowOverrides: boolean): void {
  for (const [name, server] of Object.entries(config.mcpServers)) {
    if (!server.url) {
      validateStdioServer(name, server, allowOverrides);
      continue;
    }
    validateHttpTransport(name, server, server.url);
    validateOauthConfig(name, server.oauth);
  }
}

function redact(value: JsonData): JsonData {
  if (isString(value)) return "[REDACTED]";
  if (Array.isArray(value)) return value.map(redact);
  const record = jsonObjectOf(value);
  if (record)
    return Object.fromEntries(Object.entries(record).map(([key, entry]) => [key, redact(entry)]));
  return value;
}

export async function translateMcpFile(
  path: string,
  apply = false,
  options: McpTranslationOptions = {},
): Promise<string> {
  const file = resolve(path);
  const source = await readFile(file, "utf8");
  let raw: JsonData;
  try {
    raw = parseJsonValue(source);
  } catch {
    throw new McpTranslationError("Invalid MCP JSON (values withheld)");
  }
  const document = jsonObjectOf(raw);
  if (document && Object.hasOwn(document, "$schema") && isBuiltinConfig(document)) {
    validateBuiltinConfig(document, true);
    return "MCP configuration is already in Pi's built-in format; nothing to translate.";
  }
  if (!document || !isLegacyConfig(document))
    throw new McpTranslationError("Invalid legacy MCP configuration shape (values withheld)");
  const { config: translated, notices } = translateMcpConfig(document, options);
  const noticeText = notices.length ? `${notices.join("\n")}\n` : "";
  const diff = `${noticeText}DRY-RUN structural diff (all string values redacted)\n- ${JSON.stringify(redact(raw), null, 2)}\n+ ${JSON.stringify(redact(translated), null, 2)}`;
  if (!apply) return diff;
  if ((await readFile(file, "utf8")) !== source)
    throw new McpTranslationError("MCP configuration changed during translation; retry");
  const suffix = `${new Date().toISOString().replaceAll(":", "-")}-${process.pid}`;
  const backup = `${file}.${suffix}.bak`;
  const temporary = `${file}.${suffix}.tmp`;
  const backupHandle = await open(backup, "wx", 0o600);
  try {
    await backupHandle.writeFile(source);
  } finally {
    await backupHandle.close();
  }
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(`${JSON.stringify(translated, null, 2)}\n`);
    } finally {
      await handle.close();
    }
    if ((await readFile(file, "utf8")) !== source)
      throw new McpTranslationError("MCP configuration changed during translation; retry");
    await rename(temporary, file);
  } finally {
    await unlink(temporary).catch((cause: unknown) => {
      if (!(cause instanceof Error && "code" in cause && cause.code === "ENOENT")) throw cause;
    });
  }
  return `${diff}\nApplied; timestamped backup created next to the configuration.`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const fileIndex = args.indexOf("--file");
  const path = fileIndex < 0 ? defaultMcpConfigPath() : args[fileIndex + 1];
  const skip: string[] = [];
  const valueIndexes = new Set<number>();
  if (fileIndex >= 0) valueIndexes.add(fileIndex + 1);
  args.forEach((arg, index) => {
    if (arg !== "--skip") return;
    const value = args[index + 1];
    if (value !== undefined && !value.startsWith("--")) {
      skip.push(value);
      valueIndexes.add(index + 1);
    }
  });
  const valid = args.every(
    (arg, index) =>
      arg === "--apply" ||
      arg === "--file" ||
      arg === "--skip" ||
      (valueIndexes.has(index) && !arg.startsWith("--")),
  );
  const skipCount = args.filter((arg) => arg === "--skip").length;
  if (!path || !valid || skipCount !== skip.length) {
    console.error(
      "Usage: node scripts/translate-mcp-config.ts [--file path] [--skip server]... [--apply]",
    );
    process.exitCode = 1;
  } else {
    try {
      console.log(await translateMcpFile(path, args.includes("--apply"), { skip }));
    } catch (error) {
      console.error(
        error instanceof McpTranslationError
          ? error.message
          : "MCP translation failed (filesystem details and values withheld).",
      );
      process.exitCode = 1;
    }
  }
}
