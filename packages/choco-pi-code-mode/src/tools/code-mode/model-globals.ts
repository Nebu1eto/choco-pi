import { join } from "node:path";
import type {
  AnyModel,
  AssistantImages,
  ClassifierContext,
  ClassifierQuestion,
  ClassifierResult,
  ImageContent,
  ImagesContext,
  ImagesInputContent,
  ImagesOptions,
  JsonObject,
  ModelType,
  ModelTypeMap,
  ModelsClassifierOptions,
  ModelsImagesOptions,
  Usage,
} from "@earendil-works/pi-ai";
import { getDocsPath, type ModelRegistry } from "@earendil-works/pi-coding-agent";
import { errorMessage } from "@choco-pi/shared/value-guards";
import { isJsonObject } from "@choco-pi/shared/json";
import { arr, compile, lit, map, obj, opt, str, union, unknown } from "@earendil-works/pi-schema";
import {
  isBoundaryArray,
  isObjectValue,
  isStringValue,
  type BoundaryRecord,
  type BoundaryValue,
} from "../boundary.ts";
import type { ProgrammaticCodeModeToolDefinition, RuntimeResponse } from "./types.ts";

/** Hidden nested tool that carries `models.*` calls from a cell to the Pi host. */
export const MODELS_TOOL_NAME = "__pi_models";

/** `models.classify()` and `models.generateImages()` calls one cell may have in flight; further calls wait for a slot. */
export const MAX_CONCURRENT_MODEL_CALLS = 4;

/** The model registry methods that back `models.*` in a cell. */
export type ModelCatalog = Pick<
  ModelRegistry,
  "getModelsOfType" | "getAvailableOfType" | "getModelOfType" | "classify" | "generateImages"
>;

/** Outcome of one model call, shown as a nested call row. */
export interface ModelCallOutcome {
  status: "ok" | "cancelled" | "error";
  error?: string | undefined;
}

/** Starts a nested call row for `name` on `model` and returns the function that settles it. */
export type ModelCallRecorder = (
  name: string,
  model: string,
) => (outcome: ModelCallOutcome) => void;

type ScriptImagesOptions = Pick<ImagesOptions, "aspectRatio" | "size">;

interface CellModelState {
  limit: <Result>(run: () => Promise<Result>) => Promise<Result>;
  usage?: Usage | undefined;
  generatedImages: number;
  shownImages: boolean;
}

interface ModelCallResult {
  usage?: Usage | undefined;
  stopReason: "stop" | "error" | "aborted";
  errorMessage?: string | undefined;
}

const MODEL_TYPES: ReadonlySet<string> = new Set(["chat", "image", "classifier"]);
const IMAGES_OPTION_KEYS: ReadonlySet<string> = new Set(["aspectRatio", "size"]);
const ERROR_PREVIEW_CHARS = 500;
const EXPECTED_CLASSIFIER_CONTEXT =
  '{ state: { ... }, images?: [{ type: "image", data: <base64>, mimeType }], questions: { <id>: { type: "choice", instructions, criteria: { <label>: <meaning> } } | { type: "score", instructions, criteria: [<lowest level>, ..., <highest level>] } | { type: "bool", instructions, criteria: { true: <meaning>, false: <meaning> } } } }';
const isModelsRequest = compile(obj({ method: str(), args: arr(unknown()) })).check;

const OPEN = { open: true } as const;
const IMAGES_OPTION_FIELDS = ["aspectRatio", "size"] as const;
const imageBlockSchema = obj({ type: lit("image"), data: str(), mimeType: str() }, OPEN);
const textBlockSchema = obj({ type: lit("text"), text: str() }, OPEN);

