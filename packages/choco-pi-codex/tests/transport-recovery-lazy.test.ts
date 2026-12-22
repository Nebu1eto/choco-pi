import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { normalizeContext, type Api, type Model } from "@earendil-works/pi-ai";
import { resolveCodexWebSocketUrl } from "../src/providers/openai-codex/headers.ts";
import {
  clearCanonicalSessions,
  recordCanonicalSessionResponse,
} from "../src/providers/openai-codex/session-continuity.ts";
import {
  createCodexTransportStream,
  type CodexTransportRecoveryDependencies,
} from "../src/providers/openai-codex/transport-recovery.ts";
import type {
  CanonicalHistoryDecision,
  CodexDiagnosticsEvent,
  ResponsesBody,
} from "../src/providers/openai-codex/types.ts";

const SESSION = "lazy-recovery";
const ACCOUNT = "acct-lazy";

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

const apiKey = `header.${Buffer.from(
  JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: ACCOUNT } }),
).toString("base64url")}.signature`;

function userItem(text: string) {
  return { role: "user", content: [{ type: "input_text", text }] };
}

function requestBody(texts: readonly string[]): ResponsesBody {
  return {
    model: model.id,
    store: false,
    stream: true,
    input: texts.map(userItem),
    text: { verbosity: "medium" },
    include: [],
    tool_choice: "auto",
    parallel_tool_calls: false,
  };
}

function rememberFirstTurn(t: TestContext): void {
  t.after(() => {
    clearCanonicalSessions(SESSION);
  });
  recordCanonicalSessionResponse({
    sessionId: SESSION,
    url: resolveCodexWebSocketUrl(model.baseUrl),
    accountId: ACCOUNT,
    requestBody: requestBody(["first"]),
    responseItems: [],
  });
}

async function runWebSocketTurn(
  diagnostics: CodexDiagnosticsEvent[] | undefined,
): Promise<CanonicalHistoryDecision | undefined> {
  let decision: CanonicalHistoryDecision | undefined;
  const deps: CodexTransportRecoveryDependencies = {
    prepareRequestBody: () => Promise.resolve(requestBody(["first", "second"])),
    processWebSocketStream: (...args) => {
      args[3].stopReason = "stop";
      decision = args[11]?.decision;
      return Promise.resolve();
    },
  };
  if (diagnostics) deps.getDiagnostics = () => (event) => diagnostics.push(event);
  const stream = createCodexTransportStream(
    model,
    normalizeContext({ messages: [] }),
    { apiKey, sessionId: SESSION, transport: "websocket" },
    deps,
  );
  const types: string[] = [];
  for await (const event of stream) types.push(event.type);
  assert.deepEqual(types, ["done"]);
  return decision;
}

test("a WebSocket turn that succeeds neither compresses nor copies the history", async (t) => {
  rememberFirstTurn(t);
  const compress = t.mock.method(zlib, "zstdCompressSync");
  const clone = t.mock.method(globalThis, "structuredClone");

  assert.equal(await runWebSocketTurn(undefined), undefined);
  assert.equal(compress.mock.callCount(), 0);
  assert.equal(clone.mock.callCount(), 0);

  assert.equal(await runWebSocketTurn([]), "validated");
  assert.equal(compress.mock.callCount(), 0);
  assert.equal(clone.mock.callCount(), 0);
});

test("the SSE fallback compresses once and reuses the body for every attempt", async (t) => {
  rememberFirstTurn(t);
  const compress = t.mock.method(zlib, "zstdCompressSync");
  const diagnostics: CodexDiagnosticsEvent[] = [];
  const sent: { encoding: string | null; body: string }[] = [];
  const stream = createCodexTransportStream(
    model,
    normalizeContext({ messages: [] }),
    {
      apiKey,
      sessionId: SESSION,
      transport: "websocket",
      maxRetries: 1,
      fetch: async (_url, init) => {
        const bytes = Buffer.from(await new Response(init?.body).arrayBuffer());
        sent.push({
          encoding: new Headers(init?.headers).get("content-encoding"),
          body: (await promisify(zlib.zstdDecompress)(bytes)).toString("utf8"),
        });
        const event = {
          type: "response.failed",
          response: { error: { code: "server_error", message: "try again" } },
        };
        return new Response(`data: ${JSON.stringify(event)}\n\n`, { status: 200 });
      },
    },
    {
      getDiagnostics: () => (event) => diagnostics.push(event),
      prepareRequestBody: () => Promise.resolve(requestBody(["first", "second"])),
      processWebSocketStream: () => Promise.reject(new Error("Unexpected server response: 426")),
    },
  );
  for await (const _event of stream);

  const expected = { encoding: "zstd", body: JSON.stringify(requestBody(["first", "second"])) };
  assert.deepEqual(sent, [expected, expected]);
  assert.equal(compress.mock.callCount(), 1);
  assert.deepEqual(
    diagnostics.flatMap((event) => (event.type === "request" ? [event.canonicalHistory] : [])),
    ["validated", "validated"],
  );
});
