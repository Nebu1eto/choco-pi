import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  MessageEndEvent,
} from "@earendil-works/pi-coding-agent";
import { compile, num, obj } from "@earendil-works/pi-schema";
import { readGlobalSlot } from "@choco-pi/shared/symbols";
import { writeGlobalSlot } from "./lib/global-slots.ts";
import { piAgentDir, type PiPathEnv } from "./lib/pi-paths.ts";
import {
  isBoolean,
  isRuntimeArray,
  isRuntimeRecord,
  isNumber,
  isRuntimeMap,
  isString,
  type RuntimeProperty,
  type RuntimeRecord,
  type RuntimeValue,
} from "./lib/runtime-values.ts";

type PayloadRecord = { [key: string]: RuntimeProperty };

const MAX_SEGMENTS = 2_000;
const MAX_HASH_CHARS = 500_000;
const MAX_ERRORS = 3;
const MAX_IDENTIFIER_CHARS = 128;
const MAX_CACHE_KEY_CHARS = 1_024;
const MAX_TRANSPORT_RECORDS = 64;

type SegmentKind = "system" | "tools" | "message";
type BreakpointTtl = "5m" | "1h";

type CacheSegment = {
  kind: SegmentKind;
  hash: string;
  chars: number;
  hashTruncated: boolean;
};

type SegmentSnapshot = {
  segments: CacheSegment[];
  capped: boolean;
  truncatedHashes: number;
  toolNames: string[];
  breakpointTtls: string[];
};

type SegmentDiff = {
  firstDivergence: number | null;
  divergedKind: SegmentKind | null;
  segmentsAdded: number;
  segmentsRemoved: number;
};

export type PrefixState = "initial" | "append" | "restart" | "unchanged";

export type PrefixAttribution = SegmentDiff & {
  state: PrefixState;
  systemRegions: string[];
  modelChanged: boolean;
};

export type CachePayloadMetadata = {
  promptCacheKeyPresent: boolean;
  promptCacheKeyHash?: string;
  promptCacheKeyTruncated?: boolean;
  promptCacheRetentionPresent: boolean;
  promptCacheRetention?: "in-memory" | "24h";
  promptCacheRetentionValid?: boolean;
};

export interface ProviderPrefixMetrics {
  systemTokens: number;
  toolsTokens: number;
  toolCount: number;
}

const PROVIDER_PREFIX_METRICS_KEY: unique symbol = Symbol.for(
  "choco-pi.cache-probe.provider-prefix-metrics",
);
const TRANSPORT_PROBE_KEY: unique symbol = Symbol.for("choco-pi.transport-probe");

type TransportProbeRecord = {
  probeInstance?: string;
  requestId?: number;
  stream: string;
  ts: string;
  provider: string;
  model: string;
  continuation: string;
  previousResponseId: boolean;
  nativeSteering?: boolean;
  fullInputItemCount: number;
  sentInputItemCount: number;
};

type TransportProbe = {
  publish(record: TransportProbeRecord): void;
  pendingCount(): number;
};

const isProviderPrefixMetrics = compile(
  obj({ systemTokens: num(), toolsTokens: num(), toolCount: num() }, { open: true }),
).check;

function isProviderPrefixRegistry(
  value: RuntimeValue,
): value is Map<string, ProviderPrefixMetrics> {
  if (!isRuntimeMap(value)) return false;
  for (const [stream, metrics] of value) {
    if (!isString(stream) || !isProviderPrefixMetrics(metrics)) return false;
  }
  return true;
}

function providerPrefixRegistry(): Map<string, ProviderPrefixMetrics> {
  const existing = readGlobalSlot(PROVIDER_PREFIX_METRICS_KEY);
  if (isProviderPrefixRegistry(existing)) return existing;
  const registry = new Map<string, ProviderPrefixMetrics>();
  writeGlobalSlot(PROVIDER_PREFIX_METRICS_KEY, registry);
  return registry;
}