const RecordValue = compile(map(unknown()));
const TextValue = compile(str());
const ImageBlock = compile(imageBlockSchema);
const ImagesInputBlock = compile(union([textBlockSchema, imageBlockSchema]));
const ScriptImagesOptionsValidator = compile(obj({ aspectRatio: opt(str()), size: opt(str()) }));
const ChoiceQuestion = compile(
  obj({ type: lit("choice"), instructions: str(), criteria: map(str()) }, OPEN),
);
const ScoreQuestion = compile(
  obj({ type: lit("score"), instructions: str(), criteria: arr(str()) }, OPEN),
);
const BoolQuestion = compile(
  obj(
    { type: lit("bool"), instructions: str(), criteria: obj({ true: str(), false: str() }, OPEN) },
    OPEN,
  ),
);

/** Tool definition for the hidden `models.*` transport; the delegate runtime dispatches it. */
export function modelsToolDefinition(): ProgrammaticCodeModeToolDefinition {
  return {
    name: MODELS_TOOL_NAME,
    usage: "models.*",
    description: "Internal transport for the models global.",
    deferLoading: false,
    kind: "function",
    inputSchema: {
      type: "object",
      properties: { method: { type: "string" }, args: { type: "array" } },
      required: ["method", "args"],
      additionalProperties: false,
    },
    invoke: () => Promise.reject(new Error("models.* runs only inside an exec cell")),
  };
}

/** Cell source prefix that defines the `models` global and hides its transport from `tools`. */
export function modelsGlobalPreamble(): string {
  return [
    "((__piModels)=>{",
    'if(typeof __piModels!=="function")return;',
    `delete globalThis.tools[${JSON.stringify(MODELS_TOOL_NAME)}];`,
    "const __call=(method,args)=>__piModels({method,args}).then((reply)=>reply.value);",
    "globalThis.models=Object.freeze({",
    'getModelsOfType:(...args)=>__call("getModelsOfType",args),',
    'getAvailableOfType:(...args)=>__call("getAvailableOfType",args),',
    'getModelOfType:(...args)=>__call("getModelOfType",args),',
    'classify:(...args)=>__call("classify",args),',
    'generateImages:(...args)=>__call("generateImages",args),',
    "});",
    `})(globalThis.tools[${JSON.stringify(MODELS_TOOL_NAME)}]);`,
  ].join("");
}

/** Per-cell `models.*` dispatch, concurrency limit, usage, and generated-image bookkeeping. */
export class CodeModeModelCalls {
  private readonly cells = new Map<string, CellModelState>();

  async invoke(
    cellId: string,
    catalog: ModelCatalog,
    sessionId: string | undefined,
    input: BoundaryValue,
    signal: AbortSignal,
    record: ModelCallRecorder,
  ): Promise<BoundaryValue> {
    if (!isModelsRequest(input)) throw new Error("models.* received an invalid request");
    const state = this.state(cellId);
    const args: BoundaryValue[] = input.args;
    if (input.method === "getModelsOfType") {
      const [type, provider] = args;
      return {
        value: catalog.getModelsOfType(toModelType(type), toProvider(provider)).map(toModelInfo),
      };
    }
    if (input.method === "getAvailableOfType") {
      const [type, provider] = args;
      const available = await catalog.getAvailableOfType(toModelType(type), toProvider(provider), {
        signal,
      });
      return { value: available.map(toModelInfo) };
    }
    if (input.method === "getModelOfType") {
      const [type, provider, id] = args;
      if (!isStringValue(provider) || !isStringValue(id)) {
        throw new Error(
          `models.getModelOfType(type, provider, id) expects three strings, got (${args.map(describeValue).join(", ")}). The provider and the id are separate arguments, for example models.getModelOfType("classifier", "typesafe", "jev-latest").`,
        );
      }
      const model = catalog.getModelOfType(toModelType(type), provider, id);
      return { value: model === undefined ? undefined : toModelInfo(model) };
    }
    if (input.method === "classify")
      return { value: await classify(state, catalog, sessionId, args, signal, record) };
    if (input.method === "generateImages")
      return { value: await generateImages(state, catalog, sessionId, args, signal, record) };
    throw new Error(`models.${input.method} is not available`);
  }

