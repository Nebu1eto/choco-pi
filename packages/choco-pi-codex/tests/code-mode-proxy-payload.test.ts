import assert from "node:assert/strict";
import test from "node:test";
import { normalizeContext, type Model, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { isJsonObject, type JsonObject } from "@choco-pi/code-mode/runtime-values";
import { streamCodeModeResponsesProxy } from "../src/providers/code-mode-proxy-provider.ts";

const COMPLETED_STREAM = [
  { type: "response.created", response: { id: "resp_r", status: "in_progress" } },
  { type: "response.completed", response: { id: "resp_r", status: "completed" } },
]
  .map((event) => `data: ${JSON.stringify(event)}\n\n`)
  .join("");

const CONTEXT = normalizeContext({
  systemPrompt: "Secret instructions.",
  messages: [{ role: "user", content: "secret token 1234", timestamp: 1 }],
});

function proxyModel(liteSupported: boolean): Model<"openai-responses"> {
  const model: Model<"openai-responses"> = {
    id: "fixture-model",
    name: "fixture-model",
    api: "openai-responses",
    provider: "fixture-provider",
    baseUrl: "https://proxy.invalid/v1",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 100_000,
    maxTokens: 10_000,
  };
  if (liteSupported) model.compat = { supportsAdditionalTools: true };
  return model;
}

interface ProxyRun {
  sent: JsonObject[];
  stopReason: string;
  errorMessage: string | undefined;
}

async function runWithPayloadHook(
  liteSupported: boolean,
  onPayload: NonNullable<SimpleStreamOptions["onPayload"]>,
): Promise<ProxyRun> {
  const originalFetch = globalThis.fetch;
  const sent: JsonObject[] = [];
  globalThis.fetch = async (_input, init) => {
    const body: unknown = JSON.parse(await new Response(init?.body).text());
    assert.ok(isJsonObject(body));
    sent.push(body);
    return new Response(COMPLETED_STREAM, { headers: { "content-type": "text/event-stream" } });
  };
  try {
    const stream = streamCodeModeResponsesProxy(proxyModel(liteSupported), CONTEXT, {
      apiKey: "fixture-key",
      onPayload,
    });
    const message = await stream.result();
    return { sent, stopReason: message.stopReason, errorMessage: message.errorMessage };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

const REDACTED = {
  model: "fixture-model",
  stream: true,
  input: [{ role: "user", content: "[x]" }],
};

for (const liteSupported of [false, true]) {
  test(`a minimal onPayload replacement is the request that is sent (lite ${liteSupported})`, async () => {
    const run = await runWithPayloadHook(liteSupported, () => REDACTED);

    assert.equal(run.stopReason, "stop");
    assert.equal(run.sent.length, 1);
    const serialized = JSON.stringify(run.sent[0]);
    assert.doesNotMatch(serialized, /secret token 1234|Secret instructions/);
    assert.match(serialized, /\[x\]/);
  });
}

test("an onPayload replacement the proxy cannot send fails visibly and sends nothing", async () => {
  const run = await runWithPayloadHook(false, () => ({ model: "fixture-model", input: [] }));

  assert.equal(run.stopReason, "error");
  assert.deepEqual(run.sent, []);
  assert.match(run.errorMessage ?? "", /^The onPayload replacement cannot be sent .*\/stream/);
});