const SYSTEM_REGIONS: ReadonlyArray<{ name: string; start: string; end: string }> = [
  { name: "runtime-environment", start: "<runtime_environment>", end: "</runtime_environment>" },
  {
    name: "agent-preferences",
    start: "<choco_pi_agent_preferences>",
    end: "</choco_pi_agent_preferences>",
  },
  { name: "writing-policy", start: "<choco_pi_writing_policy>", end: "</choco_pi_writing_policy>" },
  { name: "skills", start: "<skills_instructions>", end: "</skills_instructions>" },
];

export type SystemRegionHashes = Readonly<Record<string, string>>;

type ProbeRecord = {
  ts: string;
  type: "prefix" | "usage";
  probeInstance: string;
  stream: string;
  requestId?: number;
  provider: string;
  model: string;
  lane?: string;
  state?: PrefixState;
  modelChanged?: boolean;
  systemRegions?: string[];
  toolCount?: number;
  toolNamesHash?: string;
  linkStatus?: "linked" | "unmatched" | "ambiguous";
  continuation?: string;
  sentInputItemCount?: number;
  promptCacheKeyPresent?: boolean;
  promptCacheKeyHash?: string;
  promptCacheKeyTruncated?: boolean;
  promptCacheRetentionPresent?: boolean;
  promptCacheRetention?: "in-memory" | "24h";
  promptCacheRetentionValid?: boolean;
  breakpointTtls?: string[];
  segmentCount?: number;
  firstDivergence?: number | null;
  divergedKind?: SegmentKind | null;
  prevSegmentCount?: number;
  segmentsAdded?: number;
  segmentsRemoved?: number;
  approxPrefixChars?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cacheWrite1h?: number;
  note: string | null;
};