  attach(response: RuntimeResponse): RuntimeResponse {
    const state = this.cells.get(response.cellId);
    if (!state) return response;
    if (response.contentItems.some((item) => item.type === "input_image")) state.shownImages = true;
    const attached: RuntimeResponse = { ...response };
    if (state.usage) attached.usage = state.usage;
    state.usage = undefined;
    if (response.kind === "yielded") return attached;
    this.cells.delete(response.cellId);
    if (state.generatedImages > 0 && !state.shownImages) {
      const count = state.generatedImages;
      attached.contentItems = [
        ...response.contentItems,
        {
          type: "input_text",
          text: `Note: models.generateImages() returned ${count} image${count === 1 ? "" : "s"} that the script did not show. Show each image block of result.output with image(block) or generatedImage(block).`,
        },
      ];
    }
    return attached;
  }

  delete(cellId: string): void {
    this.cells.delete(cellId);
  }

  clear(): void {
    this.cells.clear();
  }

  private state(cellId: string): CellModelState {
    const existing = this.cells.get(cellId);
    if (existing) return existing;
    const created: CellModelState = {
      limit: createLimiter(MAX_CONCURRENT_MODEL_CALLS),
      generatedImages: 0,
      shownImages: false,
    };
    this.cells.set(cellId, created);
    return created;
  }
}

async function classify(
  state: CellModelState,
  catalog: ModelCatalog,
  sessionId: string | undefined,
  args: BoundaryValue[],
  signal: AbortSignal,
  record: ModelCallRecorder,
): Promise<ClassifierResult> {
  const [model, context] = args;
  const resolved = resolveModel(catalog, "models.classify", "classifier", model);
  const checkedContext = checkClassifierContext(context);
  const options: ModelsClassifierOptions = { signal };
  if (sessionId) options.sessionId = sessionId;
  return runLimitedModelCall(state, "models.classify", resolved, signal, record, () =>
    catalog.classify(resolved, checkedContext, options),
  );
}

async function generateImages(
  state: CellModelState,
  catalog: ModelCatalog,
  sessionId: string | undefined,
  args: BoundaryValue[],
  signal: AbortSignal,
  record: ModelCallRecorder,
): Promise<AssistantImages> {
  const [model, context, rawOptions] = args;
  const resolved = resolveModel(catalog, "models.generateImages", "image", model);
  const checkedContext = checkImagesContext(context);
  const options: ModelsImagesOptions = { ...checkImagesOptions(rawOptions), signal };
  if (sessionId) options.sessionId = sessionId;
  const result = await runLimitedModelCall(
    state,
    "models.generateImages",
    resolved,
    signal,
    record,
    () => catalog.generateImages(resolved, checkedContext, options),
  );
  state.generatedImages += result.output.filter((block) => block.type === "image").length;
  return result;
}

function resolveModel<TType extends "classifier" | "image">(
  catalog: ModelCatalog,
  name: string,
  type: TType,
  model: BoundaryValue,
): ModelTypeMap[TType] {
  const listHint = `List the ${type} models you can use with models.getAvailableOfType("${type}").`;
  const provider = isObjectValue(model) ? model.provider : undefined;
  const id = isObjectValue(model) ? model.id : undefined;
  if (!isStringValue(provider) || !isStringValue(id)) {
    const undefinedHint =
      model === undefined || model === null
        ? " models.getModelOfType() returns undefined for an unknown provider or id."
        : "";
    throw new Error(
      `${name}() expects ${withArticle(type)} model as its first argument, got ${describeValue(model)}.${undefinedHint} ${listHint}`,
    );
  }
  const ref = `${provider}/${id}`;
  const resolved = catalog.getModelOfType(type, provider, id);
  if (!resolved) {
    const actualType = [...MODEL_TYPES].find(
      (other) =>
        other !== type && catalog.getModelOfType(toModelType(other), provider, id) !== undefined,
    );
    throw new Error(
      actualType
        ? `"${ref}" is ${withArticle(actualType)} model, not ${withArticle(type)} model. ${listHint}`
        : `Unknown ${type} model "${ref}". ${listHint}`,
    );
  }
  return resolved;
}

