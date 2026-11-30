import assert from "node:assert/strict";
import test from "node:test";
import {
  isContextOverflow,
  isRetryableAssistantError,
  type AssistantMessage,
  type ToolResultMessage,
} from "@earendil-works/pi-ai";
import type { ContextEvent } from "@earendil-works/pi-coding-agent";
import { TURN_LIMIT_STEER } from "../packages/choco-pi-subagents/src/runner/turn-limit.ts";
import {
  createMistralContextHandler,
  handleMistralMessageEnd,
} from "../profile/extensions/mistral-compat.ts";
import {
  hintMistralToolResult,
  normalizeMistralOverflow,
  OVERFLOW_PREFIX,
  SUBAGENT_TURN_LIMIT_STEER,
} from "../profile/extensions/lib/mistral-compat.ts";

const OVERFLOW_ERROR =
  'Mistral API error (400): {"object":"error","message":"Prompt 777916 > 262144 maximum context length","type":"invalid_request_prompt_too_long","param":null,"code":"3059","raw_status_code":400}';
const EFFORT_ERROR =
  'Mistral API error (400): {"object":"error","message":"reasoning_effort=\'low\' is not supported for this model.","type":"invalid_request_invalid_args","code":"3051","raw_status_code":400}';

const usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistant(
  provider: string,
  model: string,
  patch: Partial<AssistantMessage> = {},
): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: "mistral-conversations",
    provider,
    model,
    usage,
    stopReason: "error",
    errorMessage: OVERFLOW_ERROR,
    timestamp: 1,
    ...patch,
  };
}

function caller(provider: string, model: string, code?: string): AssistantMessage {
  return assistant(provider, model, {
    stopReason: "toolUse",
    errorMessage: undefined,
    content: [
      {
        type: "toolCall",
        id: "c1",
        name: code === undefined ? "bash" : "exec",
        arguments: code === undefined ? {} : { code },
      },
    ],
  });
}

function result(toolName: string, text: string, isError: boolean): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId: "c1",
    toolName,
    content: [{ type: "text", text }],
    isError,
    timestamp: 2,
  };
}

const ACTIVE = ["exec", "wait", "tool_search", "Agent"];
const UNAWAITED = 'tools.exec_command({description: "x", cmd: "cat a"});';

const NON_TARGETS: Array<[string, string]> = [
  ["anthropic", "claude-opus-5-5"],
  ["mistral", "codestral-latest"],
  ["synthetic", "mistral-medium-latest"],
];

test("the captured Mistral overflow is rewritten into one pi-ai recognizes as overflow", () => {
  for (const model of ["mistral-large-latest", "mistral-medium-latest", "mistral-small-latest"]) {
    const original = assistant("mistral", model);
    const rewritten = normalizeMistralOverflow(original);
    assert.ok(rewritten, model);
    assert.equal(rewritten.errorMessage, OVERFLOW_PREFIX + OVERFLOW_ERROR);
    assert.equal(isContextOverflow(rewritten), true);
    assert.equal(isRetryableAssistantError(rewritten), false);
    assert.deepEqual({ ...rewritten, errorMessage: OVERFLOW_ERROR }, original);
  }
});

test("canary: pi-ai does not yet recognize the Mistral overflow wording", () => {
  assert.equal(isContextOverflow(assistant("mistral", "mistral-small-latest")), false);
});

test("overflow rewrite leaves other errors unchanged", () => {
  const target = (patch: Partial<AssistantMessage>) =>
    assistant("mistral", "mistral-small-latest", patch);
  for (const message of [
    target({ errorMessage: EFFORT_ERROR }),
    target({ errorMessage: "Mistral API error (429): rate limit exceeded" }),
    target({ errorMessage: "Prompt is too large for model with 131072 maximum context length" }),
    target({ stopReason: "stop" }),
  ]) {
    assert.equal(normalizeMistralOverflow(message), undefined, String(message.errorMessage));
  }
});

test("direct calls to exec-only or invented tools get a hint for target models", () => {
  const bash = hintMistralToolResult(result("bash", "Tool bash not found", true), {
    activeTools: ACTIVE,
    producer: caller("mistral", "mistral-medium-latest"),
  });
  assert.match(
    bash?.content[0]?.type === "text" ? bash.content[0].text : "",
    /^Tool bash not found\n\[hint\] bash is not a direct tool\. .*await tools\.bash\(\{\.\.\.\}\).*Direct tools: Agent, exec, tool_search, wait\.$/,
  );
  const dotted = hintMistralToolResult(
    result("tools.apply_patch", "Tool tools.apply_patch not found", true),
    {
      activeTools: ACTIVE,
      producer: caller("mistral", "mistral-small-latest"),
    },
  );
  assert.match(
    dotted?.content[0]?.type === "text" ? dotted.content[0].text : "",
    /\[hint\] Names under tools\. are not direct tools; .*`await tools\.apply_patch\(\.\.\.\)`\.$/,
  );
});

