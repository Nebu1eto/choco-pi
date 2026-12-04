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
  JsonValue,
  ModelType,
  ModelTypeMap,
  ModelsClassifierOptions,
  ModelsImagesOptions,
  Usage,
} from "@earendil-works/pi-ai";
import { getDocsPath, type ModelRegistry } from "@earendil-works/pi-coding-agent";
import { arr, compile, obj, str, unknown } from "@earendil-works/pi-schema";
import {
  isBooleanValue,
  isNumberValue,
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
const INVALID_JSON = Symbol("invalid-json");

const isModelsRequest = compile(obj({ method: str(), args: arr(unknown()) })).check;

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
  const provider = isObjectValue(model) ? model["provider"] : undefined;
  const id = isObjectValue(model) ? model["id"] : undefined;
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
    status:
      result.stopReason === "stop" ? "ok" : result.stopReason === "aborted" ? "cancelled" : "error",
    error: result.errorMessage ? truncateText(result.errorMessage, ERROR_PREVIEW_CHARS) : undefined,
  });
  return result;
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

function checkClassifierContext(context: BoundaryValue): ClassifierContext {
  const fail = (problem: string) =>
    new Error(
      `models.classify() ${problem}. Expected context: ${EXPECTED_CLASSIFIER_CONTEXT}. See "Classify" in ${codemodeDocsPath()}.`,
    );
  if (!isObjectValue(context))
    throw fail(`expects a context object as its second argument, got ${describeValue(context)}`);
  const rawState = context["state"];
  if (!isObjectValue(rawState))
    throw fail(`context.state must be an object, got ${describeValue(rawState)}`);
  const checkedState = toJsonObject(rawState, new Set());
  if (checkedState === INVALID_JSON)
    throw fail(`context.state must be a JSON-serializable object, got ${describeValue(rawState)}`);
  const rawImages = context["images"];
  let checkedImages: ImageContent[] | undefined;
  if (rawImages !== undefined) {
    if (!Array.isArray(rawImages))
      throw fail(`context.images must be an array, got ${describeValue(rawImages)}`);
    checkedImages = [];
    rawImages.forEach((image: BoundaryValue, index) => {
      if (!isImageBlock(image))
        throw fail(`context.images[${index}] must be an image block, got ${describeValue(image)}`);
      checkedImages?.push({ type: "image", data: image.data, mimeType: image.mimeType });
    });
  }
  const rawQuestions = context["questions"];
  if (!isObjectValue(rawQuestions) || Object.keys(rawQuestions).length === 0)
    throw fail(
      `context.questions must map question IDs to questions, got ${describeValue(rawQuestions)}`,
    );
  const checkedQuestions: Record<string, ClassifierQuestion> = {};
  for (const [id, question] of Object.entries(rawQuestions)) {
    const at = `context.questions.${id}`;
    if (!isObjectValue(question))
      throw fail(`${at} must be a question object, got ${describeValue(question)}`);
    const type = question["type"];
    const instructions = question["instructions"];
    const criteria = question["criteria"];
    if (!isStringValue(instructions)) throw fail(`${at}.instructions must be a string`);
    if (type === "choice") {
      if (!isObjectValue(criteria))
        throw fail(`${at} is a "choice" question, so criteria must map each label to its meaning`);
      const entries = Object.entries(criteria);
      if (entries.length === 0)
        throw fail(`${at} is a "choice" question, so criteria must map each label to its meaning`);
      const checkedCriteria: Record<string, string> = {};
      for (const [label, meaning] of entries) {
        if (!isStringValue(meaning))
          throw fail(
            `${at} is a "choice" question, so criteria must map each label to its meaning`,
          );
        defineOwnProperty(checkedCriteria, label, meaning);
      }
      defineOwnProperty(checkedQuestions, id, {
        type: "choice",
        instructions,
        criteria: checkedCriteria,
      });
    } else if (type === "score") {
      if (!Array.isArray(criteria) || criteria.length === 0)
        throw fail(
          `${at} is a "score" question, so criteria must list the levels as strings, lowest first`,
        );
      const checkedCriteria: string[] = [];
      for (const level of criteria) {
        if (!isStringValue(level))
          throw fail(
            `${at} is a "score" question, so criteria must list the levels as strings, lowest first`,
          );
        checkedCriteria.push(level);
      }
      defineOwnProperty(checkedQuestions, id, {
        type: "score",
        instructions,
        criteria: checkedCriteria,
      });
    } else if (type === "bool") {
      if (
        !isObjectValue(criteria) ||
        !isStringValue(criteria["true"]) ||
        !isStringValue(criteria["false"])
      )
        throw fail(
          `${at} is a "bool" question, so criteria must be { true: string, false: string }`,
        );
      defineOwnProperty(checkedQuestions, id, {
        type: "bool",
        instructions,
        criteria: { true: criteria["true"], false: criteria["false"] },
      });
    } else {
      throw fail(`${at}.type must be "choice", "score", or "bool", got ${JSON.stringify(type)}`);
    }
  }
  return checkedImages === undefined
    ? { state: checkedState, questions: checkedQuestions }
    : { state: checkedState, images: checkedImages, questions: checkedQuestions };
}

