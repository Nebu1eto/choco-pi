import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type {
  AssistantImages,
  ClassifierApi,
  ClassifierContext,
  ClassifierModel,
  ClassifierResult,
  ImageModel,
  ImageApi,
  ImagesContext,
  Model,
  Api,
  ModelType,
  ModelTypeMap,
  Usage,
} from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import {
  FixtureModelRegistry,
  makeReadonlySessionManager,
} from "../../../tests/helpers/host-fixtures.ts";
import { isJsonObject } from "../src/adapter/runtime-values.ts";
import type { BoundaryValue } from "../src/tools/boundary.ts";
import { codeModeHostBinaryPath } from "../src/tools/code-mode/binary.ts";
import { CodeModeHostClient } from "../src/tools/code-mode/host-client.ts";
import {
  CodeModeModelCalls,
  MAX_CONCURRENT_MODEL_CALLS,
  modelsGlobalPreamble,
} from "../src/tools/code-mode/model-globals.ts";
import type { RuntimeResponse } from "../src/tools/code-mode/types.ts";
import { createToolContextFixture } from "./tool-context-fixture.ts";

function field(value: BoundaryValue, ...path: string[]): BoundaryValue {
  let current = value;
  for (const key of path) current = isJsonObject(current) ? current[key] : undefined;
  return current;
}

const PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const ACME_BASE_URL = "https://acme.invalid";
const FREE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const IMAGE_MODEL: ImageModel<ImageApi> = {
  type: "image",
  provider: "acme",
  id: "painter",
  name: "Painter",
  api: "pi-image",
  baseUrl: ACME_BASE_URL,
  input: ["text"],
  output: ["image"],
  cost: FREE,
  headers: { authorization: "secret" },
};
const CHAT_MODEL: Model<Api> = {
  provider: "acme",
  id: "talker",
  name: "Talker",
  api: "openai-completions",
  baseUrl: ACME_BASE_URL,
  reasoning: false,
  input: ["text"],
  cost: FREE,
  contextWindow: 32000,
  maxTokens: 4096,
};
const CLASSIFIER_MODEL: ClassifierModel<ClassifierApi> = {
  type: "classifier",
  provider: "acme",
  id: "judge",
  name: "Judge",
  api: "pi-decision",
  baseUrl: ACME_BASE_URL,
  input: ["text", "image"],
  cost: FREE,
  contextWindow: 32000,
  headers: { authorization: "secret" },
};

type ModelsByType = { [Type in ModelType]: ModelTypeMap[Type][] };

const LISTED_MODELS: ModelsByType = {
  chat: [CHAT_MODEL],
  image: [IMAGE_MODEL],
  classifier: [CLASSIFIER_MODEL],
};
const AVAILABLE_MODELS: ModelsByType = {
  chat: [],
  image: [IMAGE_MODEL],
  classifier: [CLASSIFIER_MODEL],
};

interface ImagesCall {
  context: ImagesContext;
  aspectRatio?: string | undefined;
  size?: string | undefined;
  signal?: AbortSignal | undefined;
  sessionId?: string | undefined;
}

interface ClassifierCall {
  context: ClassifierContext;
  signal?: AbortSignal | undefined;
  sessionId?: string | undefined;
}

function usage(total: number): Usage {
  return {
    input: 1,
    output: 2,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 3,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total },
  };
}

function imagesResult(stopReason: AssistantImages["stopReason"] = "stop"): AssistantImages {
  return {
    api: "pi-image",
    provider: "acme",
    model: "painter",
    output: stopReason === "stop" ? [{ type: "image", data: PIXEL, mimeType: "image/png" }] : [],
    usage: usage(0.5),
    stopReason,
    timestamp: 0,
  };
}

function classifierResult(
  stopReason: ClassifierResult["stopReason"] = "stop",
  overrides: Partial<ClassifierResult> = {},
): ClassifierResult {
  return {
    api: "pi-decision",
    provider: "acme",
    model: "judge",
    answers:
      stopReason === "stop"
        ? {
            sentiment: {
              type: "choice",
              choice: "positive",
              probabilities: { positive: 0.9, negative: 0.1 },
              confidence: 0.9,
            },
            urgency: { type: "score", score: 1.5, confidence: 0.8 },
            broken: { type: "bool", probability: 0.25 },
          }
        : {},
    usage: usage(0.25),
    responseId: "resp-classify-1",
    stopReason,
    timestamp: 0,
    ...overrides,
  };
}