export function canonicalJson(value: RuntimeProperty): string {
  if (value === null) return "null";
  if (isString(value) || isBoolean(value)) return JSON.stringify(value);
  if (isNumber(value)) return Number.isFinite(value) ? JSON.stringify(value) : "null";
  if (isRuntimeArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isRuntimeRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .flatMap((key) => {
        const child = value[key];
        return child === undefined ? [] : [`${JSON.stringify(key)}:${canonicalJson(child)}`];
      })
      .join(",")}}`;
  }
  return "null";
}

function stripTopLevelCacheControl(value: RuntimeProperty): RuntimeProperty {
  if (!isRuntimeRecord(value) || !("cache_control" in value)) return value;
  const result: PayloadRecord = {};
  for (const key of Object.keys(value)) {
    if (key === "cache_control") continue;
    const child = value[key];
    if (child !== undefined) result[key] = child;
  }
  return result;
}

function stripMessageContentBlock(block: RuntimeProperty): RuntimeProperty {
  if (!isRuntimeRecord(block)) return block;
  const hasTopLevel = "cache_control" in block;
  const nestedToolResultContent = block.type === "tool_result" && isRuntimeArray(block.content);
  if (!hasTopLevel && !nestedToolResultContent) return block;
  const result: PayloadRecord = {};
  for (const key of Object.keys(block)) {
    if (key === "cache_control") continue;
    const child = block[key];
    if (child === undefined) continue;
    if (key === "content" && nestedToolResultContent && isRuntimeArray(child)) {
      result[key] = child.map(stripTopLevelCacheControl);
    } else {
      result[key] = child;
    }
  }
  return result;
}

function stripCacheControl(kind: SegmentKind, value: RuntimeProperty): RuntimeProperty {
  if (kind !== "message") return stripTopLevelCacheControl(value);
  if (!isRuntimeRecord(value)) return value;
  const hasTopLevel = "cache_control" in value;
  const hasContentArray = isRuntimeArray(value.content);
  if (!hasTopLevel && !hasContentArray) return value;
  const result: PayloadRecord = {};
  for (const key of Object.keys(value)) {
    if (key === "cache_control") continue;
    const child = value[key];
    if (child === undefined) continue;
    if (key === "content" && isRuntimeArray(child)) {
      result[key] = child.map(stripMessageContentBlock);
    } else {
      result[key] = child;
    }
  }
  return result;
}

function parseBreakpointTtl(control: RuntimeProperty | undefined): BreakpointTtl | undefined {
  if (!isRuntimeRecord(control) || control.type !== "ephemeral") return undefined;
  if (control.ttl === "5m" || control.ttl === "1h") return control.ttl;
  if (control.ttl === undefined) return "5m";
  return undefined;
}

function pushBreakpointTtl(value: RuntimeProperty, out: BreakpointTtl[]): void {
  if (!isRuntimeRecord(value)) return;
  const ttl = parseBreakpointTtl(value.cache_control);
  if (ttl !== undefined) out.push(ttl);
}

function collectBreakpointTtls(
  kind: SegmentKind,
  value: RuntimeProperty,
  out: BreakpointTtl[],
): void {
  if (!isRuntimeRecord(value)) return;
  pushBreakpointTtl(value, out);
  if (kind !== "message" || !isRuntimeArray(value.content)) return;
  for (const block of value.content) {
    if (!isRuntimeRecord(block)) continue;
    pushBreakpointTtl(block, out);
    if (block.type === "tool_result" && isRuntimeArray(block.content)) {
      for (const nested of block.content) pushBreakpointTtl(nested, out);
    }
  }
}

function hashSegment(kind: SegmentKind, value: RuntimeProperty): CacheSegment {
  const serialized = canonicalJson(stripCacheControl(kind, value));
  const hashInput = serialized.slice(0, MAX_HASH_CHARS);
  return {
    kind,
    hash: createHash("sha256").update(kind).update("\0").update(hashInput).digest("hex"),
    chars: serialized.length,
    hashTruncated: serialized.length > MAX_HASH_CHARS,
  };
}

function hasTopLevelCacheBreakpoint(value: RuntimeProperty): boolean {
  return (
    isRuntimeRecord(value) &&
    isRuntimeRecord(value.cache_control) &&
    value.cache_control.type === "ephemeral"
  );
}

function hasCacheBreakpoint(kind: SegmentKind, value: RuntimeProperty): boolean {
  if (!isRuntimeRecord(value)) return false;
  if (hasTopLevelCacheBreakpoint(value)) return true;
  if (kind !== "message") return false;
  const content = value.content;
  return (
    isRuntimeArray(content) &&
    content.some(
      (block) =>
        hasTopLevelCacheBreakpoint(block) ||
        (isRuntimeRecord(block) &&
          block.type === "tool_result" &&
          isRuntimeArray(block.content) &&
          block.content.some(hasTopLevelCacheBreakpoint)),
    )
  );
}

function normalizedTool(tool: RuntimeProperty): RuntimeProperty {
  if (!isRuntimeRecord(tool)) return tool;
  let definition = tool;
  if (isRuntimeRecord(tool.function)) definition = tool.function;
  else if (isRuntimeRecord(tool.custom)) definition = tool.custom;
  return {
    name: definition.name,
    description: definition.description,
    schema:
      definition.input_schema ?? definition.parameters ?? definition.schema ?? definition.format,
  };
}

function isAnthropicEffortMarker(value: RuntimeProperty): boolean {
  if (!isRuntimeRecord(value)) return false;
  if (value.role !== "system" || !isRuntimeRecord(value.output_config)) return false;
  if (value.content === undefined) return true;
  if (isRuntimeArray(value.content)) return value.content.length === 0;
  return isString(value.content) && value.content.length === 0;
}

function payloadBody(payload: RuntimeValue): RuntimeRecord {
  const request: RuntimeRecord = isRuntimeRecord(payload) ? payload : {};
  if (
    !("messages" in request) &&
    !("input" in request) &&
    !("contents" in request) &&
    !("system" in request) &&
    !("instructions" in request) &&
    !("systemInstruction" in request) &&
    isRuntimeRecord(request.request)
  ) {
    return request.request;
  }
  return request;
}

function payloadSystem(body: RuntimeRecord): RuntimeProperty | undefined {
  if (body.system !== undefined) return body.system;
  if (body.instructions !== undefined) return body.instructions;
  if (body.systemInstruction !== undefined) return body.systemInstruction;
  if (isRuntimeRecord(body.config) && body.config.systemInstruction !== undefined) {
    return body.config.systemInstruction;
  }
  return undefined;
}

function payloadTools(body: RuntimeRecord): readonly RuntimeProperty[] | undefined {
  if (isRuntimeArray(body.tools)) return body.tools;
  if (isRuntimeRecord(body.config) && isRuntimeArray(body.config.tools)) return body.config.tools;
  return undefined;
}

function flattenedTools(tools: readonly RuntimeProperty[]): readonly RuntimeProperty[] {
  return tools.flatMap((tool) => {
    if (isRuntimeRecord(tool) && isRuntimeArray(tool.functionDeclarations)) {
      return tool.functionDeclarations;
    }
    return [tool];
  });
}

function namesForTools(tools: readonly RuntimeProperty[]): string[] {
  return flattenedTools(tools).flatMap((tool) => {
    const normalized = normalizedTool(tool);
    return isRuntimeRecord(normalized) && isString(normalized.name) ? [normalized.name] : [];
  });
}

export function toolNamesHash(toolNames: readonly string[]): string {
  return createHash("sha1").update(JSON.stringify(toolNames)).digest("hex");
}

function isOpenAiPayload(request: RuntimeRecord, provider: string | undefined): boolean {
  const normalized = provider?.toLowerCase() ?? "";
  if (
    normalized.includes("anthropic") ||
    normalized.includes("google") ||
    normalized.includes("gemini")
  ) {
    return false;
  }
  return (
    normalized.includes("openai") ||
    normalized.includes("codex") ||
    "instructions" in request ||
    "input" in request ||
    (isRuntimeArray(request.messages) &&
      request.messages.some(
        (message) =>
          isRuntimeRecord(message) &&
          !isAnthropicEffortMarker(message) &&
          (message.role === "system" || message.role === "developer"),
      ))
  );
}

function isGooglePayload(request: RuntimeRecord, provider: string | undefined): boolean {
  const normalized = provider?.toLowerCase() ?? "";
  return (
    normalized.includes("google") ||
    normalized.includes("gemini") ||
    "contents" in request ||
    "systemInstruction" in request ||
    (isRuntimeRecord(request.config) && "systemInstruction" in request.config)
  );
}

function textContent(value: RuntimeProperty | undefined): string {
  if (isString(value)) return value;
  if (isRuntimeRecord(value) && isRuntimeArray(value.parts)) return textContent(value.parts);
  if (!isRuntimeArray(value)) return "";
  return value
    .map((block) => {
      if (isString(block)) return block;
      return isRuntimeRecord(block) && isString(block.text) ? block.text : "";
    })
    .filter((text) => text.length > 0)
    .join("\n");
}

export function systemText(payload: RuntimeValue): string {
  const request = payloadBody(payload);
  const system = payloadSystem(request);
  if (system !== undefined) {
    const text = textContent(system);
    if (text.length > 0 || isString(system) || isRuntimeArray(system)) return text;
  }

  const messages = isRuntimeArray(request.messages) ? request.messages : [];
  return messages
    .flatMap((message) => {
      if (
        !isRuntimeRecord(message) ||
        (message.role !== "system" && message.role !== "developer")
      ) {
        return [];
      }
      const text = textContent(message.content);
      return text.length > 0 ? [text] : [];
    })
    .join("\n");
}

export function providerPrefixMetricsFromPayload(payload: RuntimeValue): ProviderPrefixMetrics {
  const request = payloadBody(payload);
  const tools = flattenedTools(payloadTools(request) ?? []);
  const normalizedTools = tools.map(normalizedTool);
  return {
    systemTokens: Math.ceil(systemText(payload).length / 4),
    toolsTokens:
      normalizedTools.length > 0 ? Math.ceil(canonicalJson(normalizedTools).length / 4) : 0,
    toolCount: tools.length,
  };
}

export function systemRegionHashes(systemPrompt: string) {
  const entries: Array<[string, string]> = [];
  let rest = systemPrompt;
  for (const region of SYSTEM_REGIONS) {
    const from = rest.indexOf(region.start);
    if (from === -1) continue;
    const closes = rest.indexOf(region.end, from);
    if (closes === -1) continue;
    const to = closes + region.end.length;
    entries.push([region.name, createHash("sha256").update(rest.slice(from, to)).digest("hex")]);
    rest = rest.slice(0, from) + rest.slice(to);
  }
  entries.push(["base", createHash("sha256").update(rest).digest("hex")]);
  return Object.fromEntries(entries);
}

export function changedSystemRegions(
  previous: SystemRegionHashes | undefined,
  current: SystemRegionHashes,
): string[] {
  if (!previous) return [];
  const names = new Set([...Object.keys(previous), ...Object.keys(current)]);
  return [...names]
    .filter((name) => previous[name] !== current[name])
    .sort((left, right) => left.localeCompare(right));
}

type CollectedSegment = { kind: SegmentKind; value: RuntimeProperty };

function systemSegments(system: RuntimeProperty | undefined): CollectedSegment[] {
  if (isRuntimeArray(system)) return system.map((block) => ({ kind: "system", value: block }));
  return system === undefined ? [] : [{ kind: "system", value: system }];
}

function payloadMessages(request: RuntimeRecord): readonly RuntimeProperty[] {
  if (isRuntimeArray(request.messages)) return request.messages;
  if (isRuntimeArray(request.input)) return request.input;
  if (request.input !== undefined) return [request.input];
  return isRuntimeArray(request.contents) ? request.contents : [];
}

function isSystemRoleMessage(message: RuntimeProperty): boolean {
  return isRuntimeRecord(message) && (message.role === "system" || message.role === "developer");
}

function messageSegments(
  messages: readonly RuntimeProperty[],
  openAi: boolean,
): CollectedSegment[] {
  return messages
    .filter((message) => !isAnthropicEffortMarker(message))
    .map((message) => ({
      kind: openAi && isSystemRoleMessage(message) ? "system" : "message",
      value: message,
    }));
}

function throughLastBreakpoint(collected: CollectedSegment[]): CollectedSegment[] {
  let lastBreakpoint = -1;
  for (let index = 0; index < collected.length; index += 1) {
    if (hasCacheBreakpoint(collected[index].kind, collected[index].value)) lastBreakpoint = index;
  }
  return collected.slice(0, lastBreakpoint + 1);
}

export function cacheableSegments(payload: RuntimeValue, provider?: string): SegmentSnapshot {
  const request = payloadBody(payload);
  const openAi = isOpenAiPayload(request, provider);
  const google = isGooglePayload(request, provider);
  const tools = payloadTools(request);
  const collected: CollectedSegment[] = [
    ...systemSegments(payloadSystem(request)),
    ...(tools ?? []).map((tool): CollectedSegment => ({ kind: "tools", value: tool })),
    ...messageSegments(payloadMessages(request), openAi),
  ];
  const cacheable = openAi || google ? collected : throughLastBreakpoint(collected);

  const breakpointTtls: BreakpointTtl[] = [];
  for (const item of cacheable) collectBreakpointTtls(item.kind, item.value, breakpointTtls);

  const capped = cacheable.length > MAX_SEGMENTS;
  const segments = cacheable
    .slice(0, MAX_SEGMENTS)
    .map(({ kind, value }) => hashSegment(kind, value));
  return {
    segments,
    capped,
    truncatedHashes: segments.filter((segment) => segment.hashTruncated).length,
    toolNames: tools ? namesForTools(tools) : [],
    breakpointTtls,
  };
}

type PrefixAttributionInput = {
  previous: readonly CacheSegment[] | undefined;
  current: readonly CacheSegment[];
  previousRegions: SystemRegionHashes | undefined;
  currentRegions: SystemRegionHashes;
  previousModel: string | undefined;
  currentModel: string;
};

export function prefixAttribution(input: PrefixAttributionInput): PrefixAttribution {
  const { previous, current, previousRegions, currentRegions, previousModel, currentModel } = input;
  const diff = diffCacheableSegments(previous, current);
  let state: PrefixState = "restart";
  if (!previous && previousModel === undefined) state = "initial";
  else if (previous && diff.firstDivergence === null) state = "unchanged";
  else if (
    previous &&
    diff.firstDivergence === previous.length &&
    current.length > previous.length
  ) {
    state = "append";
  }
  return {
    ...diff,
    state,
    systemRegions: changedSystemRegions(previousRegions, currentRegions),
    modelChanged: previousModel !== undefined && previousModel !== currentModel,
  };
}

export function cachePayloadMetadata(payload: RuntimeValue): CachePayloadMetadata {
  const request: RuntimeRecord = isRuntimeRecord(payload) ? payload : {};
  const key = request.prompt_cache_key;
  const retention = request.prompt_cache_retention;
  const metadata: CachePayloadMetadata = {
    promptCacheKeyPresent: key !== undefined,
    promptCacheRetentionPresent: retention !== undefined,
  };
  if (isString(key)) {
    const keyText = String(key);
    const bounded = keyText.slice(0, MAX_CACHE_KEY_CHARS);
    metadata.promptCacheKeyHash = createHash("sha256").update(bounded).digest("hex");
    metadata.promptCacheKeyTruncated = keyText.length > MAX_CACHE_KEY_CHARS;
  }
  if (retention !== undefined) {
    metadata.promptCacheRetentionValid = retention === "in-memory" || retention === "24h";
    if (retention === "in-memory") metadata.promptCacheRetention = "in-memory";
    else if (retention === "24h") metadata.promptCacheRetention = "24h";
  }
  return metadata;
}

type PendingRequests = { ids: number[]; ambiguous: boolean };
type RequestLinkStart = { requestId: number; overlap: boolean };
type RequestLinkFinish = {
  requestId?: number;
  note: string | null;
  linkStatus: "linked" | "unmatched" | "ambiguous";
};

export function createRequestLinker() {
  let nextRequestId = 1;
  const pendingByStream = new Map<string, PendingRequests>();
  return {
    begin(stream: string): RequestLinkStart {
      const requestId = nextRequestId;
      nextRequestId += 1;
      const pending = pendingByStream.get(stream);
      if (!pending) {
        pendingByStream.set(stream, { ids: [requestId], ambiguous: false });
        return { requestId, overlap: false };
      }
      pending.ids.push(requestId);
      pending.ambiguous = true;
      return { requestId, overlap: true };
    },
    finish(stream: string): RequestLinkFinish {
      const pending = pendingByStream.get(stream);
      if (!pending) return { note: "unmatched-assistant-message", linkStatus: "unmatched" };
      const requestId = pending.ids.shift();
      if (pending.ids.length === 0) pendingByStream.delete(stream);
      if (pending.ambiguous) {
        return { note: "overlapping-requests-unlinked", linkStatus: "ambiguous" };
      }
      return requestId === undefined
        ? { note: "unmatched-assistant-message", linkStatus: "unmatched" }
        : { requestId, note: null, linkStatus: "linked" };
    },
    uniquePending(stream: string): number | undefined {
      const pending = pendingByStream.get(stream);
      return pending && !pending.ambiguous && pending.ids.length === 1 ? pending.ids[0] : undefined;
    },
  };
}

export function diffCacheableSegments(
  previous: readonly CacheSegment[] | undefined,
  current: readonly CacheSegment[],
): SegmentDiff {
  if (!previous) {
    return {
      firstDivergence: null,
      divergedKind: null,
      segmentsAdded: 0,
      segmentsRemoved: 0,
    };
  }
  const shared = Math.min(previous.length, current.length);
  let index = 0;
  while (index < shared && previous[index].hash === current[index].hash) index += 1;
  if (index === shared && previous.length === current.length) {
    return { firstDivergence: null, divergedKind: null, segmentsAdded: 0, segmentsRemoved: 0 };
  }
  return {
    firstDivergence: index,
    divergedKind: current[index]?.kind ?? previous[index]?.kind ?? null,
    segmentsAdded: Math.max(0, current.length - previous.length),
    segmentsRemoved: Math.max(0, previous.length - current.length),
  };
}

function streamId(ctx: ExtensionContext): string {
  try {
    const sessionId = ctx.sessionManager.getSessionId();
    return sessionId || "process";
  } catch {
    return "process";
  }
}

export function currentProviderPrefixMetrics(
  ctx: ExtensionContext,
): ProviderPrefixMetrics | undefined {
  return providerPrefixRegistry().get(streamId(ctx));
}

function payloadProvider(payload: RuntimeValue, ctx: ExtensionContext): string {
  const value =
    isRuntimeRecord(payload) && isString(payload.provider) ? payload.provider : ctx.model?.provider;
  return safeIdentifier(value);
}

function payloadModel(payload: RuntimeValue, ctx: ExtensionContext): string {
  const value = isRuntimeRecord(payload) && isString(payload.model) ? payload.model : ctx.model?.id;
  return safeIdentifier(value);
}

function safeIdentifier(value: string | undefined): string {
  if (
    value === undefined ||
    value.length === 0 ||
    value.length > MAX_IDENTIFIER_CHARS ||
    !/^[A-Za-z0-9._:/-]+$/.test(value)
  ) {
    return "unknown";
  }
  return value;
}

export function cacheProbeLogPath(
  now: Date,
  env: PiPathEnv = process.env,
  home: string = homedir(),
): string {
  return path.join(piAgentDir(env, home), "cache-probe", `${now.toISOString().slice(0, 10)}.jsonl`);
}

function appendRecord(record: ProbeRecord): void {
  const file = cacheProbeLogPath(new Date(record.ts));
  mkdirSync(path.dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(record)}\n`, "utf8");
}

