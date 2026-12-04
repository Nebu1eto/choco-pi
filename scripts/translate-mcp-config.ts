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
import {
  isJsonRecord,
  isString,
  type JsonValue,
} from "../profile/extensions/lib/runtime-values.ts";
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
const builtinServer = obj({
  ...common,
  oauth: opt(oauth),
  auth: opt(obj({ provider: str({ minLength: 1 }) })),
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
  auth: opt(union([oneOf(["oauth", "bearer", false]), obj({ provider: str({ minLength: 1 }) })])),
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

export function translateMcpConfig(
  raw: LegacyConfig,
  options: McpTranslationOptions = {},
): McpTranslation {
  const notices: string[] = [];
  const skip = new Set(options.skip ?? []);
  for (const name of skip) {
    if (!Object.hasOwn(raw.mcpServers, name))
      throw new McpTranslationError(`Cannot skip unknown server ${name}`);
    notices.push(`Skipped server ${name}: not translated; configure it manually for Pi`);
  }
  const droppedSettings = Object.keys(raw.settings ?? {});
  if (droppedSettings.length) {
    notices.push(
      `Dropped adapter-only top-level settings (no built-in equivalent): ${droppedSettings.join(", ")}`,
    );
  }
  const servers = Object.fromEntries(
    Object.entries(raw.mcpServers)
      .filter(([name]) => !skip.has(name))
      .map(([name, server]) => {
        const fields = unsupported.filter((field) => Object.hasOwn(server, field));
        if (fields.length)
          throw new McpTranslationError(`Unsupported fields for ${name}: ${fields.join(", ")}`);
        const {
          auth,
          bearerToken,
          protocolVersion,
          disabled,
          requestTimeoutMs,
          oauth: oldOauth,
          ...rest
        } = server;
        const translated = { ...rest };
        for (const field of unsupported) Reflect.deleteProperty(translated, field);
        if (protocolVersion === STATELESS_PROTOCOL) {
          if (rest.protocol !== undefined && rest.protocol !== STATELESS_PROTOCOL)
            throw new McpTranslationError(`Conflicting protocol and protocolVersion for ${name}`);
          translated.protocol = STATELESS_PROTOCOL;
        }
        if (disabled !== undefined) translated.enabled = !disabled;
        if (requestTimeoutMs !== undefined) translated.timeout = requestTimeoutMs / 1000;
        if (auth === "bearer") {
          if (!bearerToken || !server.url)
            throw new McpTranslationError(
              `Bearer authentication for ${name} requires bearerToken and url`,
            );
          if (
            Object.keys(server.headers ?? {}).some((key) => key.toLowerCase() === "authorization")
          )
            throw new McpTranslationError(`Conflicting Authorization header for ${name}`);
          const authorization = bearerToken.startsWith("!!")
            ? `Bearer ${bearerToken.slice(1)}`
            : bearerToken.startsWith("!")
              ? `!echo Bearer $(${bearerToken.slice(1)})`
              : `Bearer ${bearerToken}`;
          if (authorization.startsWith("!"))
            notices.push(`Wrapped the token command for ${name} so Pi runs it as the whole header`);
          translated.headers = {
            ...server.headers,
            Authorization: authorization,
          };
        } else if (bearerToken !== undefined)
          throw new McpTranslationError(`Unsupported bearerToken without bearer auth for ${name}`);
        if (auth instanceof Object) Object.assign(translated, { auth });
        if (oldOauth === false || auth === false) {
          notices.push(
            `Dropped explicit auth/OAuth disablement for ${name}: Pi only starts OAuth on a 401 challenge`,
          );
        }
        if (auth === "bearer" && oldOauth)
          throw new McpTranslationError(`Conflicting bearer and OAuth authentication for ${name}`);
        if (oldOauth || auth === "oauth") {
          if (!server.url) throw new McpTranslationError(`OAuth for ${name} requires url`);
          const config = oldOauth || {};
          for (const field of [
            "authorizationParams",
            "clientUri",
            "logoUri",
            "skipIssuerMetadataValidation",
          ]) {
            if (Object.hasOwn(config, field))
              throw new McpTranslationError(`Unsupported OAuth field for ${name}: ${field}`);
          }
          if ("grantType" in config && config.grantType !== "authorization_code")
            throw new McpTranslationError(`Unsupported OAuth grantType for ${name}`);
          const {
            grantType: _grant,
            redirectUri,
            ...remaining
          } = "grantType" in config || "redirectUri" in config
            ? config
            : { ...config, grantType: undefined, redirectUri: undefined };
          const mapped = { ...remaining };
          if (redirectUri !== undefined) Object.assign(mapped, { callbackUrl: redirectUri });
          else if (
            mapped.clientId !== undefined &&
            !Object.hasOwn(config, "callbackUrl") &&
            !Object.hasOwn(config, "callbackPort")
          ) {
            Object.assign(mapped, { callbackUrl: legacyCallbackUrl() });
            notices.push(
              `Pinned oauth.callbackUrl for ${name} to the adapter's registered redirect URI`,
            );
          }
          Object.assign(translated, { oauth: mapped });
        }
        return [name, translated];
      }),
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

function validateBuiltinConfig(config: BuiltinConfig, allowOverrides: boolean): void {
  for (const [name, server] of Object.entries(config.mcpServers)) {
    if (server.url) {
      const misplaced = stdioOnlyFields.filter((field) => Object.hasOwn(server, field));
      if (misplaced.length)
        throw new McpTranslationError(
          `Stdio-only fields for HTTP server ${name}: ${misplaced.join(", ")}`,
        );
      if (server.type === "stdio")
        throw new McpTranslationError(`Invalid transport type for ${name}`);
      if (!URL.canParse(server.url) || !["http:", "https:"].includes(new URL(server.url).protocol))
        throw new McpTranslationError(`Invalid HTTP URL for ${name}`);
      if (
        server.auth &&
        new URL(server.url).protocol !== "https:" &&
        !["localhost", "127.0.0.1", "[::1]"].includes(new URL(server.url).hostname)
      )
        throw new McpTranslationError(
          `Provider authentication requires HTTPS or loopback for ${name}`,
        );
      const config = server.oauth;
      if (config?.clientName !== undefined && !config.clientName.trim())
        throw new McpTranslationError(`Invalid OAuth clientName for ${name}`);
      if (
        config?.clientRegistration === "cimd" &&
        (config.clientId !== undefined || config.clientName !== undefined)
      )
        throw new McpTranslationError(`Conflicting OAuth CIMD fields for ${name}`);
      const metadata = config?.authServerMetadataUrl;
      if (metadata !== undefined) {
        if (!URL.canParse(metadata))
          throw new McpTranslationError(`Invalid OAuth authServerMetadataUrl for ${name}`);
        const url = new URL(metadata);
        if (
          url.protocol !== "https:" &&
          !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
        )
          throw new McpTranslationError(`Invalid OAuth authServerMetadataUrl for ${name}`);
      }
      const callback = config?.callbackUrl;
      if (callback !== undefined) {
        if (!URL.canParse(callback))
          throw new McpTranslationError(`Invalid OAuth callbackUrl for ${name}`);
        const url = new URL(callback);
        if (
          url.protocol !== "http:" ||
          !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
          url.search ||
          url.hash
        )
          throw new McpTranslationError(`Invalid OAuth callbackUrl for ${name}`);
        if (
          url.port &&
          config?.callbackPort !== undefined &&
          Number(url.port) !== config.callbackPort
        )
          throw new McpTranslationError(`Conflicting OAuth callback port for ${name}`);
        if (
          config?.clientRegistration === "cimd" &&
          (url.hostname === "[::1]" || url.pathname !== "/callback")
        )
          throw new McpTranslationError(`Invalid OAuth CIMD callbackUrl for ${name}`);
      }
    } else {
      if (allowOverrides && Object.keys(server).every((key) => overrideFields.includes(key)))
        continue;
      if (!server.command) throw new McpTranslationError(`Server ${name} requires command or url`);
      const misplaced = httpOnlyFields.filter((field) => Object.hasOwn(server, field));
      if (misplaced.length)
        throw new McpTranslationError(
          `HTTP-only fields for stdio server ${name}: ${misplaced.join(", ")}`,
        );
      if (server.type !== undefined && server.type !== "stdio")
        throw new McpTranslationError(`Invalid transport type for ${name}`);
    }
  }
}

function redact(value: JsonValue): JsonValue {
  if (isString(value)) return "[REDACTED]";
  if (Array.isArray(value)) return value.map(redact);
  if (isJsonRecord(value))
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redact(entry)]));
  return value;
}

export async function translateMcpFile(
  path: string,
  apply = false,
  options: McpTranslationOptions = {},
): Promise<string> {
  const file = resolve(path);
  const source = await readFile(file, "utf8");
  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch {
    throw new McpTranslationError("Invalid MCP JSON (values withheld)");
  }
  if (isJsonRecord(raw) && Object.hasOwn(raw, "$schema") && isBuiltinConfig(raw)) {
    validateBuiltinConfig(raw, true);
    return "MCP configuration is already in Pi's built-in format; nothing to translate.";
  }
  if (!isJsonRecord(raw) || !isLegacyConfig(raw))
    throw new McpTranslationError("Invalid legacy MCP configuration shape (values withheld)");
  const { config: translated, notices } = translateMcpConfig(raw, options);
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
    await unlink(temporary).catch((error) => {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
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
