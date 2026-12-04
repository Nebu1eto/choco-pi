import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { PrototypeTurn, type PrototypeMode, type PrototypeTransport } from "./protocol.ts";
import type { WireUsage } from "./wire.ts";

export const prototypeProvider = "choco-codex-prototype";

interface PrototypeExtensionOptions {
  mode: PrototypeMode;
  connect: (signal: AbortSignal) => Promise<PrototypeTransport>;
  onCreated?: (turn: PrototypeTurn) => void;
  onFinished?: (turn: PrototypeTurn) => void;
}

interface PrototypeSessionState {
  generation: number;
  used: boolean;
  active: PrototypeTurn | undefined;
  owner: AbortController | undefined;
}

interface PrototypeStreamRun {
  readonly options: PrototypeExtensionOptions;
  readonly state: PrototypeSessionState;
  readonly stream: AssistantMessageEventStream;
  readonly output: AssistantMessage;
  readonly signal: AbortSignal;
  readonly epoch: number;
  readonly prompt: string;
  readonly freshSingleTurn: boolean;
}

type TranscriptMessage = TranscriptContext["messages"][number];

const PROTOTYPE_MODEL = {
  id: "gpt-6-astra",
  name: "Codex protocol prototype (one turn)",
  reasoning: true,
  input: ["text" as const],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 32000,
  maxTokens: 6000,
};

function promptText(message: TranscriptMessage | undefined): string {
  if (message?.role !== "user") return "";
  if (!Array.isArray(message.content)) return message.content;
  return message.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
}

function emptyAssistantOutput(model: Model<Api>): AssistantMessage {
  return {
    role: "assistant",
    api: model.api,
    provider: model.provider,
    model: model.id,
    content: [{ type: "text", text: "" }],
    stopReason: "pending",
    timestamp: Date.now(),
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

function isCancelled(run: PrototypeStreamRun): boolean {
  return run.state.generation !== run.epoch || run.signal.aborted;
}

function appendText(run: PrototypeStreamRun, delta: string): void {
  if (isCancelled(run)) return;
  const text = run.output.content[0];
  if (text?.type === "text") text.text += delta;
  run.stream.push({ type: "text_delta", contentIndex: 0, delta, partial: run.output });
}

function addUsage(output: AssistantMessage, usage: WireUsage): void {
  const input = Number(usage.input_tokens) || 0;
  const tokens = Number(usage.output_tokens) || 0;
  output.usage.input += input;
  output.usage.output += tokens;
  output.usage.totalTokens += input + tokens;
}

async function openPrototypeTurn(run: PrototypeStreamRun): Promise<PrototypeTurn> {
  if (!run.freshSingleTurn) throw new Error("prototype_requires_fresh_single_turn_session");
  const transport = await run.options.connect(run.signal);
  if (isCancelled(run)) {
    transport.close();
    throw new Error("prototype_cancelled");
  }
  const turn = new PrototypeTurn(transport, run.options.mode);
  run.state.active = turn;
  run.stream.push({ type: "start", partial: run.output });
  run.stream.push({ type: "text_start", contentIndex: 0, partial: run.output });
  return turn;
}

function completePrototypeOutput(run: PrototypeStreamRun): void {
  const { output, stream } = run;
  output.stopReason = "stop";
  stream.push({
    type: "text_end",
    contentIndex: 0,
    content: output.content[0]?.type === "text" ? output.content[0].text : "",
    partial: output,
  });
  stream.push({ type: "done", reason: "stop", message: output });
}

function failPrototypeOutput(run: PrototypeStreamRun, message: string): void {
  const { output } = run;
  output.stopReason = run.signal.aborted ? "aborted" : "error";
  output.errorMessage = message.startsWith("prototype_") ? message : "prototype_failed";
  run.stream.push({ type: "error", reason: output.stopReason, error: output });
}

async function runPrototypeStream(run: PrototypeStreamRun): Promise<void> {
  let turn: PrototypeTurn | undefined;
  try {
    turn = await openPrototypeTurn(run);
    const current = turn;
    await turn.run({
      prompt: run.prompt,
      signal: run.signal,
      onCreated: () => run.options.onCreated?.(current),
      onText: (delta) => {
        appendText(run, delta);
      },
      onUsage: (usage) => {
        addUsage(run.output, usage);
      },
    });
    if (isCancelled(run)) throw new Error("prototype_cancelled");
    completePrototypeOutput(run);
  } catch (error) {
    failPrototypeOutput(run, error instanceof Error ? error.message : "");
  } finally {
    turn?.close();
    if (run.state.generation === run.epoch) {
      run.state.active = undefined;
      if (turn) run.options.onFinished?.(turn);
    }
    run.stream.end();
  }
}

function streamPrototype(
  options: PrototypeExtensionOptions,
  state: PrototypeSessionState,
  request: {
    readonly model: Model<Api>;
    readonly context: TranscriptContext;
    readonly streamOptions: SimpleStreamOptions | undefined;
  },
): AssistantMessageEventStream {
  const { model, context, streamOptions } = request;
  const controller = new AbortController();
  state.owner = controller;
  const signal = AbortSignal.any([
    controller.signal,
    AbortSignal.timeout(90000),
    ...(streamOptions?.signal ? [streamOptions.signal] : []),
  ]);
  const output = emptyAssistantOutput(model);
  const prompt = promptText(context.messages.at(-1));
  const wasUsed = state.used;
  state.used = true;
  const run: PrototypeStreamRun = {
    options,
    state,
    stream: createAssistantMessageEventStream(),
    output,
    signal,
    epoch: state.generation,
    prompt,
    freshSingleTurn:
      !wasUsed &&
      Boolean(prompt) &&
      !context.messages.some((message) => message.role === "assistant"),
  };
  void runPrototypeStream(run);
  return run.stream;
}

export function prototypeExtension(options: PrototypeExtensionOptions): ExtensionFactory {
  return (pi) => {
    const state: PrototypeSessionState = {
      generation: 0,
      used: false,
      active: undefined,
      owner: undefined,
    };
    const reset = () => {
      state.generation++;
      state.owner?.abort();
      state.active?.close();
      state.active = undefined;
    };
    pi.on("session_shutdown", reset);
    pi.on("session_start", reset);
    pi.on("input", (event, ctx) => {
      if (ctx.model?.provider !== prototypeProvider || event.streamingBehavior !== "steer")
        return undefined;
      const active = state.active;
      if (active && !event.images?.length && active.steer(event.text)) {
        pi.appendEntry("codex-prototype-steer", { text: event.text });
        return { action: "handled" };
      }
      pi.appendEntry("codex-prototype-rejected-input", {
        reason: "prototype_steering_unavailable",
      });
      ctx.ui.notify("Prototype steering unavailable; input was not submitted.", "error");
      return { action: "handled" };
    });
    pi.registerProvider(prototypeProvider, {
      api: "openai-responses",
      baseUrl: "https://chatgpt.com/backend-api/codex",
      apiKey: "prototype-uses-own-readonly-auth",
      models: [PROTOTYPE_MODEL],
      streamSimple: (model, context, streamOptions) =>
        streamPrototype(options, state, { model, context, streamOptions }),
    });
  };
}