type ImagesHandler = (call: ImagesCall) => Promise<AssistantImages>;
type ClassifierHandler = (call: ClassifierCall) => Promise<ClassifierResult>;

class BridgeModelRegistry extends FixtureModelRegistry {
  readonly imageCalls: ImagesCall[] = [];
  readonly classifyCalls: ClassifierCall[] = [];
  readonly #generate: ImagesHandler;
  readonly #classify: ClassifierHandler;

  constructor(generate: ImagesHandler, classify: ClassifierHandler) {
    super([]);
    this.#generate = generate;
    this.#classify = classify;
  }

  override getModelsOfType<TType extends ModelType>(type: TType): readonly ModelTypeMap[TType][] {
    return LISTED_MODELS[type];
  }

  override getAvailableOfType<TType extends ModelType>(
    type: TType,
    _provider?: string,
    options?: Parameters<ModelRegistry["getAvailableOfType"]>[2],
  ): Promise<readonly ModelTypeMap[TType][]> {
    assert.ok(options?.signal instanceof AbortSignal);
    return Promise.resolve(AVAILABLE_MODELS[type]);
  }

  override getModelOfType<TType extends ModelType>(
    type: TType,
    provider: string,
    modelId: string,
  ): ModelTypeMap[TType] | undefined {
    return LISTED_MODELS[type].find((model) => model.provider === provider && model.id === modelId);
  }

  override classify(
    _model: ClassifierModel<ClassifierApi>,
    context: ClassifierContext,
    options?: Omit<ClassifierCall, "context">,
  ): Promise<ClassifierResult> {
    const call: ClassifierCall = { context, ...options };
    this.classifyCalls.push(call);
    return this.#classify(call);
  }

  override generateImages(
    _model: ImageModel<ImageApi>,
    context: ImagesContext,
    options?: Omit<ImagesCall, "context">,
  ): Promise<AssistantImages> {
    const call: ImagesCall = { context, ...options };
    this.imageCalls.push(call);
    return this.#generate(call);
  }
}

function fakeRegistry(
  generate: ImagesHandler,
  classifyImpl: ClassifierHandler = () => Promise.resolve(classifierResult()),
) {
  const registry = new BridgeModelRegistry(generate, classifyImpl);
  return { registry, calls: registry.imageCalls, classifyCalls: registry.classifyCalls };
}

async function runCell(
  t: TestContext,
  registry: ModelRegistry,
  source: string,
): Promise<RuntimeResponse> {
  const client = new CodeModeHostClient({ binary: codeModeHostBinaryPath(), tools: [] });
  t.after(() => client.shutdown());
  const extensionContext = createToolContextFixture({
    modelRegistry: registry,
    sessionManager: makeReadonlySessionManager({ getSessionId: () => "session-models" }),
  });
  const response = await client.execute(`// @exec: {"yield_time_ms":20000}\n${source}`, {
    cwd: process.cwd(),
    toolCallId: "models-test",
    extensionContext,
  });
  assert.equal(response.kind, "result");
  return response;
}

function texts(response: RuntimeResponse): string[] {
  return response.contentItems.flatMap((item) =>
    item.type === "input_text" && item.text !== undefined ? [item.text] : [],
  );
}

function scriptError(response: RuntimeResponse): string {
  return response.kind === "result" ? (response.errorText ?? "") : "";
}

