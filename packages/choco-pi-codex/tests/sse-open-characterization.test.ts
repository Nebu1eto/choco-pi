import assert from "node:assert/strict";
import test from "node:test";
import { normalizeContext, type Api, type Model } from "@earendil-works/pi-ai";
import { createCodexTransportStream } from "../src/providers/openai-codex/transport-recovery.ts";
import type {
  CodexDiagnosticsEvent,
  OpenAICodexStreamOptions,
} from "../src/providers/openai-codex/types.ts";

const model: Model<Api> = {
  id: "gpt-5.5",
  name: "Fixture",
  api: "openai-codex-responses",
  provider: "openai-codex",
  baseUrl: "https://chatgpt.invalid/backend-api/codex",
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 16_000,
};

function fakeCodexToken(accountId: string): string {
  const payload = Buffer.from(
    JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } }),
  ).toString("base64url");
  return `header.${payload}.signature`;
}

type ScriptedReply = Response | Error;

interface SseRun {
  fetchCalls: number;
  observedStatuses: number[];
  eventTypes: string[];
  errorMessage: string | undefined;
  text: string | undefined;
  diagnostics: CodexDiagnosticsEvent[];
}

function completedSse(): Response {
  const events = [
    { type: "response.created", response: { id: "resp-sse" } },
    {
      type: "response.output_item.done",
      item: {
        type: "message",
        id: "msg-sse",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "Streamed.", annotations: [] }],
      },
    },
    {
      type: "response.completed",
      response: {
        id: "resp-sse",
        status: "completed",
        usage: { input_tokens: 3, output_tokens: 1 },
      },
    },
  ];
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

async function runSse(
  sessionId: string,
  replies: readonly ScriptedReply[],
  maxRetries: number,
): Promise<SseRun> {
  const queue = [...replies];
  const run: SseRun = {
    fetchCalls: 0,
    observedStatuses: [],
    eventTypes: [],
    errorMessage: undefined,
    text: undefined,
    diagnostics: [],
  };
  const options: OpenAICodexStreamOptions = {
    apiKey: fakeCodexToken("acct-sse"),
    sessionId,
    transport: "sse",
    backgroundCompactionLane: true,
    validateBackgroundCompactionPayload: () => true,
    maxRetries,
    fetch: () => {
      run.fetchCalls += 1;
      const reply = queue.shift() ?? new Error("script exhausted");
      return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply);
    },
    onResponse: (response) => {
      run.observedStatuses.push(response.status);
    },
  };
  const stream = createCodexTransportStream(model, normalizeContext({ messages: [] }), options, {
    getDiagnostics: () => (event) => {
      run.diagnostics.push(event);
    },
    prepareRequestBody: () =>
      Promise.resolve({
        model: model.id,
        store: false,
        stream: true,
        input: [],
        text: { verbosity: "medium" },
        include: [],
        tool_choice: "auto",
        parallel_tool_calls: false,
      }),
  });
  for await (const event of stream) {
    run.eventTypes.push(event.type);
    if (event.type === "error") run.errorMessage = event.error.errorMessage;
    if (event.type === "done") {
      const first = event.message.content[0];
      run.text = first?.type === "text" ? first.text : undefined;
    }
  }
  return run;
}

function diagnosticTrail(run: SseRun): string[] {
  return run.diagnostics.map((event) => {
    if (event.type === "failure" || event.type === "retry") {
      return `${event.type}:${event.failure.category}`;
    }
    return event.type;
  });
}

function jsonError(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ error: { code, message } }), { status });
}

const EXHAUSTED = "Codex stream retry budget was exhausted before a response completed.";

test("SSE network failures retry inside and across stream attempts before failing", async () => {
  const run = await runSse(
    "sse-network",
    [new TypeError("fetch failed"), new TypeError("fetch failed again")],
    1,
  );
  assert.equal(run.fetchCalls, 4);
  assert.deepEqual(run.observedStatuses, []);
  assert.deepEqual(run.eventTypes, ["error"]);
  assert.equal(run.errorMessage, EXHAUSTED);
  assert.deepEqual(diagnosticTrail(run), [
    "request",
    "retry:connection",
    "request",
    "failure:transport",
  ]);
});

test("SSE recovers from a network failure on the next request attempt", async () => {
  const run = await runSse("sse-recover", [new TypeError("fetch failed"), completedSse()], 1);
  assert.equal(run.fetchCalls, 2);
  assert.deepEqual(run.observedStatuses, [200]);
  assert.deepEqual(run.eventTypes, ["start", "text_start", "text_end", "done"]);
  assert.equal(run.text, "Streamed.");
  assert.deepEqual(diagnosticTrail(run), ["request", "usage"]);
});

test("SSE treats an AbortError from fetch as an aborted request", async () => {
  const run = await runSse(
    "sse-abort",
    [Object.assign(new Error("stop"), { name: "AbortError" })],
    1,
  );
  assert.equal(run.fetchCalls, 3);
  assert.equal(run.errorMessage, EXHAUSTED);
  assert.deepEqual(diagnosticTrail(run), [
    "request",
    "retry:aborted",
    "request",
    "failure:transport",
  ]);
});

test("SSE retries a retryable status and reports every response status", async () => {
  const run = await runSse(
    "sse-status",
    [new Response("busy", { status: 503 }), completedSse()],
    1,
  );
  assert.equal(run.fetchCalls, 2);
  assert.deepEqual(run.observedStatuses, [503, 200]);
  assert.equal(run.text, "Streamed.");
  assert.deepEqual(diagnosticTrail(run), ["request", "usage"]);
});

test("SSE status failures keep their error category and message", async () => {
  const exhausted = await runSse("sse-exhausted", [new Response("busy", { status: 503 })], 0);
  assert.equal(exhausted.fetchCalls, 1);
  assert.equal(exhausted.errorMessage, EXHAUSTED);
  assert.deepEqual(diagnosticTrail(exhausted), ["request", "failure:transport"]);

  const overloaded = await runSse(
    "sse-overloaded",
    [jsonError(503, "server_is_overloaded", "Overloaded")],
    0,
  );
  assert.equal(overloaded.fetchCalls, 1);
  assert.deepEqual(overloaded.diagnostics.at(-1), {
    type: "failure",
    lane: "response",
    transport: "sse",
    failure: { category: "overload", code: "server_is_overloaded", status: 503 },
  });

  const coded = await runSse("sse-coded", [jsonError(400, "invalid_prompt", "Bad prompt")], 0);
  assert.equal(
    coded.errorMessage,
    "OpenAI blocked this request (invalid_prompt - reason unknown).",
  );
  assert.deepEqual(coded.diagnostics.at(-1), {
    type: "failure",
    lane: "response",
    transport: "sse",
    failure: { category: "transport", code: "invalid_prompt", status: 400 },
  });

  const plain = await runSse(
    "sse-plain",
    [new Response("nope", { status: 400, statusText: "Bad Request" })],
    0,
  );
  assert.deepEqual(plain.observedStatuses, [400]);
  assert.equal(plain.errorMessage, "nope");
  assert.deepEqual(diagnosticTrail(plain), ["request", "failure:transport"]);
});