async function runLimitedModelCall<TResult extends ModelCallResult>(
  state: CellModelState,
  name: string,
  resolved: { provider: string; id: string },
  signal: AbortSignal,
  record: ModelCallRecorder,
  run: () => Promise<TResult>,
): Promise<TResult> {
  const settle = record(name, `${resolved.provider}/${resolved.id}`);
  let result: TResult;
  try {
    result = await state.limit(run);
  } catch (error) {
    settle({ status: signal.aborted ? "cancelled" : "error", error: errorText(error) });
    throw error;
  }
  if (result.usage)
    state.usage = state.usage ? combineUsage(state.usage, result.usage) : result.usage;
  settle({
    status: modelCallStatus(result.stopReason),
    error: result.errorMessage ? truncateText(result.errorMessage, ERROR_PREVIEW_CHARS) : undefined,
  });
  return result;
}

function modelCallStatus(stopReason: ModelCallResult["stopReason"]): ModelCallOutcome["status"] {
  if (stopReason === "stop") return "ok";
  if (stopReason === "aborted") return "cancelled";
  return "error";
}

function codemodeDocsPath(): string {
  return join(getDocsPath(), "codemode.md");
}

function defineOwnProperty<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function classifierContextError(problem: string): Error {
  return new Error(
    `models.classify() ${problem}. Expected context: ${EXPECTED_CLASSIFIER_CONTEXT}. See "Classify" in ${codemodeDocsPath()}.`,
  );
}

function checkClassifierContext(context: BoundaryValue): ClassifierContext {
  if (!isObjectValue(context)) {
    throw classifierContextError(
      `expects a context object as its second argument, got ${describeValue(context)}`,
    );
  }
  const checkedState = checkClassifierState(context.state);
  const checkedImages = checkClassifierImages(context.images);
  const checkedQuestions = checkClassifierQuestions(context.questions);
  return checkedImages === undefined
    ? { state: checkedState, questions: checkedQuestions }
    : { state: checkedState, images: checkedImages, questions: checkedQuestions };
}
function checkClassifierState(rawState: BoundaryValue): JsonObject {
  if (!isObjectValue(rawState))
    throw classifierContextError(`context.state must be an object, got ${describeValue(rawState)}`);
  if (!isJsonObject(rawState)) {
    throw classifierContextError(
      `context.state must be a JSON-serializable object, got ${describeValue(rawState)}`,
    );
  }
  return rawState;
}

function checkClassifierImages(rawImages: BoundaryValue): ImageContent[] | undefined {
  if (rawImages === undefined) return undefined;
  if (!isBoundaryArray(rawImages)) {
    throw classifierContextError(
      `context.images must be an array, got ${describeValue(rawImages)}`,
    );
  }
  return rawImages.map((image, index): ImageContent => {
    if (!ImageBlock.check(image)) {
      throw classifierContextError(
        `context.images[${index}] must be an image block, got ${describeValue(image)}`,
      );
    }
    return { type: "image", data: image.data, mimeType: image.mimeType };
  });
}

function checkClassifierQuestions(rawQuestions: BoundaryValue): ClassifierContext["questions"] {
  if (!isObjectValue(rawQuestions) || Object.keys(rawQuestions).length === 0) {
    throw classifierContextError(
      `context.questions must map question IDs to questions, got ${describeValue(rawQuestions)}`,
    );
  }
  const checkedQuestions: Record<string, ClassifierQuestion> = {};
  for (const [id, question] of Object.entries(rawQuestions)) {
    defineOwnProperty(
      checkedQuestions,
      id,
      checkClassifierQuestion(`context.questions.${id}`, question),
    );
  }
  return checkedQuestions;
}