test("models discovery mirrors the registry, strips headers, and hides the transport", async (t) => {
  const { registry } = fakeRegistry(() => Promise.resolve(imagesResult()));
  const response = await runCell(
    t,
    registry,
    [
      'const listed = await models.getModelsOfType("image");',
      'const available = await models.getAvailableOfType("image", null);',
      'const found = await models.getModelOfType("image", "acme", "painter");',
      'const missing = await models.getModelOfType("image", "acme", "nope");',
      'text(JSON.stringify({ listed, available, found, missing: missing === undefined, hidden: !Object.keys(tools).includes("__pi_models") }));',
    ].join("\n"),
  );
  assert.equal(scriptError(response), "");
  const { headers: _headers, ...visible } = IMAGE_MODEL;
  assert.deepEqual(JSON.parse(texts(response)[0] ?? "{}"), {
    listed: [visible],
    available: [visible],
    found: visible,
    missing: true,
    hidden: true,
  });
});

test("models.generateImages rejects malformed context, options, and model types before dispatch", async (t) => {
  const { registry, calls } = fakeRegistry(() => Promise.resolve(imagesResult()));
  const cases: Array<[string, RegExp]> = [
    [
      'await models.generateImages({provider: "acme", id: "painter"}, {prompt: "cat"})',
      /context\.input must be a non-empty array of blocks, got undefined/,
    ],
    [
      'await models.generateImages({provider: "acme", id: "painter"}, {input: [{type: "text", text: "cat"}]}, {apiKey: "x"})',
      /does not accept options\.apiKey/,
    ],
    [
      'await models.generateImages({provider: "acme", id: "talker"}, {input: [{type: "text", text: "cat"}]})',
      /"acme\/talker" is a chat model, not an image model/,
    ],
    [
      "await models.generateImages(undefined, {input: []})",
      /returns undefined for an unknown provider or id/,
    ],
    ['await models.getModelOfType("image", "acme/painter")', /expects three strings/],
  ];
  for (const [source, expected] of cases)
    assert.match(scriptError(await runCell(t, registry, source)), expected);
  assert.equal(calls.length, 0);
});

test("models.generateImages dispatches trimmed options, aggregates usage, and records a model-only trace", async (t) => {
  const { registry, calls } = fakeRegistry(() => Promise.resolve(imagesResult()));
  const response = await runCell(
    t,
    registry,
    [
      'const model = (await models.getAvailableOfType("image"))[0];',
      'const input = [{type: "text", text: "a red pixel"}];',
      'const results = await Promise.all([models.generateImages(model, {input}, {aspectRatio: " 1:1 "}), models.generateImages(model, {input})]);',
      "for (const result of results) image(result.output[0]);",
    ].join("\n"),
  );
  assert.equal(scriptError(response), "");
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.aspectRatio, "1:1");
  assert.deepEqual(calls[0].context, { input: [{ type: "text", text: "a red pixel" }] });
  assert.ok(calls.every((call) => call.signal instanceof AbortSignal));
  assert.equal(response.contentItems.filter((item) => item.type === "input_image").length, 2);
  assert.equal(response.usage?.cost.total, 1);
  assert.equal(response.usage.totalTokens, 6);
  assert.deepEqual(
    response.traces?.map(({ name, input, status }) => ({ name, input, status })),
    [
      { name: "models.generateImages", input: "acme/painter", status: "done" },
      { name: "models.generateImages", input: "acme/painter", status: "done" },
    ],
  );
  assert.equal(
    texts(response).some((text) => text.includes("did not show")),
    false,
  );
});

test("a cell that never shows its generated images gets a reminder", async (t) => {
  const { registry } = fakeRegistry(() => Promise.resolve(imagesResult()));
  const response = await runCell(
    t,
    registry,
    'await models.generateImages({provider: "acme", id: "painter"}, {input: [{type: "text", text: "cat"}]});',
  );
  assert.match(
    texts(response).at(-1) ?? "",
    /returned 1 image that the script did not show\. Show each image block of result\.output with image\(block\) or generatedImage\(block\)/,
  );
});

