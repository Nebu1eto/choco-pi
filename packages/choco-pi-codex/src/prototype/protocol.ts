import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  demoTool,
  isEmptyArguments,
  type WireEvent,
  type WireRequest,
  type WireUsage,
} from "./wire.ts";

export interface PrototypeTransport {
  events: AsyncIterable<WireEvent>;
  send(event: WireRequest): void;
  close(): void;
}
export type PrototypeMode = "steering" | "async";

interface PrototypeRunOptions {
  prompt: string;
  signal: AbortSignal;
  onText: (text: string) => void;
  onCreated?: () => void;
  onUsage?: (usage: WireUsage) => void;
}

type PrototypeSettings = Pick<
  WireRequest,
  "model" | "store" | "instructions" | "reasoning" | "tools"
>;

interface PrototypeRun extends PrototypeRunOptions {
  readonly settings: PrototypeSettings;
  events: number;
  textLength: number;
}

type EventOutcome = "continue" | "done";

const REMOTE_FAILURE_TYPES: ReadonlySet<string> = new Set([
  "error",
  "response.failed",
  "response.steer.failed",
]);

function remoteFailure(type: string, event: WireEvent): Error {
  const code = event.error?.code ?? "";
  return new Error(
    `prototype_remote_failure:${type}:${/^[a-z_]{1,80}$/.test(code) ? code : "unspecified"}`,
  );
}

export class PrototypeTurn {
  readonly trace: string[] = [];
  readonly steeringInputs: string[] = [];
  responseId = "";
  private readonly transport: PrototypeTransport;
  private readonly mode: PrototypeMode;
  private active = true;
  private steeringSent = false;
  private steeringAccepted = false;
  private steeringId = "";
  private steeringTarget = "";
  private readonly calls = new Set<string>();
  private job: Promise<string> | undefined;
  private readonly jobOwner = new AbortController();
  private jobFinished = false;
  private marker = "";
  private continuationText = "";
  private callId = "";
  private delivered = false;

  constructor(transport: PrototypeTransport, mode: PrototypeMode) {
    this.transport = transport;
    this.mode = mode;
  }

  steer(input: string): boolean {
    if (!this.active || this.mode !== "steering" || !this.responseId || this.steeringSent) {
      return false;
    }
    if (!input.trim() || input.length > 4096) return false;
    this.transport.send({ type: "response.steer", previous_response_id: this.responseId, input });
    this.steeringTarget = this.responseId;
    this.steeringSent = true;
    this.steeringInputs.push(input);
    this.trace.push("steer_sent");
    return true;
  }

  close(): void {
    this.active = false;
    this.jobOwner.abort();
    this.transport.close();
  }

  async run(options: PrototypeRunOptions): Promise<void> {
    const { signal, prompt } = options;
    const abort = () => {
      this.close();
    };
    signal.throwIfAborted();
    signal.addEventListener("abort", abort, { once: true });
    const settings = this.requestSettings();
    try {
      const request: WireRequest = {
        type: "response.create",
        ...settings,
        input: [{ role: "user", content: prompt }],
      };
      if (this.mode === "async") request.tool_choice = { type: "function", name: demoTool.name };
      this.transport.send(request);
      const run: PrototypeRun = { ...options, settings, events: 0, textLength: 0 };
      for await (const event of this.transport.events) {
        this.assertRunnable(run);
        if (++run.events > 10000) throw new Error("prototype_event_limit");
        if ((await this.handleEvent(event, run)) === "done") return;
      }
      signal.throwIfAborted();
      throw new Error("prototype_connection_closed_before_completion");
    } finally {
      signal.removeEventListener("abort", abort);
      this.close();
    }
  }

  private requestSettings(): PrototypeSettings {
    return {
      model: "gpt-6-astra",
      store: false,
      instructions:
        "You are a bounded protocol experiment. Follow the user. Never invent tool output.",
      reasoning: { effort: "low" },
      tools: this.mode === "async" ? [demoTool] : [],
    };
  }

  private assertRunnable(run: PrototypeRun): void {
    run.signal.throwIfAborted();
    if (!this.active) throw new Error("prototype_closed");
  }

  private async handleEvent(event: WireEvent, run: PrototypeRun): Promise<EventOutcome> {
    const type = event.type;
    if (REMOTE_FAILURE_TYPES.has(type)) throw remoteFailure(type, event);
    if (type === "response.created") this.onResponseCreated(event, run);
    else if (type === "response.steer.accepted") this.onSteerAccepted(event);
    else if (type === "response.steer.pending") {
      throw new Error("prototype_unexpected_required_input");
    } else if (type === "response.output_text.delta") this.onTextDelta(event, run);
    else if (type === "response.output_item.done") this.onOutputItemDone(event, run);
    else if (type === "response.incomplete") this.onResponseIncomplete(event, run);
    else if (type === "response.completed") return this.onResponseCompleted(event, run);
    return "continue";
  }