interface QuestionKind {
  readonly problem: string;
  readonly read: (question: BoundaryValue) => ClassifierQuestion | undefined;
}

const QUESTION_KINDS: ReadonlyMap<string, QuestionKind> = new Map([
  ["choice", { problem: "criteria must map each label to its meaning", read: readChoiceQuestion }],
  [
    "score",
    { problem: "criteria must list the levels as strings, lowest first", read: readScoreQuestion },
  ],
  ["bool", { problem: "criteria must be { true: string, false: string }", read: readBoolQuestion }],
]);

function checkClassifierQuestion(at: string, question: BoundaryValue): ClassifierQuestion {
  if (!RecordValue.check(question)) {
    throw classifierContextError(`${at} must be a question object, got ${describeValue(question)}`);
  }
  if (!TextValue.check(question.instructions))
    throw classifierContextError(`${at}.instructions must be a string`);
  const type = question.type;
  const kind = TextValue.check(type) ? QUESTION_KINDS.get(type) : undefined;
  if (!kind) {
    throw classifierContextError(
      `${at}.type must be "choice", "score", or "bool", got ${JSON.stringify(type)}`,
    );
  }
  const checked = kind.read(question);
  if (!checked)
    throw classifierContextError(`${at} is a "${String(type)}" question, so ${kind.problem}`);
  return checked;
}

function readChoiceQuestion(question: BoundaryValue): ClassifierQuestion | undefined {
  if (!ChoiceQuestion.check(question)) return undefined;
  const entries = Object.entries(question.criteria);
  if (entries.length === 0) return undefined;
  const criteria: Record<string, string> = {};
  for (const [label, meaning] of entries) defineOwnProperty(criteria, label, meaning);
  return { type: "choice", instructions: question.instructions, criteria };
}

function readScoreQuestion(question: BoundaryValue): ClassifierQuestion | undefined {
  if (!ScoreQuestion.check(question) || question.criteria.length === 0) return undefined;
  return { type: "score", instructions: question.instructions, criteria: [...question.criteria] };
}

function readBoolQuestion(question: BoundaryValue): ClassifierQuestion | undefined {
  if (!BoolQuestion.check(question)) return undefined;
  const { true: whenTrue, false: whenFalse } = question.criteria;
  return {
    type: "bool",
    instructions: question.instructions,
    criteria: { true: whenTrue, false: whenFalse },
  };
}

function checkImagesContext(context: BoundaryValue): ImagesContext {
  const fail = (problem: string) =>
    new Error(
      `models.generateImages() ${problem}. Expected context: { input: [{ type: "text", text: <prompt> }, ...optional { type: "image", data: <base64>, mimeType } references] }. See "Generate images" in ${codemodeDocsPath()}.`,
    );
  if (!isObjectValue(context))
    throw fail(`expects a context object as its second argument, got ${describeValue(context)}`);
  const input = context.input;
  if (!isBoundaryArray(input) || input.length === 0)
    throw fail(`context.input must be a non-empty array of blocks, got ${describeValue(input)}`);
  const blocks = input.map((block, index): ImagesInputContent => {
    if (!ImagesInputBlock.check(block))
      throw fail(
        `context.input[${index}] must be a text or image block, got ${describeValue(block)}`,
      );
    return block;
  });
  return { input: blocks };
}