test("model calls run at most four at once per cell and pass cancellation through", async () => {
  let active = 0;
  let peak = 0;
  const releases: Array<() => void> = [];
  const { registry } = fakeRegistry(({ signal }) => {
    active += 1;
    peak = Math.max(peak, active);
    return new Promise((resolve) => {
      const finish = (stopReason: AssistantImages["stopReason"]) => {
        active -= 1;
        resolve(imagesResult(stopReason));
      };
      releases.push(() => {
        finish("stop");
      });
      if (signal?.aborted) finish("aborted");
      else
        signal?.addEventListener(
          "abort",
          () => {
            finish("aborted");
          },
          { once: true },
        );
    });
  });
  const calls = new CodeModeModelCalls();
  const outcomes: string[] = [];
  const request = {
    method: "generateImages",
    args: [{ provider: "acme", id: "painter" }, { input: [{ type: "text", text: "cat" }] }],
  };
  const controller = new AbortController();
  const pending = Array.from({ length: 6 }, () =>
    calls.invoke(
      "cell",
      registry,
      undefined,
      request,
      controller.signal,
      () => (outcome) => outcomes.push(outcome.status),
    ),
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(active, MAX_CONCURRENT_MODEL_CALLS);
  releases.shift()?.();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(active, MAX_CONCURRENT_MODEL_CALLS);
  controller.abort();
  await Promise.all(pending);
  assert.equal(peak, MAX_CONCURRENT_MODEL_CALLS);
  assert.deepEqual(outcomes.toSorted(), [
    "cancelled",
    "cancelled",
    "cancelled",
    "cancelled",
    "cancelled",
    "ok",
  ]);
  const attached = calls.attach({ kind: "result", cellId: "cell", contentItems: [] });
  assert.equal(attached.usage?.cost.total, 3);
});

test("modelsGlobalPreamble exposes classify and stays single-line", () => {
  const preamble = modelsGlobalPreamble();
  assert.equal(/[\r\n]/.test(preamble), false);
  assert.equal(preamble.includes('classify:(...args)=>__call("classify",args)'), true);
});

test("models.classify dispatches choice, score, and bool questions with state, images, responseId, usage, and trace", async (t) => {
  const { registry, classifyCalls } = fakeRegistry(() => Promise.resolve(imagesResult()));
  const response = await runCell(
    t,
    registry,
    [
      'const model = (await models.getAvailableOfType("classifier"))[0];',
      `const result = await models.classify(model, {`,
      '  state: { message: "great release", retries: 2, flags: [true, null] },',
      `  images: [{ type: "image", data: ${JSON.stringify(PIXEL)}, mimeType: "image/png" }],`,
      "  questions: {",
      "    sentiment: {",
      '      type: "choice",',
      '      instructions: "Classify overall sentiment",',
      '      criteria: { positive: "Happy", negative: "Unhappy" },',
      "    },",
      "    urgency: {",
      '      type: "score",',
      '      instructions: "Rate urgency",',
      '      criteria: ["low", "medium", "high"],',
      "    },",
      "    broken: {",
      '      type: "bool",',
      '      instructions: "Is the UI broken?",',
      '      criteria: { true: "Broken layout", false: "Clean layout" },',
      "    },",
      "  },",
      "});",
      "text(JSON.stringify({ model, result }));",
    ].join("\n"),
  );
  assert.equal(scriptError(response), "");
  assert.equal(classifyCalls.length, 1);
  assert.ok(classifyCalls[0]?.signal instanceof AbortSignal);
  assert.deepEqual(classifyCalls[0].context, {
    state: { message: "great release", retries: 2, flags: [true, null] },
    images: [{ type: "image", data: PIXEL, mimeType: "image/png" }],
    questions: {
      sentiment: {
        type: "choice",
        instructions: "Classify overall sentiment",
        criteria: { positive: "Happy", negative: "Unhappy" },
      },
      urgency: {
        type: "score",
        instructions: "Rate urgency",
        criteria: ["low", "medium", "high"],
      },
      broken: {
        type: "bool",
        instructions: "Is the UI broken?",
        criteria: { true: "Broken layout", false: "Clean layout" },
      },
    },
  });
  const { headers: _headers, ...visibleClassifier } = CLASSIFIER_MODEL;
  const payload: unknown = JSON.parse(texts(response)[0] ?? "{}");
  assert.deepEqual(field(payload, "model"), visibleClassifier);
  assert.equal(field(payload, "result", "responseId"), "resp-classify-1");
  assert.equal(field(payload, "result", "stopReason"), "stop");
  assert.equal(field(payload, "result", "answers", "sentiment", "choice"), "positive");
  assert.equal(field(payload, "result", "answers", "urgency", "score"), 1.5);
  assert.equal(field(payload, "result", "answers", "broken", "probability"), 0.25);
  assert.equal(response.usage?.cost.total, 0.25);
  assert.equal(response.usage.totalTokens, 3);
  assert.deepEqual(
    response.traces?.map(({ name, input, status }) => ({ name, input, status })),
    [{ name: "models.classify", input: "acme/judge", status: "done" }],
  );
  assert.equal(
    texts(response).some((entry) => entry.includes("did not show")),
    false,
  );
});

test("models.classify passes provider error results through without throwing", async (t) => {
  const { registry, classifyCalls } = fakeRegistry(
    () => Promise.resolve(imagesResult()),
    () =>
      Promise.resolve(
        classifierResult("error", {
          errorMessage: "Classifier model does not support images",
          responseId: "resp-err-1",
        }),
      ),
  );
  const response = await runCell(
    t,
    registry,
    [
      'const result = await models.classify({ provider: "acme", id: "judge" }, {',
      '  state: { item: "x" },',
      '  questions: { ok: { type: "bool", instructions: "ok?", criteria: { true: "yes", false: "no" } } },',
      "});",
      "text(JSON.stringify(result));",
    ].join("\n"),
  );
  assert.equal(scriptError(response), "");
  assert.equal(classifyCalls.length, 1);
  const parsed: unknown = JSON.parse(texts(response)[0] ?? "{}");
  assert.equal(field(parsed, "stopReason"), "error");
  assert.equal(field(parsed, "errorMessage"), "Classifier model does not support images");
  assert.equal(field(parsed, "responseId"), "resp-err-1");
  assert.equal(response.usage?.cost.total, 0.25);
  assert.deepEqual(
    response.traces?.map(({ name, input, status, error }) => ({ name, input, status, error })),
    [
      {
        name: "models.classify",
        input: "acme/judge",
        status: "error",
        error: "Classifier model does not support images",
      },
    ],
  );
});

test("models.classify rejects malformed context, questions, images, and model types before dispatch", async (t) => {
  const { registry, classifyCalls } = fakeRegistry(() => Promise.resolve(imagesResult()));
  const validQuestion =
    '{ ok: { type: "bool", instructions: "ok?", criteria: { true: "yes", false: "no" } } }';
  const cases: Array<[string, RegExp]> = [
    [
      `await models.classify({ provider: "acme", id: "painter" }, { state: {}, questions: ${validQuestion} })`,
      /"acme\/painter" is an image model, not a classifier model/,
    ],
    [
      `await models.classify({ provider: "acme", id: "talker" }, { state: {}, questions: ${validQuestion} })`,
      /"acme\/talker" is a chat model, not a classifier model/,
    ],
    [
      `await models.classify({ provider: "acme", id: "missing" }, { state: {}, questions: ${validQuestion} })`,
      /Unknown classifier model "acme\/missing"/,
    ],
    [
      `await models.classify(undefined, { state: {}, questions: ${validQuestion} })`,
      /returns undefined for an unknown provider or id/,
    ],
    [
      'await models.classify({ provider: "acme", id: "judge" }, null)',
      /expects a context object as its second argument, got null/,
    ],
    [
      `await models.classify({ provider: "acme", id: "judge" }, { state: "nope", questions: ${validQuestion} })`,
      /context\.state must be an object, got a string/,
    ],
    [
      `await models.classify({ provider: "acme", id: "judge" }, { state: {}, images: null, questions: ${validQuestion} })`,
      /context\.images must be an array, got null/,
    ],
    [
      `await models.classify({ provider: "acme", id: "judge" }, { state: {}, images: [{ type: "text", text: "x" }], questions: ${validQuestion} })`,
      /context\.images\[0\] must be an image block/,
    ],
    [
      'await models.classify({ provider: "acme", id: "judge" }, { state: {}, questions: {} })',
      /context\.questions must map question IDs to questions/,
    ],
    [
      'await models.classify({ provider: "acme", id: "judge" }, { state: {}, questions: { q: { type: "choice", instructions: 1, criteria: { a: "b" } } } })',
      /context\.questions\.q\.instructions must be a string/,
    ],
    [
      'await models.classify({ provider: "acme", id: "judge" }, { state: {}, questions: { q: { type: "choice", instructions: "pick", criteria: {} } } })',
      /context\.questions\.q is a "choice" question, so criteria must map each label to its meaning/,
    ],
    [
      'await models.classify({ provider: "acme", id: "judge" }, { state: {}, questions: { q: { type: "score", instructions: "rate", criteria: [] } } })',
      /context\.questions\.q is a "score" question, so criteria must list the levels as strings, lowest first/,
    ],
    [
      'await models.classify({ provider: "acme", id: "judge" }, { state: {}, questions: { q: { type: "bool", instructions: "flag", criteria: { true: "yes" } } } })',
      /context\.questions\.q is a "bool" question, so criteria must be \{ true: string, false: string \}/,
    ],
    [
      'await models.classify({ provider: "acme", id: "judge" }, { state: {}, questions: { q: { type: "other", instructions: "x", criteria: {} } } })',
      /context\.questions\.q\.type must be "choice", "score", or "bool"/,
    ],
  ];
  for (const [source, expected] of cases)
    assert.match(scriptError(await runCell(t, registry, source)), expected);
  assert.equal(classifyCalls.length, 0);
});

class GatedModelCalls {
  active = 0;
  peak = 0;
  private readonly releases: Array<() => void> = [];

  hold<Result>(
    signal: AbortSignal | undefined,
    settle: (stopReason: "stop" | "aborted") => Result,
  ): Promise<Result> {
    this.active += 1;
    this.peak = Math.max(this.peak, this.active);
    return new Promise((resolve) => {
      const finish = (stopReason: "stop" | "aborted") => {
        this.active -= 1;
        resolve(settle(stopReason));
      };
      this.releases.push(() => {
        finish("stop");
      });
      if (signal?.aborted) finish("aborted");
      else
        signal?.addEventListener(
          "abort",
          () => {
            finish("aborted");
          },
          { once: true },
        );
    });
  }

  releaseNext(): void {
    this.releases.shift()?.();
  }
}

function mixedModelRequests() {
  const classifyRequest = {
    method: "classify",
    args: [
      { provider: "acme", id: "judge" },
      {
        state: { id: 1 },
        questions: {
          ok: { type: "bool", instructions: "ok?", criteria: { true: "yes", false: "no" } },
        },
      },
    ],
  };
  const imageRequest = {
    method: "generateImages",
    args: [{ provider: "acme", id: "painter" }, { input: [{ type: "text", text: "cat" }] }],
  };
  return [
    classifyRequest,
    imageRequest,
    classifyRequest,
    imageRequest,
    classifyRequest,
    imageRequest,
  ];
}

function settleBriefly(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 10));
}

