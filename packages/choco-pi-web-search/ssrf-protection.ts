import { lookup as dnsLookup } from "node:dns/promises";
import net from "node:net";
import { getCachedWebSearchConfig, loadWebSearchConfig } from "./config-loader.ts";
import { getWebSearchConfigLocation } from "./utils.ts";
import { nonEmptyString } from "./value-guards.ts";
import {
  discardResponse,
  fetchApprovedRemoteUrl,
  type ApprovedAddress,
  type ApprovedRemoteUrl,
} from "./pinned-http.ts";

const DEFAULT_MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const LOOPBACK_ALLOW_RANGES = ["127.0.0.0/8", "::1", "::ffff:127.0.0.0/104"];

export type LookupAddress = { address: string; family: number };
export type Lookup = (hostname: string) => Promise<LookupAddress[]>;
type Fetch = typeof fetch;
type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;
interface JsonObject {
  [key: string]: JsonValue | undefined;
}

const WEB_SEARCH_CONFIG_LOCATION = getWebSearchConfigLocation();

function isJsonObject(value: JsonValue): value is JsonObject {
  return value !== null && Object.prototype.toString.call(value) === "[object Object]";
}

function isString(value: JsonValue): value is string {
  return Object.prototype.toString.call(value) === "[object String]" && Object(value) !== value;
}

function isBoolean(value: JsonValue): value is boolean {
  return value === true || value === false;
}

function isNumber(value: JsonValue): value is number {
  return Object.prototype.toString.call(value) === "[object Number]" && Object(value) !== value;
}

function jsonType(value: JsonValue): string {
  if (isString(value)) return "string";
  if (isBoolean(value)) return "boolean";
  if (isNumber(value)) return "number";
  return "object";
}

function loadConfigRoot(): JsonObject {
  return getCachedWebSearchConfig();
}

export interface SsrfConfig {
  allowRanges: string[];
  trustEnvProxy: boolean;
}

export interface DomainPolicy {
  allow: string[];
  deny: string[];
}

const DEFAULT_DOMAIN_POLICY: DomainPolicy = { allow: [], deny: [] };

export interface FetchPolicy {
  ssrf: SsrfConfig;
  domainPolicy: DomainPolicy;
}

export async function loadFreshFetchPolicy(): Promise<FetchPolicy> {
  const root = await loadWebSearchConfig({ fresh: true });
  return { ssrf: ssrfConfigOf(root), domainPolicy: domainPolicyOf(root) };
}

export function loadFetchContentDomainPolicy(): DomainPolicy {
  return domainPolicyOf(loadConfigRoot());
}

function domainPolicyOf(root: JsonObject): DomainPolicy {
  const fetchContent = root.fetchContent;
  if (fetchContent === undefined || fetchContent === null) return { ...DEFAULT_DOMAIN_POLICY };
  if (!isJsonObject(fetchContent)) {
    throw new Error(`fetchContent in ${WEB_SEARCH_CONFIG_LOCATION} must be an object`);
  }
  const policy = fetchContent.domainPolicy;
  if (policy === undefined || policy === null) return { ...DEFAULT_DOMAIN_POLICY };
  if (!isJsonObject(policy)) {
    throw new Error(`fetchContent.domainPolicy in ${WEB_SEARCH_CONFIG_LOCATION} must be an object`);
  }
  return {
    allow: parseDomainEntries(policy.allow, "allow"),
    deny: parseDomainEntries(policy.deny, "deny"),
  };
}

function parseDomainEntries(value: JsonValue | undefined, field: "allow" | "deny"): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new Error(
      `fetchContent.domainPolicy.${field} in ${WEB_SEARCH_CONFIG_LOCATION} must be an array of hostnames`,
    );
  }
  return value.map((entry, index) => {
    if (!isString(entry)) {
      throw new Error(
        `fetchContent.domainPolicy.${field} in ${WEB_SEARCH_CONFIG_LOCATION} must contain only hostnames; entry ${index + 1} is ${jsonType(entry)}`,
      );
    }
    const hostname = normalizeDomainEntry(entry);
    if (!hostname) {
      throw new Error(
        `fetchContent.domainPolicy.${field} in ${WEB_SEARCH_CONFIG_LOCATION} contains an invalid hostname: ${JSON.stringify(entry)}`,
      );
    }
    return hostname;
  });
}

