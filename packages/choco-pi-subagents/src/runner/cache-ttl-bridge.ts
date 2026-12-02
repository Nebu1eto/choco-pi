import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import {
  isJsonRecord,
  type JsonRecord,
  type JsonValue,
  type RuntimeValue,
} from "@choco-pi/shared/runtime-values";

interface RewriteResult {
  value: JsonValue;
  changed: boolean;
}

function stripOneHourTtl(cacheControl: JsonValue): JsonRecord | undefined {
  if (!isJsonRecord(cacheControl) || cacheControl["ttl"] !== "1h") return undefined;
  const next: JsonRecord = {};
  for (const [key, value] of Object.entries(cacheControl)) {
    if (key !== "ttl") next[key] = value;
  }
  return next;
}

function rewriteContentBlock(block: JsonValue): RewriteResult {
  if (!isJsonRecord(block)) return { value: block, changed: false };
  const record: JsonRecord = block;
  const nextCacheControl = stripOneHourTtl(record["cache_control"]);
  const nestedContent = record["content"];
  let nextContent: JsonValue[] | undefined;
  if (Array.isArray(nestedContent)) {
    let nestedChanged = false;
    const mapped = nestedContent.map((entry) => {
      const result = rewriteContentBlock(entry);
      if (result.changed) nestedChanged = true;
      return result.value;
    });
    if (nestedChanged) nextContent = mapped;
  }
  if (nextCacheControl === undefined && nextContent === undefined) {
    return { value: record, changed: false };
  }
  const next: JsonRecord = { ...record };
  if (nextCacheControl !== undefined) next["cache_control"] = nextCacheControl;
  if (nextContent !== undefined) next["content"] = nextContent;
  return { value: next, changed: true };
}

function rewriteMessage(message: JsonValue): RewriteResult {
  if (!isJsonRecord(message)) return { value: message, changed: false };
  const record: JsonRecord = message;
  const nextCacheControl = stripOneHourTtl(record["cache_control"]);
  const content = record["content"];
  let nextContent: JsonValue[] | undefined;
  if (Array.isArray(content)) {
    let contentChanged = false;
    const mapped = content.map((block) => {
      const result = rewriteContentBlock(block);
      if (result.changed) contentChanged = true;
      return result.value;
    });
    if (contentChanged) nextContent = mapped;
  }
  if (nextCacheControl === undefined && nextContent === undefined) {
    return { value: record, changed: false };
  }
  const next: JsonRecord = { ...record };
  if (nextCacheControl !== undefined) next["cache_control"] = nextCacheControl;
  if (nextContent !== undefined) next["content"] = nextContent;
  return { value: next, changed: true };
}

export function stripAnthropicMessageOneHourTtl(payload: RuntimeValue): JsonRecord | undefined {
  if (!isJsonRecord(payload)) return undefined;
  const messages = payload["messages"];
  if (!Array.isArray(messages)) return undefined;
  let anyChanged = false;
  const nextMessages = messages.map((message) => {
    const result = rewriteMessage(message);
    if (result.changed) anyChanged = true;
    return result.value;
  });
  if (!anyChanged) return undefined;
  return { ...payload, messages: nextMessages };
}

export interface CacheTtlRequestContext {
  readonly model?: { readonly provider?: string };
}

export interface CacheTtlRequestEvent {
  readonly payload: RuntimeValue;
}

export interface CacheTtlExtensionRegistrar {
  on(
    event: "before_provider_request",
    handler: (event: CacheTtlRequestEvent, ctx: CacheTtlRequestContext) => JsonRecord | undefined,
  ): void;
}

export function handleSubagentCacheTtlRequest(
  event: CacheTtlRequestEvent,
  ctx: CacheTtlRequestContext,
): JsonRecord | undefined {
  if (ctx.model?.provider !== "anthropic") return undefined;
  if (!isJsonRecord(event.payload)) return undefined;
  return stripAnthropicMessageOneHourTtl(event.payload);
}

export function registerSubagentCacheTtlExtension(pi: CacheTtlExtensionRegistrar): void {
  pi.on("before_provider_request", handleSubagentCacheTtlRequest);
}

export function createSubagentCacheTtlExtension(): ExtensionFactory {
  return (pi) => {
    registerSubagentCacheTtlExtension(pi);
  };
}
