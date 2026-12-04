import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import {
  isRuntimeArray,
  isRuntimeRecord,
  type RuntimeRecord,
  type RuntimeValue,
} from "@choco-pi/shared/runtime-values";

type WritableRecord = { [key: string]: RuntimeValue };

interface RewriteResult {
  value: RuntimeValue;
  changed: boolean;
}

function stripOneHourTtl(cacheControl: RuntimeValue): WritableRecord | undefined {
  if (!isRuntimeRecord(cacheControl) || cacheControl.ttl !== "1h") return undefined;
  const next: WritableRecord = {};
  for (const [key, value] of Object.entries(cacheControl)) {
    if (key !== "ttl") next[key] = value;
  }
  return next;
}

function withRewrites(
  record: RuntimeRecord,
  cacheControl: WritableRecord | undefined,
  content: RuntimeValue[] | undefined,
): RuntimeRecord {
  const next: WritableRecord = {};
  Object.assign(next, record);
  if (cacheControl !== undefined) next.cache_control = cacheControl;
  if (content !== undefined) next.content = content;
  return next;
}

function rewriteContentBlock(block: RuntimeValue): RewriteResult {
  if (!isRuntimeRecord(block)) return { value: block, changed: false };
  const nextCacheControl = stripOneHourTtl(block.cache_control);
  const nestedContent = block.content;
  let nextContent: RuntimeValue[] | undefined;
  if (isRuntimeArray(nestedContent)) {
    let nestedChanged = false;
    const mapped = nestedContent.map((entry) => {
      const result = rewriteContentBlock(entry);
      if (result.changed) nestedChanged = true;
      return result.value;
    });
    if (nestedChanged) nextContent = mapped;
  }
  if (nextCacheControl === undefined && nextContent === undefined) {
    return { value: block, changed: false };
  }
  return { value: withRewrites(block, nextCacheControl, nextContent), changed: true };
}

function rewriteMessage(message: RuntimeValue): RewriteResult {
  if (!isRuntimeRecord(message)) return { value: message, changed: false };
  const nextCacheControl = stripOneHourTtl(message.cache_control);
  const content = message.content;
  let nextContent: RuntimeValue[] | undefined;
  if (isRuntimeArray(content)) {
    let contentChanged = false;
    const mapped = content.map((block) => {
      const result = rewriteContentBlock(block);
      if (result.changed) contentChanged = true;
      return result.value;
    });
    if (contentChanged) nextContent = mapped;
  }
  if (nextCacheControl === undefined && nextContent === undefined) {
    return { value: message, changed: false };
  }
  return { value: withRewrites(message, nextCacheControl, nextContent), changed: true };
}

export function stripAnthropicMessageOneHourTtl(payload: RuntimeValue): RuntimeRecord | undefined {
  if (!isRuntimeRecord(payload)) return undefined;
  const messages = payload.messages;
  if (!isRuntimeArray(messages)) return undefined;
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
    handler: (
      event: CacheTtlRequestEvent,
      ctx: CacheTtlRequestContext,
    ) => RuntimeRecord | undefined,
  ): void;
}

export function handleSubagentCacheTtlRequest(
  event: CacheTtlRequestEvent,
  ctx: CacheTtlRequestContext,
): RuntimeRecord | undefined {
  if (ctx.model?.provider !== "anthropic") return undefined;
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