function numberValue(value: RuntimeProperty): number | undefined {
  return isNumber(value) && Number.isFinite(value) ? value : undefined;
}

type RequestLinker = ReturnType<typeof createRequestLinker>;

type ProbeState = {
  probeInstance: string;
  previousByLane: Map<string, CacheSegment[]>;
  systemByLane: Map<string, SystemRegionHashes>;
  modelByStream: Map<string, string>;
  requestLinker: RequestLinker;
  transportByRequest: Map<string, TransportProbeRecord>;
};

function createTransportProbe(state: ProbeState): TransportProbe {
  const { probeInstance, requestLinker, transportByRequest } = state;
  return {
    publish(record) {
      const requestId = record.requestId ?? requestLinker.uniquePending(record.stream);
      const instance = record.probeInstance ?? probeInstance;
      if (instance !== probeInstance || requestId === undefined) return;
      const key = `${instance}\0${record.stream}\0${requestId}`;
      transportByRequest.delete(key);
      transportByRequest.set(key, {
        ...record,
        probeInstance: instance,
        requestId,
      });
      while (transportByRequest.size > MAX_TRANSPORT_RECORDS) {
        const oldestKey = transportByRequest.keys().next().value;
        if (oldestKey === undefined) break;
        transportByRequest.delete(oldestKey);
      }
    },
    pendingCount() {
      return transportByRequest.size;
    },
  };
}

