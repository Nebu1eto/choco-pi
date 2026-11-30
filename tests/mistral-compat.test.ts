import assert from "node:assert/strict";
import test from "node:test";
import {
  isContextOverflow,
  isRetryableAssistantError,
  type AssistantMessage,
  type ToolResultMessage,
} from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { createMistralCompatHandler } from "../profile/extensions/mistral-compat.ts";
import {
  hintMistralToolResult,
  normalizeMistralOverflow,
  OVERFLOW_PREFIX,
} from "../profile/extensions/lib/mistral-compat.ts";

// Captured from the live Mistral API on 2026-12-01 (mistral-small-latest, 262144-token window).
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

// Every non-target identity must be left untouched; the matrix includes look-alikes.
const NON_TARGETS: Array<[string, string]> = [
  ["anthropic", "claude-opus-5-5"],
  ["openai-codex", "gpt-6.2-sol"],
  ["google", "gemini-4-hydrogen"],
  ["synthetic", "hf:moonshotai/Kimi-K3.1-Pro"],
  ["mistral", "codestral-latest"],
  ["mistral", "devstral-latest"],
  ["mistral", "mistral-large-2512"],
  ["mistral", "ministral-8b-latest"],
  ["synthetic", "mistral-medium-latest"],
  ["my-proxy", "mistral-small-latest"],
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
  // When this fails, pi-ai learned the wording: delete normalizeMistralOverflow and this test.
  assert.equal(isContextOverflow(assistant("mistral", "mistral-small-latest")), false);
});

test("overflow rewrite leaves non-targets and other errors unchanged", () => {
  for (const [provider, model] of NON_TARGETS) {
    assert.equal(
      normalizeMistralOverflow(assistant(provider, model)),
      undefined,
      provider + "/" + model,
    );
  }
  const target = (patch: Partial<AssistantMessage>) =>
    assistant("mistral", "mistral-small-latest", patch);
  for (const message of [
    target({ errorMessage: EFFORT_ERROR }),
    target({ errorMessage: "Mistral API error (429): rate limit exceeded" }),
    target({ errorMessage: "Prompt is too large for model with 131072 maximum context length" }),
    target({ errorMessage: undefined }),
    target({ stopReason: "stop" }),
    target({ stopReason: "aborted" }),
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
    producer: caller("mistral", "mistral-small-latest", "// note\n" + UNAWAITED),
  });
  assert.equal(
    hinted?.content[0]?.type === "text" ? hinted.content[0].text : "",
    "Script completed\n[hint] This cell emitted nothing. A tools.* call without await is discarded; use `text(JSON.stringify(await tools.exec_command(...)))`.",
  );
});

test("hints never fire for non-targets, correct cells, other errors, or without Code Mode", () => {
  const bashResult = result("bash", "Tool bash not found", true);
  const silent = result("exec", "Script completed", false);
  for (const [provider, model] of NON_TARGETS) {
    assert.equal(
      hintMistralToolResult(bashResult, { activeTools: ACTIVE, producer: caller(provider, model) }),
      undefined,
    );
    assert.equal(
      hintMistralToolResult(silent, {
        activeTools: ACTIVE,
        producer: caller(provider, model, UNAWAITED),
      }),
      undefined,
    );
  }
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
    [silent, small("text(String(1));"), ACTIVE],
    [result("exec", "Script completed", true), small(UNAWAITED), ACTIVE],
  ];
  for (const [message, producer, activeTools] of cases) {
    assert.equal(
      hintMistralToolResult(message, { activeTools, producer }),
      undefined,
      JSON.stringify(message.content),
    );
  }
});

const handler = createMistralCompatHandler(() => ACTIVE);

function branch(producer: AssistantMessage): SessionEntry[] {
  return [{ type: "message", id: "a", parentId: null, timestamp: "t", message: producer }];
}

test("the extension replaces messages only for target sessions and target producers", () => {
  const target = { provider: "mistral", id: "mistral-medium-latest" };
  const bashResult = result("bash", "Tool bash not found", true);
  const targetBranch = branch(caller("mistral", "mistral-medium-latest"));
  assert.ok(
    handler(
      { type: "message_end", message: bashResult },
      { model: target, sessionManager: { getBranch: () => targetBranch } },
    ),
  );
  assert.ok(
    handler(
      { type: "message_end", message: assistant("mistral", "mistral-medium-latest") },
      { model: target, sessionManager: { getBranch: () => [] } },
    ),
  );
  for (const [provider, id] of NON_TARGETS) {
    const other = { provider, id };
    const otherBranch = branch(caller(provider, id));
    let walked = false;
    const sessionManager = { getBranch: () => ((walked = true), otherBranch) };
    assert.equal(
      handler({ type: "message_end", message: bashResult }, { model: other, sessionManager }),
      undefined,
    );
    assert.equal(
      handler(
        { type: "message_end", message: assistant(provider, id) },
        { model: other, sessionManager },
      ),
      undefined,
    );
    assert.equal(walked, false, "non-target sessions never read the branch");
  }
  // A session switched to a target model mid-turn still leaves the other model's call untouched.
  const switched = branch(caller("anthropic", "claude-opus-5-5"));
  assert.equal(
    handler(
      { type: "message_end", message: bashResult },
      { model: target, sessionManager: { getBranch: () => switched } },
    ),
    undefined,
  );
  assert.equal(
    handler(
      { type: "message_end", message: bashResult },
      { model: undefined, sessionManager: { getBranch: () => targetBranch } },
    ),
    undefined,
  );
});