test("models.classify shares the per-cell concurrency limit and usage accounting with models.generateImages", async () => {
  const gate = new GatedModelCalls();
  const { registry } = fakeRegistry(
    ({ signal }) => gate.hold(signal, imagesResult),
    ({ signal }) => gate.hold(signal, classifierResult),
  );
  const calls = new CodeModeModelCalls();
  const recorded: Array<{ name: string; model: string; status: string }> = [];
  const controller = new AbortController();
  const pending = mixedModelRequests().map((request) =>
    calls.invoke(
      "cell-mixed",
      registry,
      undefined,
      request,
      controller.signal,
      (name, model) => (outcome) => {
        recorded.push({ name, model, status: outcome.status });
      },
    ),
  );
  await settleBriefly();
  assert.equal(gate.active, MAX_CONCURRENT_MODEL_CALLS);
  gate.releaseNext();
  await settleBriefly();
  assert.equal(gate.active, MAX_CONCURRENT_MODEL_CALLS);
  controller.abort();
  await Promise.all(pending);
  assert.equal(gate.peak, MAX_CONCURRENT_MODEL_CALLS);
  assert.equal(recorded.filter((entry) => entry.name === "models.classify").length, 3);
  assert.equal(recorded.filter((entry) => entry.name === "models.generateImages").length, 3);
  assert.equal(recorded.filter((entry) => entry.status === "ok").length, 1);
  assert.equal(recorded.filter((entry) => entry.status === "cancelled").length, 5);
  const attached = calls.attach({ kind: "result", cellId: "cell-mixed", contentItems: [] });
  assert.equal(attached.usage?.cost.total, 2.25);
  assert.equal(attached.usage.totalTokens, 18);
});