function attributionNotes(attribution: PrefixAttribution, snapshot: SegmentSnapshot): string[] {
  const notes: string[] = [];
  if (attribution.state === "initial" || attribution.state === "restart") {
    notes.push(attribution.state);
  }
  if (attribution.modelChanged) notes.push("model-changed");
  if (attribution.divergedKind !== null) notes.push(`${attribution.divergedKind}-changed`);
  if (attribution.systemRegions.length > 0) {
    notes.push(`system-changed=${attribution.systemRegions.join(",")}`);
  }
  if (snapshot.capped) notes.push(`segments-capped:${MAX_SEGMENTS}`);
  if (snapshot.truncatedHashes > 0) notes.push(`hash-chars-capped:${snapshot.truncatedHashes}`);
  return notes;
}

function recordPrefixRequest(
  state: ProbeState,
  payload: RuntimeValue,
  ctx: ExtensionContext,
): void {
  const stream = streamId(ctx);
  const provider = payloadProvider(payload, ctx);
  const model = payloadModel(payload, ctx);
  const lane = `${provider}/${model}`;
  const laneKey = `${stream}\0${lane}`;
  const metrics = providerPrefixMetricsFromPayload(payload);
  providerPrefixRegistry().set(stream, metrics);
  const snapshot = cacheableSegments(payload, provider);
  const previous = state.previousByLane.get(laneKey);
  const regions = systemRegionHashes(systemText(payload));
  const attribution = prefixAttribution({
    previous,
    current: snapshot.segments,
    previousRegions: state.systemByLane.get(laneKey),
    currentRegions: regions,
    previousModel: state.modelByStream.get(stream),
    currentModel: model,
  });
  state.systemByLane.set(laneKey, regions);
  const notes = attributionNotes(attribution, snapshot);
  const linkage = state.requestLinker.begin(stream);
  if (linkage.overlap) notes.push("overlapping-request");
  const cacheMetadata = cachePayloadMetadata(payload);
  const record: ProbeRecord = {
    ts: new Date().toISOString(),
    type: "prefix",
    probeInstance: state.probeInstance,
    stream,
    requestId: linkage.requestId,
    provider,
    model,
    lane,
    state: attribution.state,
    modelChanged: attribution.modelChanged,
    systemRegions: attribution.systemRegions,
    toolCount: metrics.toolCount,
    toolNamesHash: toolNamesHash(snapshot.toolNames),
    ...cacheMetadata,
    segmentCount: snapshot.segments.length,
    firstDivergence: attribution.firstDivergence,
    divergedKind: attribution.divergedKind,
    prevSegmentCount: previous?.length ?? 0,
    segmentsAdded: attribution.segmentsAdded,
    segmentsRemoved: attribution.segmentsRemoved,
    approxPrefixChars: snapshot.segments.reduce((total, segment) => total + segment.chars, 0),
    note: notes.join("; ") || null,
  };
  if (snapshot.breakpointTtls.length > 0) record.breakpointTtls = snapshot.breakpointTtls;
  appendRecord(record);
  state.previousByLane.set(laneKey, snapshot.segments);
  state.modelByStream.set(stream, model);
}