  private onResponseCreated(event: WireEvent, run: PrototypeRun): void {
    const id = event.response?.id ?? "";
    if (!id) throw new Error("prototype_missing_response_id");
    this.responseId = id;
    this.trace.push("response_created");
    run.onCreated?.();
  }

  private onSteerAccepted(event: WireEvent): void {
    const steer = event.steer;
    if (!this.steeringSent || steer?.previous_response_id !== this.steeringTarget) {
      throw new Error("prototype_unmatched_steer");
    }
    this.steeringId = steer.id ?? "";
    if (!this.steeringId) throw new Error("prototype_missing_steer_id");
    this.steeringAccepted = true;
    this.trace.push("steer_accepted");
  }

  private onTextDelta(event: WireEvent, run: PrototypeRun): void {
    const delta = event.delta ?? "";
    run.textLength += delta.length;
    if (run.textLength > 24000) throw new Error("prototype_text_limit");
    if (this.job && !this.jobFinished && !this.trace.includes("text_before_result")) {
      this.trace.push("text_before_result");
    }
    if (this.delivered) this.continuationText += delta;
    run.onText(delta);
  }

  private onOutputItemDone(event: WireEvent, run: PrototypeRun): void {
    const item = event.item;
    if (item?.type !== "function_call" && item?.type !== "custom_tool_call") return;
    if (
      this.mode !== "async" ||
      item.type !== "function_call" ||
      item.name !== demoTool.name ||
      item.async !== true
    ) {
      throw new Error("prototype_not_native_async");
    }
    const callId = item.call_id ?? "";
    if (!callId || this.calls.has(callId) || this.calls.size >= 1) {
      throw new Error("prototype_duplicate_or_extra_call");
    }
    if (!isEmptyArguments(JSON.parse(item.arguments ?? "null"))) {
      throw new Error("prototype_invalid_tool_arguments");
    }
    this.startAsyncJob(callId, run.signal);
  }

  private startAsyncJob(callId: string, signal: AbortSignal): void {
    this.calls.add(callId);
    this.callId = callId;
    this.trace.push("tool_started");
    this.marker = randomUUID();
    this.job = delay(1500, JSON.stringify({ marker: this.marker, source: "synthetic" }), {
      signal: AbortSignal.any([signal, this.jobOwner.signal]),
    }).then((output) => {
      this.jobFinished = true;
      return output;
    });
    void this.job.catch(() => {});
  }

  private acceptTerminalResponse(event: WireEvent, run: PrototypeRun): string {
    const response = event.response;
    const id = response?.id ?? "";
    if (id !== this.responseId) throw new Error("prototype_unmatched_completion");
    if (response?.usage) run.onUsage?.(response.usage);
    return id;
  }

  private onResponseIncomplete(event: WireEvent, run: PrototypeRun): void {
    const id = this.acceptTerminalResponse(event, run);
    if (
      !this.steeringSent ||
      id !== this.steeringTarget ||
      event.response?.incomplete_details?.reason !== "steered"
    ) {
      throw new Error("prototype_incomplete");
    }
    this.trace.push("response_steered");
  }

  private async onResponseCompleted(event: WireEvent, run: PrototypeRun): Promise<EventOutcome> {
    const id = this.acceptTerminalResponse(event, run);
    this.trace.push("response_completed");
    if (this.mode === "steering") return this.completeSteeringResponse(id);
    return this.completeAsyncResponse(id, run);
  }

  private completeSteeringResponse(id: string): EventOutcome {
    if (this.steeringSent && id === this.steeringTarget) return "continue";
    if (!this.steeringAccepted || id === this.steeringTarget) {
      throw new Error("prototype_steering_not_proven");
    }
    this.trace.push("steering_successor_completed");
    return "done";
  }

  private async completeAsyncResponse(id: string, run: PrototypeRun): Promise<EventOutcome> {
    if (!this.job) throw new Error("prototype_missing_async_call");
    if (this.delivered) {
      if (!this.continuationText.includes(this.marker))
        throw new Error("prototype_result_not_used");
      this.trace.push("async_continuation_completed");
      return "done";
    }
    const output = await this.job;
    this.assertRunnable(run);
    this.delivered = true;
    this.trace.push("tool_result_delivered");
    this.transport.send({
      type: "response.create",
      ...run.settings,
      tool_choice: "none",
      previous_response_id: id,
      input: [{ type: "function_call_output", call_id: this.callId, output }],
    });
    return "continue";
  }
}