function toJsonObject(value: BoundaryRecord, seen: Set<object>): JsonObject | typeof INVALID_JSON {
  if (seen.has(value)) return INVALID_JSON;
  seen.add(value);
  const out: JsonObject = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined) continue;
    const converted = toJsonValue(entry, seen);
    if (converted === INVALID_JSON) {
      seen.delete(value);
      return INVALID_JSON;
    }
    defineOwnProperty(out, key, converted);
  }
  seen.delete(value);
  return out;
}

function toJsonValue(value: BoundaryValue, seen: Set<object>): JsonValue | typeof INVALID_JSON {
  if (value === null || isBooleanValue(value) || isNumberValue(value) || isStringValue(value))
    return value;
  if (Array.isArray(value)) {
    if (seen.has(value)) return INVALID_JSON;
    seen.add(value);
    const items: JsonValue[] = [];
    for (const item of value) {
      const converted = toJsonValue(item, seen);
      if (converted === INVALID_JSON) {
        seen.delete(value);
        return INVALID_JSON;
      }
      items.push(converted);
    }
    seen.delete(value);
    return items;
  }
  if (isObjectValue(value)) return toJsonObject(value, seen);
  return INVALID_JSON;
}

function checkImagesContext(context: BoundaryValue): ImagesContext {
  const fail = (problem: string) =>
    new Error(
      `models.generateImages() ${problem}. Expected context: { input: [{ type: "text", text: <prompt> }, ...optional { type: "image", data: <base64>, mimeType } references] }. See "Generate images" in ${codemodeDocsPath()}.`,
    );
  if (!isObjectValue(context))
    throw fail(`expects a context object as its second argument, got ${describeValue(context)}`);
  const input = context["input"];
  if (!Array.isArray(input) || input.length === 0)
    throw fail(`context.input must be a non-empty array of blocks, got ${describeValue(input)}`);
  const blocks: ImagesInputContent[] = [];
  input.forEach((block: BoundaryValue, index) => {
    if (!isImagesInputBlock(block))
      throw fail(
        `context.input[${index}] must be a text or image block, got ${describeValue(block)}`,
      );
    blocks.push(block);
  });
  return { input: blocks };
}

function isImageBlock(block: BoundaryValue): block is ImageContent {
  return (
    isObjectValue(block) &&
    block["type"] === "image" &&
    isStringValue(block["data"]) &&
    isStringValue(block["mimeType"])
  );
}

function isImagesInputBlock(block: BoundaryValue): block is ImagesInputContent {
  if (!isObjectValue(block)) return false;
  if (block["type"] === "text") return isStringValue(block["text"]);
  return isImageBlock(block);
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
  const aspectRatio = options["aspectRatio"];
  if (aspectRatio !== undefined) {
    if (!isStringValue(aspectRatio) || aspectRatio.trim().length === 0)
      throw fail(
        `options.aspectRatio must be a non-empty string, got ${describeValue(aspectRatio)}`,
      );
    checked.aspectRatio = aspectRatio.trim();
  }
  const size = options["size"];
  if (size !== undefined) {
    if (!isStringValue(size) || size.trim().length === 0)
      throw fail(`options.size must be a non-empty string, got ${describeValue(size)}`);
    checked.size = size.trim();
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
  delete info["headers"];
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
  return truncateText(error instanceof Error ? error.message : String(error), ERROR_PREVIEW_CHARS);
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

function combineUsage(first: Usage, second: Usage): Usage {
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