function takeTransport(
  state: ProbeState,
  stream: string,
  requestId: number | undefined,
): TransportProbeRecord | undefined {
  if (requestId === undefined) return undefined;
  const key = `${state.probeInstance}\0${stream}\0${requestId}`;
  const transport = state.transportByRequest.get(key);
  if (transport) state.transportByRequest.delete(key);
  return transport;
}

function recordUsage(state: ProbeState, event: MessageEndEvent, ctx: ExtensionContext): void {
  if (event.message.role !== "assistant") return;
  const usage = event.message.usage;
  const stream = streamId(ctx);
  const cacheRead = numberValue(usage.cacheRead);
  const cacheWrite = numberValue(usage.cacheWrite);
  if (cacheRead === undefined && cacheWrite === undefined) return;
  const linkage = state.requestLinker.finish(stream);
  const transport = takeTransport(state, stream, linkage.requestId);
  appendRecord({
    ts: new Date().toISOString(),
    type: "usage",
    probeInstance: state.probeInstance,
    stream,
    requestId: linkage.requestId,
    provider: safeIdentifier(event.message.provider),
    model: safeIdentifier(event.message.model),
    cacheRead,
    cacheWrite,
    cacheWrite1h: numberValue(usage.cacheWrite1h),
    linkStatus: linkage.linkStatus,
    continuation: transport?.continuation,
    sentInputItemCount: transport?.sentInputItemCount,
    note: linkage.note,
  });
}

export default function cacheProbe(pi: ExtensionAPI): void {
  providerPrefixRegistry().clear();
  const state: ProbeState = {
    probeInstance: randomUUID(),
    previousByLane: new Map(),
    systemByLane: new Map(),
    modelByStream: new Map(),
    requestLinker: createRequestLinker(),
    transportByRequest: new Map(),
  };
  writeGlobalSlot(TRANSPORT_PROBE_KEY, createTransportProbe(state));
  let errors = 0;
  let enabled = true;

  const safely = (operation: () => void) => {
    if (!enabled) return;
    try {
      operation();
    } catch {
      errors += 1;
      if (errors >= MAX_ERRORS) enabled = false;
    }
  };

  pi.on("before_provider_request", (event, ctx) => {
    safely(() => {
      recordPrefixRequest(state, event.payload, ctx);
    });
  });

  pi.on("message_end", (event, ctx) => {
    safely(() => {
      recordUsage(state, event, ctx);
    });
  });
}
