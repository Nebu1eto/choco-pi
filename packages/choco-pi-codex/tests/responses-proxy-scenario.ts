import { obj, str } from "@earendil-works/pi-schema";
import assert from "node:assert/strict";
import { isJsonObject, type JsonObject } from "@choco-pi/code-mode/runtime-values";
import { normalizeContext, type Model } from "@earendil-works/pi-ai";
import { streamCodeModeResponsesProxy } from "../src/providers/code-mode-proxy-provider.ts";
import type { CodexStreamEvent } from "../src/providers/openai-codex/types.ts";
import { requestUrl } from "./request-url.ts";

interface CapturedProxyRequest {
  url: string;
  authorization: string | null;
  body: JsonObject;
}

function proxyModel(id: string): Model<"openai-responses"> {
  return {
    id,
    name: id,
    api: "openai-responses",
    provider: "fixture-provider",
    baseUrl: "https://proxy.invalid/v1",
    reasoning: true,
    input: ["text"],
    cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 100_000,
  };
}

const PATCH_TOOL = {
  name: "apply_patch",
  description: "Apply a patch.",
  parameters: obj({ input: str() }),
  constrainedSampling: { type: "grammar", variants: { openai_lark: "start: /.+/" } },
} as const;
const READ_TOOL = {
  name: "read",
  description: "Read a file.",
  parameters: obj({ path: str() }, { open: true }),
};

const PROXY_TRANSCRIPT = normalizeContext({
  systemPrompt: "Proxy instructions.",
  tools: [READ_TOOL, PATCH_TOOL],
  messages: [{ role: "user", content: "Patch it.", timestamp: 1 }],
});

const PROXY_EVENTS: CodexStreamEvent[] = [
  { type: "response.created", response: { id: "resp_p", status: "in_progress" } },
  { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_p" } },
  { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "Patching." },
  {
    type: "response.output_item.done",
    output_index: 0,
    item: { type: "message", id: "msg_p", content: [{ type: "output_text", text: "Patching." }] },
  },
  {
    type: "response.output_item.done",
    output_index: 1,
    item: {
      type: "custom_tool_call",
      id: "ctc_p",
      call_id: "call_p",
      name: "apply_patch",
      input: "*** Begin Patch",
    },
  },
  {
    type: "response.completed",
    response: { id: "resp_p", status: "completed", usage: { input_tokens: 7, output_tokens: 3 } },
  },
];

function sseBody(events: readonly CodexStreamEvent[]): string {
  return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
}

async function capture(
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
): Promise<CapturedProxyRequest> {
  const body: unknown = JSON.parse(await new Response(init?.body).text());
  assert.ok(isJsonObject(body));
  return {
    url: requestUrl(input),
    authorization: new Headers(init?.headers).get("authorization"),
    body,
  };
}

export async function runProxyScenario(modelId: string): Promise<string> {
  const originalFetch = globalThis.fetch;
  const requests: CapturedProxyRequest[] = [];
  globalThis.fetch = async (input, init) => {
    requests.push(await capture(input, init));
    return new Response(sseBody(PROXY_EVENTS), {
      headers: { "content-type": "text/event-stream" },
    });
  };
  try {
    const stream = streamCodeModeResponsesProxy(proxyModel(modelId), PROXY_TRANSCRIPT, {
      apiKey: "fixture-key",
    });
    const eventTypes: string[] = [];
    for await (const event of stream) eventTypes.push(event.type);
    const message = await stream.result();
    return JSON.stringify({
      requests,
      eventTypes,
      message: { ...message, timestamp: 0, durationMs: 0 },
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
}