test("models.classify preserves own __proto__ keys in state, questions, and choice criteria", async () => {
  let receivedContext: ClassifierContext | undefined;
  const { registry } = fakeRegistry(
    () => Promise.resolve(imagesResult("stop")),
    (call) => {
      receivedContext = call.context;
      return Promise.resolve(classifierResult("stop"));
    },
  );
  const calls = new CodeModeModelCalls();
  const parsedState: unknown = JSON.parse('{"__proto__":{"safe":true},"ok":1}');
  const parsedQuestions: unknown = JSON.parse(
    '{"__proto__":{"type":"choice","instructions":"pick","criteria":{"__proto__":"proto choice","other":"other choice"}}}',
  );
  await calls.invoke(
    "cell-proto",
    registry,
    undefined,
    {
      method: "classify",
      args: [
        { provider: "acme", id: "judge" },
        { state: parsedState, questions: parsedQuestions },
      ],
    },
    new AbortController().signal,
    () => () => {},
  );
  assert.ok(receivedContext);
  assert.equal(Object.prototype.hasOwnProperty.call(receivedContext.state, "__proto__"), true);
  assert.deepEqual(receivedContext.state.__proto__, { safe: true });
  assert.equal(Object.getPrototypeOf(receivedContext.state), Object.prototype);
  assert.equal("safe" in {}, false);
  assert.equal(Object.prototype.hasOwnProperty.call(receivedContext.questions, "__proto__"), true);
  const protoQuestion = receivedContext.questions.__proto__;
  assert.ok(protoQuestion?.type === "choice");
  assert.equal(Object.prototype.hasOwnProperty.call(protoQuestion.criteria, "__proto__"), true);
  assert.equal(protoQuestion.criteria.__proto__, "proto choice");
});