function normalizeDomainEntry(entry: string): string | null {
  const hostname = normalizeHostname(entry.trim());
  if (!hostname || /\s|[\\/?:#@]/.test(hostname)) return null;
  if (net.isIP(hostname)) return hostname;
  if (
    hostname.length > 253 ||
    !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(
      hostname,
    )
  )
    return null;
  return hostname;
}

export function loadSsrfConfig(): SsrfConfig {
  return ssrfConfigOf(loadConfigRoot());
}

function ssrfConfigOf(root: JsonObject): SsrfConfig {
  const ssrf = root.ssrf;
  if (ssrf === undefined || ssrf === null) return { allowRanges: [], trustEnvProxy: false };
  if (!isJsonObject(ssrf)) {
    throw new Error(`ssrf in ${WEB_SEARCH_CONFIG_LOCATION} must be an object`);
  }
  const config = ssrf;
  if (
    config.allowRanges !== undefined &&
    config.allowRanges !== null &&
    !Array.isArray(config.allowRanges)
  ) {
    throw new Error(
      `ssrf.allowRanges in ${WEB_SEARCH_CONFIG_LOCATION} must be an array of CIDR strings`,
    );
  }
  if (config.trustEnvProxy !== undefined && !isBoolean(config.trustEnvProxy)) {
    throw new Error(`ssrf.trustEnvProxy in ${WEB_SEARCH_CONFIG_LOCATION} must be a boolean`);
  }
  const allowRangesValue: JsonValue[] = Array.isArray(config.allowRanges) ? config.allowRanges : [];
  const allowRanges = allowRangesValue
    .map((entry, index) => {
      if (!isString(entry)) {
        throw new Error(
          `ssrf.allowRanges in ${WEB_SEARCH_CONFIG_LOCATION} must contain only CIDR strings; entry ${index + 1} is ${jsonType(entry)}`,
        );
      }
      return entry.trim();
    })
    .filter(Boolean);
  parseAllowRanges(allowRanges);
  return { allowRanges, trustEnvProxy: config.trustEnvProxy === true };
}

interface ValidationOptions {
  lookup?: Lookup;
  domainPolicy?: DomainPolicy;
  allowRanges?: string[];
  trustEnvProxy?: boolean;
  allowLoopback?: boolean;
}

interface ParsedCidr {
  bytes: Uint8Array;
  prefix: number;
}

interface RedirectRequestInitArgs {
  from: URL;
  to: URL;
  init: RequestInit;
  response: Response;
}

interface FetchRemoteOptions extends ValidationOptions {
  fetch?: Fetch;
  maxRedirects?: number;
  onRedirect?: (args: RedirectRequestInitArgs) => RequestInit;
  prepareRequest?: (url: URL, init: RequestInit) => Promise<RequestInit>;
}

async function defaultLookup(hostname: string): Promise<LookupAddress[]> {
  return dnsLookup(hostname, { all: true, order: "verbatim" });
}

function assertAllowedHostname(hostname: string, allowedLocalhost: boolean): void {
  if (hostname === "localhost" && !allowedLocalhost) {
    throw new Error(`Blocked internal hostname: ${hostname}`);
  }
  if (hostname.endsWith(".localhost")) {
    throw new Error(`Blocked internal hostname: ${hostname}`);
  }
}

function addressAllowRangesFor(
  hostname: string,
  allowRanges: ParsedCidr[],
  options: ValidationOptions,
  allowedLocalhost: boolean,
): ParsedCidr[] {
  if (options.allowLoopback !== true) return allowRanges;
  if (!allowedLocalhost && !net.isIP(hostname)) return allowRanges;
  return [...allowRanges, ...parseAllowRanges(LOOPBACK_ALLOW_RANGES)];
}

async function resolveHostAddresses(hostname: string, lookup: Lookup): Promise<LookupAddress[]> {
  let addresses: LookupAddress[];
  try {
    addresses = await lookup(hostname);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    throw new Error(`Failed to resolve ${hostname}: ${message}`);
  }
  if (addresses.length === 0)
    throw new Error(`Failed to resolve ${hostname}: no addresses returned`);
  return addresses;
}

export async function approveRemoteUrl(
  rawUrl: string | URL,
  options: ValidationOptions = {},
): Promise<ApprovedRemoteUrl> {
  const url = parseRemoteUrl(rawUrl.toString());
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Only HTTP and HTTPS URLs can be fetched remotely");
  }

  const hostname = normalizeHostname(url.hostname);
  if (!hostname) throw new Error("URL must include a hostname");
  const allowedLocalhost = hostname === "localhost" && options.allowLoopback === true;
  assertAllowedHostname(hostname, allowedLocalhost);

  const allowRanges = parseAllowRanges(options.allowRanges);
  if (!allowedLocalhost) assertDomainPolicy(hostname, options.domainPolicy);
  const addressAllowRanges = addressAllowRangesFor(
    hostname,
    allowRanges,
    options,
    allowedLocalhost,
  );

  if (net.isIP(hostname)) {
    assertPublicAddress(hostname, hostname, addressAllowRanges);
    return approvalSnapshot(url, [{ address: hostname, family: net.isIP(hostname) }]);
  }

  if (!allowedLocalhost && shouldTrustEnvProxy(url, options.trustEnvProxy === true))
    return approvalSnapshot(url, null);

  const addresses = await resolveHostAddresses(hostname, options.lookup ?? defaultLookup);
  for (const { address } of addresses) {
    assertPublicAddress(address, hostname, addressAllowRanges);
  }
  return approvalSnapshot(url, addresses);
}

function approvalSnapshot(url: URL, addresses: LookupAddress[] | null): ApprovedRemoteUrl {
  const approved: ApprovedAddress[] | null =
    addresses === null
      ? null
      : addresses.map(({ address, family }) => {
          if ((family !== 4 && family !== 6) || net.isIP(address) !== family) {
            throw new Error(`Failed to resolve ${url.hostname}: invalid address or family`);
          }
          return Object.freeze({ address, family });
        });
  return Object.freeze({
    url: url.href,
    addresses: approved === null ? null : Object.freeze(approved),
  });
}

export async function validateRemoteUrl(
  rawUrl: string | URL,
  options: ValidationOptions = {},
): Promise<URL> {
  return parseRemoteUrl((await approveRemoteUrl(rawUrl, options)).url);
}

type RemoteRequestInit = RequestInit & { headers: Headers };

const BODY_HEADERS = ["content-length", "content-type", "transfer-encoding"];
const CROSS_ORIGIN_CREDENTIAL_HEADERS = ["authorization", "proxy-authorization", "cookie"];

function isolatedValidationOptions(options: FetchRemoteOptions): ValidationOptions {
  return {
    ...options,
    allowRanges: options.allowRanges?.slice(),
    domainPolicy: options.domainPolicy
      ? { allow: [...options.domainPolicy.allow], deny: [...options.domainPolicy.deny] }
      : undefined,
  };
}

async function sendRemoteRequest(
  approval: ApprovedRemoteUrl,
  current: URL,
  requestInit: RemoteRequestInit,
  options: FetchRemoteOptions,
  signal: AbortSignal | null | undefined,
): Promise<Response> {
  const { fetch: fetchImpl, prepareRequest } = options;
  const prepared = prepareRequest ? await prepareRequest(current, requestInit) : requestInit;
  signal?.throwIfAborted();
  const response = fetchImpl
    ? await fetchImpl(current, { ...prepared, redirect: "manual" })
    : await fetchApprovedRemoteUrl(approval, prepared);
  if (signal?.aborted) {
    await discardResponse(response);
    signal.throwIfAborted();
  }
  return response;
}

function redirectSwitchesToGet(status: number, method: string | undefined): boolean {
  if (status === 303) return true;
  return (status === 301 || status === 302) && method?.toUpperCase() === "POST";
}

function withoutRequestBody(requestInit: RemoteRequestInit): RemoteRequestInit {
  const { body: _body, ...nextInit } = requestInit;
  const headers = new Headers(nextInit.headers);
  for (const name of BODY_HEADERS) headers.delete(name);
  return { ...nextInit, headers, method: "GET" };
}

function redirectedRequestInit(
  requestInit: RemoteRequestInit,
  response: Response,
  from: URL,
  to: URL,
  onRedirect: FetchRemoteOptions["onRedirect"],
): RemoteRequestInit {
  const next = redirectSwitchesToGet(response.status, requestInit.method)
    ? withoutRequestBody(requestInit)
    : requestInit;
  if (from.origin !== to.origin) {
    for (const name of CROSS_ORIGIN_CREDENTIAL_HEADERS) next.headers.delete(name);
  }
  if (!onRedirect) return next;
  const redirected = onRedirect({ from, to, init: next, response });
  return { ...redirected, headers: new Headers(redirected.headers) };
}

export async function fetchRemoteUrl(
  url: string | URL,
  init: RequestInit = {},
  options: FetchRemoteOptions = {},
): Promise<Response> {
  const onRedirect = options.onRedirect;
  const signal = init.signal;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const validation = isolatedValidationOptions(options);
  let requestInit: RemoteRequestInit = { ...init, headers: new Headers(init.headers) };
  let approval = await approveRemoteUrl(url, validation);
  signal?.throwIfAborted();
  let current = parseRemoteUrl(approval.url);

  for (let redirects = 0; redirects <= maxRedirects; redirects++) {
    const response = await sendRemoteRequest(approval, current, requestInit, options, signal);
    if (!REDIRECT_STATUSES.has(response.status)) return response;

    const location = response.headers.get("location");
    if (!location) return response;
    try {
      if (redirects === maxRedirects)
        throw new Error(`Too many redirects fetching ${current.toString()}`);

      const from = current;
      approval = await approveRemoteUrl(new URL(location, current), validation);
      signal?.throwIfAborted();
      current = parseRemoteUrl(approval.url);
      requestInit = redirectedRequestInit(requestInit, response, from, current, onRedirect);
    } finally {
      await discardResponse(response);
    }
  }

  throw new Error(`Too many redirects fetching ${current.toString()}`);
}

function parseRemoteUrl(rawUrl: string): URL {
  try {
    return new URL(rawUrl);
  } catch {
    throw new Error("Invalid remote URL");
  }
}

export function normalizeHostname(hostname: string): string {
  return hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
}

function assertDomainPolicy(hostname: string, policy?: DomainPolicy): void {
  if (!policy) return;
  if (policy.deny.some((entry) => domainMatches(hostname, entry))) {
    throw new Error(`Blocked hostname by fetch_content domain policy: ${hostname}`);
  }
  if (policy.allow.length > 0 && !policy.allow.some((entry) => domainMatches(hostname, entry))) {
    throw new Error(`Hostname not allowed by fetch_content domain policy: ${hostname}`);
  }
}

function domainMatches(hostname: string, entry: string): boolean {
  return hostname === entry || hostname.endsWith(`.${entry}`);
}

const PROXY_ENV_KEYS = new Map<string, readonly string[]>([
  ["http:", ["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]],
  ["https:", ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]],
]);

function isHttpProxyUrl(value: string): boolean {
  try {
    const proxyUrl = new URL(value);
    return (proxyUrl.protocol === "http:" || proxyUrl.protocol === "https:") && !!proxyUrl.hostname;
  } catch {
    return false;
  }
}

function getProxyForProtocol(protocol: string): string {
  for (const key of PROXY_ENV_KEYS.get(protocol) ?? []) {
    const value = process.env[key]?.trim();
    if (value && isHttpProxyUrl(value)) return value;
  }
  return "";
}

interface NoProxyEntry {
  host: string;
  port?: string;
}

function splitNoProxyEntry(entry: string): NoProxyEntry {
  if (entry.startsWith("[")) {
    const closingBracket = entry.indexOf("]");
    if (closingBracket < 0) return { host: entry };
    const host = entry.slice(0, closingBracket + 1);
    const suffix = entry.slice(closingBracket + 1);
    return /^:\\d+$/.test(suffix) ? { host, port: suffix.slice(1) } : { host };
  }
  const colon = entry.lastIndexOf(":");
  if (colon > -1 && /^\d+$/.test(entry.slice(colon + 1))) {
    return { host: entry.slice(0, colon), port: entry.slice(colon + 1) };
  }
  return { host: entry };
}

function noProxySuffix(normalizedEntry: string): string {
  if (normalizedEntry.startsWith("*.")) return normalizedEntry.slice(1);
  return normalizedEntry.startsWith(".") ? normalizedEntry : `.${normalizedEntry}`;
}

function hostnameMatchesNoProxy(hostname: string, port: string, entry: string): boolean {
  const trimmed = entry.trim();
  if (!trimmed) return false;
  if (trimmed === "*") return true;

  const parsed = splitNoProxyEntry(trimmed);
  if (parsed.port !== undefined && parsed.port !== port) return false;

  const normalizedEntry = normalizeHostname(parsed.host);
  if (!normalizedEntry) return false;
  if (normalizedEntry === hostname) return true;
  return hostname.endsWith(noProxySuffix(normalizedEntry));
}

function shouldTrustEnvProxy(url: URL, enabled: boolean): boolean {
  if (!enabled || !getProxyForProtocol(url.protocol)) return false;
  const hostname = normalizeHostname(url.hostname);
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  const noProxy =
    nonEmptyString(process.env.NO_PROXY) ?? nonEmptyString(process.env.no_proxy) ?? "";
  return !noProxy.split(",").some((entry) => hostnameMatchesNoProxy(hostname, port, entry));
}

function assertPublicAddress(
  address: string,
  hostname: string,
  allowRanges: ParsedCidr[] = [],
): void {
  const normalized = normalizeHostname(address);
  const ipVersion = net.isIP(normalized);
  if (ipVersion === 0) throw new Error(`Resolved non-IP address for ${hostname}: ${address}`);
  if (isInAllowedRange(normalized, ipVersion, allowRanges)) return;
  if (ipVersion === 4 && isBlockedIPv4(normalized)) {
    const hint = isFakeIpProxyAddress(normalized)
      ? `. This address is in 198.18.0.0/15, commonly used by TUN/fake-IP proxies. If that matches your setup, configure ssrf.allowRanges with ["198.18.0.0/15"] in ${WEB_SEARCH_CONFIG_LOCATION}.`
      : "";
    throw new Error(`Blocked internal address for ${hostname}: ${normalized}${hint}`);
  }
  if (ipVersion === 6 && isBlockedIPv6(normalized)) {
    throw new Error(`Blocked internal address for ${hostname}: ${normalized}`);
  }
}

function isFakeIpProxyAddress(address: string): boolean {
  const [a, b] = address.split(".").map((part) => Number(part));
  return a === 198 && (b === 18 || b === 19);
}

const RESERVED_IPV4_FIRST_OCTETS = new Set([0, 10, 127]);
const RESERVED_IPV4_SECOND_OCTET_RANGES: ReadonlyArray<readonly [number, number, number]> = [
  [100, 64, 127],
  [169, 254, 254],
  [172, 16, 31],
  [192, 168, 168],
];

function isReservedIPv4Prefix(first: number, second: number): boolean {
  if (first >= 224 || RESERVED_IPV4_FIRST_OCTETS.has(first)) return true;
  return RESERVED_IPV4_SECOND_OCTET_RANGES.some(
    ([octet, low, high]) => first === octet && second >= low && second <= high,
  );
}

function isBlockedIPv4(address: string): boolean {
  const parts = address.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255))
    return true;
  const [a, b] = parts;
  return isReservedIPv4Prefix(a, b) || isFakeIpProxyAddress(address);
}