test("a silent cell with an unawaited tools call gets a hint for target models", () => {
  const hinted = hintMistralToolResult(result("exec", "Script completed", false), {
    activeTools: ACTIVE,
    producer: caller("mistral", "mistral-small-latest", "const a = 1;\n" + UNAWAITED),
  });
  assert.equal(
    hinted?.content[0]?.type === "text" ? hinted.content[0].text : "",
    "Script completed\n[hint] This cell emitted nothing. A tools.* call without await is discarded; use `text(JSON.stringify(await tools.exec_command(...)))`.",
  );
});

test("hints never fire for correct cells, other errors, or without Code Mode", () => {
  const bashResult = result("bash", "Tool bash not found", true);
  const silent = result("exec", "Script completed", false);
  const small = (code?: string) => caller("mistral", "mistral-small-latest", code);
  const cases: Array<[ToolResultMessage, AssistantMessage | undefined, readonly string[]]> = [
    [bashResult, small(), ["read", "bash"]],
    [bashResult, small(), ["bash", "exec"]],
    [bashResult, undefined, ACTIVE],
    [{ ...bashResult, toolCallId: "other" }, small(), ACTIVE],
    [result("bash", "Tool bash failed", true), small(), ACTIVE],
    [result("exec", "Script completed\nhello", false), small(UNAWAITED), ACTIVE],
    [silent, small('await tools.exec_command({cmd: "x"});'), ACTIVE],
    [silent, small('const r = tools.exec_command({cmd: "x"});'), ACTIVE],
    [silent, small('await\n  tools.exec_command({cmd: "x"});'), ACTIVE],
    [silent, small("const example = '; tools.exec_command({})';"), ACTIVE],
  ];
  for (const [message, producer, activeTools] of cases) {
    assert.equal(
      hintMistralToolResult(message, { activeTools, producer }),
      undefined,
      JSON.stringify(message.content),
    );
  }
});

const contextHandler = createMistralContextHandler(() => ACTIVE);

function contextOf(producer: AssistantMessage): ContextEvent {
  return { type: "context", messages: [producer, result("bash", "Tool bash not found", true)] };
}

test("message_end rewrites overflow errors and leaves tool results alone", () => {
  const overflow = assistant("mistral", "mistral-medium-latest");
  assert.ok(handleMistralMessageEnd({ type: "message_end", message: overflow }));
  const bashResult = result("bash", "Tool bash not found", true);
  assert.equal(handleMistralMessageEnd({ type: "message_end", message: bashResult }), undefined);
});

test("hints are added per request only when recipient and producer are targets", () => {
  const target = { provider: "mistral", id: "mistral-medium-latest" };
  const hinted = contextHandler(contextOf(caller("mistral", "mistral-medium-latest")), {
    model: target,
  });
  const last = hinted?.messages?.at(-1);
  const text =
    last?.role === "toolResult" && last.content[0]?.type === "text" ? last.content[0].text : "";
  assert.match(text, /^Tool bash not found\n\[hint\] /);
  for (const [provider, id] of NON_TARGETS) {
    const event = contextOf(caller("mistral", "mistral-medium-latest"));
    const before = JSON.stringify(event.messages);
    assert.equal(
      contextHandler(event, { model: { provider, id } }),
      undefined,
      provider + "/" + id,
    );
    assert.equal(JSON.stringify(event.messages), before);
    assert.equal(contextHandler(contextOf(caller(provider, id)), { model: target }), undefined);
  }
  const missingModel = contextOf(caller("mistral", "mistral-medium-latest"));
  assert.equal(contextHandler(missingModel, { model: undefined }), undefined);
});

function steerAfter(limitTurn: AssistantMessage, text = TURN_LIMIT_STEER): ContextEvent {
  const steer = { role: "user" as const, content: [{ type: "text" as const, text }], timestamp: 3 };
  return { type: "context", messages: [limitTurn, steer] };
}

test("the steer is extended per request only after a target limit turn sent to a target", () => {
  assert.equal(SUBAGENT_TURN_LIMIT_STEER, TURN_LIMIT_STEER);
  const target = { provider: "mistral", id: "mistral-small-latest" };
  const extended = contextHandler(steerAfter(caller("mistral", "mistral-small-latest")), {
    model: target,
  });
  const last = extended?.messages?.at(-1);
  const text =
    last?.role === "user" && Array.isArray(last.content) && last.content[0]?.type === "text"
      ? last.content[0].text
      : "";
  assert.equal(text, TURN_LIMIT_STEER + "\nDo not call more tools.");
  for (const [provider, id] of NON_TARGETS) {
    const fromTarget = steerAfter(caller("mistral", "mistral-small-latest"));
    assert.equal(
      contextHandler(fromTarget, { model: { provider, id } }),
      undefined,
      provider + "/" + id,
    );
    assert.equal(contextHandler(steerAfter(caller(provider, id)), { model: target }), undefined);
  }
  const other = steerAfter(caller("mistral", "mistral-small-latest"), "Keep going.");
  assert.equal(contextHandler(other, { model: target }), undefined);
});