test("models.classify and models.generateImages forward the current session id only when one exists", async (t) => {
  const { registry, calls, classifyCalls } = fakeRegistry(() => Promise.resolve(imagesResult()));
  const classifyArgs = {
    state: { item: "x" },
    questions: {
      ok: { type: "bool", instructions: "ok?", criteria: { true: "yes", false: "no" } },
    },
  };
  const response = await runCell(
    t,
    registry,
    [
      'const shot = await models.generateImages({ provider: "acme", id: "painter" }, { input: [{ type: "text", text: "cat" }] });',
      "image(shot.output[0]);",
      `await models.classify({ provider: "acme", id: "judge" }, ${JSON.stringify(classifyArgs)});`,
    ].join("\n"),
  );
  assert.equal(scriptError(response), "");
  assert.equal(calls[0]?.sessionId, "session-models");
  assert.equal(classifyCalls[0]?.sessionId, "session-models");
  const direct = new CodeModeModelCalls();
  const requests = [
    {
      method: "generateImages",
      args: [{ provider: "acme", id: "painter" }, { input: [{ type: "text", text: "cat" }] }],
    },
    { method: "classify", args: [{ provider: "acme", id: "judge" }, classifyArgs] },
  ];
  for (const request of requests)
    await direct.invoke(
      "cell-anonymous",
      registry,
      undefined,
      request,
      new AbortController().signal,
      () => () => {},
    );
  assert.equal(calls.length, 2);
  assert.equal(classifyCalls.length, 2);
  assert.equal(Object.hasOwn(calls[1] ?? {}, "sessionId"), false);
  assert.equal(Object.hasOwn(classifyCalls[1] ?? {}, "sessionId"), false);
});