function checkImagesOptions(options: BoundaryValue): ScriptImagesOptions {
  const checked: ScriptImagesOptions = {};
  if (options === undefined || options === null) return checked;
  const fail = (problem: string) =>
    new Error(
      `models.generateImages() ${problem}. Expected options: { aspectRatio?, size? }. See "Generate images" in ${codemodeDocsPath()}.`,
    );
  if (!isObjectValue(options))
    throw fail(`expects an options object as its third argument, got ${describeValue(options)}`);
  const unknownKey = Object.keys(options).find((key) => !IMAGES_OPTION_KEYS.has(key));
  if (unknownKey !== undefined) throw fail(`does not accept options.${unknownKey}`);
  const notText = IMAGES_OPTION_FIELDS.find(
    (field) => options[field] !== undefined && !TextValue.check(options[field]),
  );
  if (notText !== undefined)
    throw fail(
      `options.${notText} must be a non-empty string, got ${describeValue(options[notText])}`,
    );
  if (!ScriptImagesOptionsValidator.check(options))
    throw fail("options must be { aspectRatio?, size? }");
  for (const field of IMAGES_OPTION_FIELDS) {
    const value = options[field];
    if (value === undefined) continue;
    const trimmed = value.trim();
    if (trimmed.length === 0)
      throw fail(`options.${field} must be a non-empty string, got ${describeValue(value)}`);
    checked[field] = trimmed;
  }
  return checked;
}

function toModelType(value: BoundaryValue): ModelType {
  if (value === "chat" || value === "image" || value === "classifier") return value;
  throw new Error(
    `Unknown model type ${JSON.stringify(value)}. Use "chat", "image", or "classifier".`,
  );
}

function toProvider(value: BoundaryValue): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isStringValue(value)) throw new Error("provider must be a string");
  return value;
}

function toModelInfo(model: AnyModel): BoundaryRecord {
  const info: BoundaryRecord = { ...model };
  delete info.headers;
  return info;
}

function withArticle(word: string): string {
  return `${/^[aeiou]/.test(word) ? "an" : "a"} ${word}`;
}

function describeValue(value: BoundaryValue): string {
  if (value === undefined || value === null) return String(value);
  if (Array.isArray(value)) return value.length === 0 ? "an empty array" : "an array";
  if (isObjectValue(value)) {
    const keys = Object.keys(value);
    if (keys.length === 0) return "{}";
    return `{ ${keys.slice(0, 6).join(", ")}${keys.length > 6 ? ", ..." : ""} }`;
  }
  if (isStringValue(value)) return "a string";
  const kind = Object.prototype.toString.call(value).slice(8, -1).toLowerCase();
  return withArticle(kind);
}

function truncateText(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, maxChars - 3)}...` : text;
}

function errorText(error: BoundaryValue): string {
  return truncateText(errorMessage(error), ERROR_PREVIEW_CHARS);
}

function createLimiter(limit: number): CellModelState["limit"] {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async (run) => {
    if (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
    active += 1;
    try {
      return await run();
    } finally {
      active -= 1;
      waiting.shift()?.();
    }
  };
}

export function combineUsage(first: Usage, second: Usage): Usage {
  const combined: Usage = {
    input: first.input + second.input,
    output: first.output + second.output,
    cacheRead: first.cacheRead + second.cacheRead,
    cacheWrite: first.cacheWrite + second.cacheWrite,
    totalTokens: first.totalTokens + second.totalTokens,
    cost: {
      input: first.cost.input + second.cost.input,
      output: first.cost.output + second.cost.output,
      cacheRead: first.cost.cacheRead + second.cost.cacheRead,
      cacheWrite: first.cost.cacheWrite + second.cost.cacheWrite,
      total: first.cost.total + second.cost.total,
      totalFromProvider:
        first.cost.totalFromProvider === true && second.cost.totalFromProvider === true,
    },
  };
  if (first.cacheWrite1h !== undefined || second.cacheWrite1h !== undefined)
    combined.cacheWrite1h = (first.cacheWrite1h ?? 0) + (second.cacheWrite1h ?? 0);
  if (first.reasoning !== undefined || second.reasoning !== undefined)
    combined.reasoning = (first.reasoning ?? 0) + (second.reasoning ?? 0);
  if (first.imageOutput !== undefined || second.imageOutput !== undefined)
    combined.imageOutput = (first.imageOutput ?? 0) + (second.imageOutput ?? 0);
  return combined;
}
