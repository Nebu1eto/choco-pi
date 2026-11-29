import { join } from "node:path";
import type {
  AnyModel,
  AssistantImages,
  ImagesContext,
  ImagesInputContent,
  ImagesOptions,
  ModelType,
  Usage,
} from "@earendil-works/pi-ai";
import { getDocsPath, type ModelRegistry } from "@earendil-works/pi-coding-agent";
import { arr, compile, obj, str, unknown } from "@earendil-works/pi-schema";
import {
  isObjectValue,
  isStringValue,
  type BoundaryRecord,
  type BoundaryValue,
} from "../boundary.ts";
import type { ProgrammaticCodeModeToolDefinition, RuntimeResponse } from "./types.ts";

/** Hidden nested tool that carries `models.*` calls from a cell to the Pi host. */
export const MODELS_TOOL_NAME = "__pi_models";

/** `models.generateImages()` calls one cell may have in flight; further calls wait for a slot. */
export const MAX_CONCURRENT_MODEL_CALLS = 4;

/** The model registry methods that back `models.*` in a cell. */
export type ModelCatalog = Pick<
  ModelRegistry,
  "getModelsOfType" | "getAvailableOfType" | "getModelOfType" | "generateImages"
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

const MODEL_TYPES: ReadonlySet<string> = new Set(["chat", "image", "classifier"]);
const IMAGES_OPTION_KEYS: ReadonlySet<string> = new Set(["aspectRatio", "size"]);
const ERROR_PREVIEW_CHARS = 500;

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
    if (input.method === "generateImages")
      return { value: await generateImages(state, catalog, args, signal, record) };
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

async function generateImages(
  state: CellModelState,
  catalog: ModelCatalog,
  args: BoundaryValue[],
  signal: AbortSignal,
  record: ModelCallRecorder,
): Promise<AssistantImages> {
  const [model, context, rawOptions] = args;
  const listHint = 'List the image models you can use with models.getAvailableOfType("image").';
  const provider = isObjectValue(model) ? model["provider"] : undefined;
  const id = isObjectValue(model) ? model["id"] : undefined;
  if (!isStringValue(provider) || !isStringValue(id)) {
    const undefinedHint =
      model === undefined || model === null
        ? " models.getModelOfType() returns undefined for an unknown provider or id."
        : "";
    throw new Error(
      `models.generateImages() expects an image model as its first argument, got ${describeValue(model)}.${undefinedHint} ${listHint}`,
    );
  }
  const ref = `${provider}/${id}`;
  const resolved = catalog.getModelOfType("image", provider, id);
  if (!resolved) {
    const actualType = [...MODEL_TYPES].find(
      (other) =>
        other !== "image" && catalog.getModelOfType(toModelType(other), provider, id) !== undefined,
    );
    throw new Error(
      actualType
        ? `"${ref}" is ${withArticle(actualType)} model, not an image model. ${listHint}`
        : `Unknown image model "${ref}". ${listHint}`,
    );
  }
  const checkedContext = checkImagesContext(context);
  const options = checkImagesOptions(rawOptions);
  const settle = record("models.generateImages", `${resolved.provider}/${resolved.id}`);
  let result: AssistantImages;
  try {
    result = await state.limit(() =>
      catalog.generateImages(resolved, checkedContext, { ...options, signal }),
    );
  } catch (error) {
    settle({ status: signal.aborted ? "cancelled" : "error", error: errorText(error) });
    throw error;
  }
  state.generatedImages += result.output.filter((block) => block.type === "image").length;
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

function isImagesInputBlock(block: BoundaryValue): block is ImagesInputContent {
  if (!isObjectValue(block)) return false;
  if (block["type"] === "text") return isStringValue(block["text"]);
  return (
    block["type"] === "image" && isStringValue(block["data"]) && isStringValue(block["mimeType"])
  );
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