function isBlockedIPv6(address: string): boolean {
  const groups = parseIPv6(address);
  if (!groups) return true;

  const first = groups[0];
  if (groups.every((group) => group === 0)) return true;
  if (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1) return true;
  if ((first & 0xfe00) === 0xfc00) return true;
  if ((first & 0xffc0) === 0xfe80) return true;

  const isMappedIPv4 = groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
  if (isMappedIPv4) {
    const ipv4 = [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join(".");
    return isBlockedIPv4(ipv4);
  }

  return false;
}

function parseIPv6(address: string): number[] | null {
  if (address.includes(".")) {
    const lastColon = address.lastIndexOf(":");
    const ipv4 = address.slice(lastColon + 1);
    if (net.isIP(ipv4) !== 4) return null;
    const octets = ipv4.split(".").map((part) => Number(part));
    address = `${address.slice(0, lastColon)}:${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
  }

  const pieces = address.split("::");
  if (pieces.length > 2) return null;

  const left = pieces[0] ? pieces[0].split(":") : [];
  const right = pieces.length === 2 && pieces[1] ? pieces[1].split(":") : [];
  const missing = 8 - left.length - right.length;
  if (pieces.length === 1 && missing !== 0) return null;
  if (pieces.length === 2 && missing < 0) return null;

  const groups = [...left, ...Array.from({ length: missing }, () => "0"), ...right].map((part) => {
    if (!/^[0-9a-f]{1,4}$/i.test(part)) return -1;
    return parseInt(part, 16);
  });
  return groups.length === 8 && groups.every((group) => group >= 0 && group <= 0xffff)
    ? groups
    : null;
}

function parseAllowRanges(input: JsonValue | undefined): ParsedCidr[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) {
    throw new Error("ssrf.allowRanges must be an array of CIDR strings");
  }
  const rules: ParsedCidr[] = [];
  for (const entry of input) {
    if (!isString(entry)) {
      throw new Error(`ssrf.allowRanges entries must be strings, got ${jsonType(entry)}`);
    }
    const rule = parseCidr(entry.trim());
    if (!rule) {
      throw new Error(`Invalid CIDR notation in ssrf.allowRanges: "${entry}"`);
    }
    rules.push(rule);
  }
  return rules;
}

interface CidrFamily {
  maxPrefix: number;
  toBytes(address: string): Uint8Array | null;
}

const CIDR_FAMILIES = new Map<number, CidrFamily>([
  [4, { maxPrefix: 32, toBytes: ipv4ToBytes }],
  [
    6,
    {
      maxPrefix: 128,
      toBytes(address) {
        const groups = parseIPv6(address);
        return groups ? ipv6GroupsToBytes(groups) : null;
      },
    },
  ],
]);

function parseCidr(raw: string): ParsedCidr | null {
  if (!raw) return null;
  const slash = raw.lastIndexOf("/");
  const addrPart = slash >= 0 ? raw.slice(0, slash) : raw;
  const prefixPart = slash >= 0 ? raw.slice(slash + 1) : null;
  if (prefixPart !== null && !/^\d+$/.test(prefixPart)) return null;
  const family = CIDR_FAMILIES.get(net.isIP(addrPart));
  if (!family) return null;
  const bytes = family.toBytes(addrPart);
  if (!bytes) return null;
  const prefix = prefixPart === null ? family.maxPrefix : Number(prefixPart);
  if (!Number.isInteger(prefix) || prefix < 1 || prefix > family.maxPrefix) return null;
  return { bytes, prefix };
}

function ipv4ToBytes(address: string): Uint8Array | null {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  const bytes = new Uint8Array(4);
  for (let i = 0; i < 4; i++) {
    const octet = Number(parts[i]);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
    bytes[i] = octet;
  }
  return bytes;
}

function ipv6GroupsToBytes(groups: number[]): Uint8Array {
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    bytes[i * 2] = groups[i] >> 8;
    bytes[i * 2 + 1] = groups[i] & 0xff;
  }
  return bytes;
}

function ipToBytes(address: string, version: number): Uint8Array | null {
  if (version === 4) return ipv4ToBytes(address);
  if (version === 6) {
    const groups = parseIPv6(address);
    return groups ? ipv6GroupsToBytes(groups) : null;
  }
  return null;
}

function isInAllowedRange(address: string, ipVersion: number, allowRanges: ParsedCidr[]): boolean {
  if (allowRanges.length === 0) return false;
  const addrBytes = ipToBytes(address, ipVersion);
  if (!addrBytes) return false;
  for (const rule of allowRanges) {
    if (rule.bytes.length !== addrBytes.length) continue;
    if (bytesMatchPrefix(addrBytes, rule.bytes, rule.prefix)) return true;
  }
  return false;
}

function bytesMatchPrefix(addr: Uint8Array, network: Uint8Array, prefix: number): boolean {
  const fullBytes = prefix >> 3;
  const remBits = prefix & 7;
  for (let i = 0; i < fullBytes; i++) {
    if (addr[i] !== network[i]) return false;
  }
  if (remBits > 0 && fullBytes < addr.length) {
    const mask = (0xff << (8 - remBits)) & 0xff;
    if ((addr[fullBytes] & mask) !== (network[fullBytes] & mask)) return false;
  }
  return true;
}
