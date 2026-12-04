import { propertiesWhen } from "../../lib/runtime-values.ts";
import { errorMessage } from "@choco-pi/shared/value-guards";
import {
  isRuntimeArray,
  isRuntimeRecord,
  isString,
  type RuntimeValue,
} from "../../lib/runtime-values.ts";

import type { DiffSide } from "./types.ts";
import type { HiddenPaths } from "./chat-guard.ts";
import { agentStringLiteral, escapeForAgent } from "../../lib/changes/terminal-text.ts";

export const REVIEW_CHAT_FAILURE_PREFIX = "Review chat error: ";

export type ReviewChatContext = {
  path: string;
  side: DiffSide;
  line: number;
  focusedLineText: string;
  hunkHeader: string;
  reviewRoot: string;
  hiddenPaths?: readonly string[];
};

export type ReviewChatTextMessage = { role: "user" | "assistant"; text: string };

export type ReviewChatToolCall = {
  role: "tool";
  toolCallId: string;
  toolName: string;
  args: unknown;
  result?: unknown;
  isError?: boolean;
  done: boolean;
};

export type ReviewChatMessage = ReviewChatTextMessage | ReviewChatToolCall;

export const REVIEW_CHAT_THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export type ReviewChatThinkingLevel = (typeof REVIEW_CHAT_THINKING_LEVELS)[number];

export type ReviewChatStatus = {
  model?: string;
  thinkingLevel?: string;
};

export type ReviewChatCommandInfo = {
  name: string;
  description?: string;
};

export type ReviewChat = {
  ask(question: string, context: ReviewChatContext): Promise<void>;
  readonly messages: readonly ReviewChatMessage[];
  onUpdate(listener: () => void): () => void;
  readonly pending: boolean;
  readonly status: ReviewChatStatus;
  setModel(query: string): Promise<string>;
  setThinkingLevel(level: string): Promise<string>;
  reload(): Promise<void>;
  prepare(reviewRoot: string): Promise<void>;
  commands(): ReviewChatCommandInfo[];
  toolDefinition(name: string): RuntimeValue;
  runCommand(text: string, reviewRoot: string): Promise<void>;
  dispose(): void;
};

export type ReviewChatSessionEvent = {
  readonly type: string;
  readonly message?: unknown;
  readonly toolCallId?: string;
  readonly toolName?: string;
  readonly args?: unknown;
  readonly partialResult?: unknown;
  readonly result?: unknown;
  readonly isError?: boolean;
};

export type ReviewChatSession = {
  sendUserMessage(content: string): Promise<void>;
  subscribe(listener: (event: ReviewChatSessionEvent) => void): () => void;
  abort(): Promise<void>;
  dispose(): void;
  describeModel?(): ReviewChatStatus;
  setModel?(query: string): Promise<string>;
  setThinkingLevel?(level: string): string;
  reload?(): Promise<void>;
  runCommand?(text: string): Promise<void>;
  listCommands?(): ReviewChatCommandInfo[];
  getToolDefinition?(name: string): RuntimeValue;
};

export type ReviewChatSessionRequest = {
  cwd: string;
  model?: string;
  thinkingLevel?: ReviewChatThinkingLevel;
  reviewRoot: string;
  hiddenPaths?: HiddenPaths;
};

export type ReviewChatSessionFactory = (
  request: ReviewChatSessionRequest,
) => Promise<ReviewChatSession>;

export type ReviewChatOptions = {
  cwd: string;
  model?: string;
  thinkingLevel?: string;
  hiddenPaths?: HiddenPaths;
  createSession?: ReviewChatSessionFactory;
};

export function buildReviewChatPrompt(question: string, context: ReviewChatContext): string {
  const side = context.side === "LEFT" ? "LEFT (base revision)" : "RIGHT (head revision)";
  const lines = [
    "A human reviewer is reading one hunk of a local code review and has a question about it.",
    "",
    "Review context (location only — the diff body is deliberately not included):",
    `- file: ${escapeForAgent(context.path)}`,
    `- hunk: ${escapeForAgent(context.hunkHeader, true)}`,
    `- side: ${side}`,
    `- line: ${context.line}`,
    `- focused row text: ${agentStringLiteral(context.focusedLineText)}`,
    `- repository root you may read: ${escapeForAgent(context.reviewRoot)}`,
  ];
  if (context.hiddenPaths && context.hiddenPaths.length > 0) {
    lines.push(
      `- sensitive files the reviewer has kept hidden; do not read, print, or quote their contents: ${context.hiddenPaths.map((path) => agentStringLiteral(path)).join(", ")}`,
    );
  }
  lines.push(
    "",
    "Question:",
    question.trim(),
    "",
    "Explore the repository yourself from that location: open the file around the given line under the repository root with your tools, and use git in that root (for example `git diff`, `git show`, `git log`) when you need the change itself or the base side.",
    "The working tree holds the head revision; LEFT line numbers refer to the base revision.",
    "Answer for a reviewer reading this code. You cannot and must not change anything.",
    "Be concise: lead with the answer in a few short sentences, and add detail only when the question genuinely needs it.",
    "Always end your turn with a text answer, even after using tools.",
    "Tag every fenced code block in your answer with its language, for example ```ts — an untagged fence renders without syntax highlighting.",
  );
  return lines.join("\n");
}

function closeSession(active: ReviewChatSession): void {
  void Promise.resolve()
    .then(() => active.abort())
    .catch(() => undefined)
    .then(() => {
      try {
        active.dispose();
      } catch {}
    });
}

class ReviewChatEngine {
  readonly messages: ReviewChatMessage[] = [];
  readonly listeners = new Set<() => void>();
  pendingCount = 0;
  disposed = false;
  session: ReviewChatSession | undefined;
  desiredModel: string | undefined;
  desiredThinking: ReviewChatThinkingLevel | undefined;
  private readonly options: ReviewChatOptions;
  private readonly createSession: ReviewChatSessionFactory;
  private sessionPromise: Promise<ReviewChatSession> | undefined;
  private unsubscribe: (() => void) | undefined;
  private queue: Promise<void> = Promise.resolve();
  private activeAssistant: number | undefined;
  private endedAssistant: number | undefined;
  private retryEntry: number | undefined;
  private retryUnfilled = false;
  private turnProducedText = false;
  private turnFailure: string | undefined;

  constructor(options: ReviewChatOptions) {
    this.options = options;
    this.createSession = options.createSession ?? createDefaultReviewSession;
    this.desiredModel = options.model;
    this.desiredThinking = parseThinkingLevel(options.thinkingLevel);
  }

  notify(): void {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener();
      } catch {}
    }
  }

  push(role: ReviewChatTextMessage["role"], text: string): number {
    this.messages.push({ role, text });
    return this.messages.length - 1;
  }

  private toolEntry(toolCallId: string): ReviewChatToolCall | undefined {
    for (let index = this.messages.length - 1; index >= 0; index -= 1) {
      const message = this.messages[index];
      if (message?.role === "tool" && message.toolCallId === toolCallId) return message;
    }
    return undefined;
  }

  private startTool(event: ReviewChatSessionEvent, toolCallId: string): void {
    if (!isString(event.toolName)) return;
    this.messages.push({
      role: "tool",
      toolCallId,
      toolName: event.toolName,
      args: event.args,
      done: false,
    });
    this.notify();
  }

  private updateTool(event: ReviewChatSessionEvent, toolCallId: string): void {
    const entry = this.toolEntry(toolCallId);
    if (!entry || event.partialResult === undefined) return;
    entry.result = event.partialResult;
    this.notify();
  }

  private endTool(event: ReviewChatSessionEvent, toolCallId: string): void {
    const entry = this.toolEntry(toolCallId);
    if (!entry) return;
    entry.result = event.result;
    entry.isError = event.isError === true;
    entry.done = true;
    this.notify();
  }

  private handleToolEvent(event: ReviewChatSessionEvent): boolean {
    const { toolCallId } = event;
    if (!isString(toolCallId)) return false;
    if (event.type === "tool_execution_start") this.startTool(event, toolCallId);
    else if (event.type === "tool_execution_update") this.updateTool(event, toolCallId);
    else if (event.type === "tool_execution_end") this.endTool(event, toolCallId);
    else return false;
    return true;
  }

  private startMessage(event: ReviewChatSessionEvent): void {
    const retrying = this.retryEntry !== undefined && isAssistantMessage(event.message);
    this.activeAssistant = retrying ? this.retryEntry : undefined;
    this.retryUnfilled = retrying;
    if (retrying) this.retryEntry = undefined;
  }

  private showAssistantText(text: string): void {
    if (!text) return;
    this.turnProducedText = true;
    this.retryUnfilled = false;
    if (this.activeAssistant === undefined) {
      this.activeAssistant = this.push("assistant", text);
      this.notify();
      return;
    }
    const existing = this.messages[this.activeAssistant];
    if (existing?.role === "assistant" && existing.text === text) return;
    this.messages[this.activeAssistant] = { role: "assistant", text };
    this.notify();
  }

  private endMessage(event: ReviewChatSessionEvent): void {
    const failure = messageFailure(event.message);
    if (failure) this.turnFailure = failure;
    if (
      this.retryUnfilled &&
      this.activeAssistant !== undefined &&
      this.activeAssistant === this.messages.length - 1
    ) {
      this.messages.pop();
      this.activeAssistant = undefined;
      this.notify();
    }
    this.retryUnfilled = false;
    this.endedAssistant = this.activeAssistant;
    this.activeAssistant = undefined;
  }

  private handleEvent(event: ReviewChatSessionEvent): void {
    if (this.disposed) return;
    if (this.handleToolEvent(event)) return;
    if (event.type === "auto_retry_start") {
      this.retryEntry = this.endedAssistant;
      this.turnFailure = undefined;
      return;
    }
    if (event.type === "message_start") {
      this.startMessage(event);
      return;
    }
    if (event.type !== "message_update" && event.type !== "message_end") return;
    this.showAssistantText(assistantText(event.message));
    if (event.type === "message_end") this.endMessage(event);
  }

  private requestSession(reviewRoot: string): Promise<ReviewChatSession> {
    const { options } = this;
    this.sessionPromise ??= Promise.resolve()
      .then(() =>
        this.createSession({
          cwd: options.cwd,
          model: this.desiredModel,
          ...propertiesWhen(this.desiredThinking, () => ({ thinkingLevel: this.desiredThinking })),
          ...propertiesWhen(options.hiddenPaths, () => ({ hiddenPaths: options.hiddenPaths })),
          reviewRoot: reviewRoot || options.cwd,
        }),
      )
      .catch((cause: unknown) => {
        this.sessionPromise = undefined;
        throw cause;
      });
    return this.sessionPromise;
  }

  async ensureSession(reviewRoot: string): Promise<ReviewChatSession | undefined> {
    if (this.session) return this.session;
    const created = await this.requestSession(reviewRoot);
    if (this.disposed) {
      closeSession(created);
      return undefined;
    }
    if (!this.session) {
      this.session = created;
      this.unsubscribe = created.subscribe((event) => {
        this.handleEvent(event);
      });
    }
    return this.session;
  }

  private resetTurnState(): void {
    this.activeAssistant = undefined;
    this.endedAssistant = undefined;
    this.retryEntry = undefined;
    this.turnProducedText = false;
    this.turnFailure = undefined;
  }

  private reportTurnEnd(): void {
    if (this.turnFailure) {
      this.push("assistant", `${REVIEW_CHAT_FAILURE_PREFIX}${this.turnFailure}`);
      return;
    }
    if (!this.turnProducedText) {
      this.push("assistant", `${REVIEW_CHAT_FAILURE_PREFIX}the model returned no answer.`);
      return;
    }
    if (this.messages.at(-1)?.role !== "tool") return;
    this.push(
      "assistant",
      `${REVIEW_CHAT_FAILURE_PREFIX}the model ended its turn after a tool call without a final answer. Ask again to continue.`,
    );
  }

  private async runTurn(question: string, context: ReviewChatContext): Promise<void> {
    try {
      if (this.disposed) return;
      const active = await this.ensureSession(context.reviewRoot);
      if (!active || this.disposed) return;
      this.resetTurnState();
      await active.sendUserMessage(buildReviewChatPrompt(question, context));
      if (this.disposed) return;
      this.reportTurnEnd();
    } catch (error) {
      if (!this.disposed)
        this.push("assistant", `${REVIEW_CHAT_FAILURE_PREFIX}${describeError(error)}`);
    } finally {
      this.pendingCount = Math.max(0, this.pendingCount - 1);
      this.notify();
    }
  }

  private async runCommandTurn(text: string, reviewRoot: string): Promise<void> {
    try {
      if (this.disposed) return;
      const active = await this.ensureSession(reviewRoot);
      if (!active || this.disposed) return;
      if (!active.runCommand) throw new Error("This chat session cannot run commands.");
      this.resetTurnState();
      await active.runCommand(text);
      if (this.disposed) return;
      if (this.turnFailure)
        this.push("assistant", `${REVIEW_CHAT_FAILURE_PREFIX}${this.turnFailure}`);
    } catch (error) {
      if (!this.disposed)
        this.push("assistant", `${REVIEW_CHAT_FAILURE_PREFIX}${describeError(error)}`);
    } finally {
      this.pendingCount = Math.max(0, this.pendingCount - 1);
      this.notify();
    }
  }

  private async enqueue(userText: string, turn: () => Promise<void>): Promise<void> {
    this.push("user", userText);
    this.pendingCount += 1;
    this.notify();
    const run = this.queue.then(turn);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    await run;
  }

  async ask(question: string, context: ReviewChatContext): Promise<void> {
    if (this.disposed) return;
    const trimmed = question.trim();
    if (!trimmed) return;
    await this.enqueue(trimmed, () => this.runTurn(trimmed, context));
  }

  async runCommand(text: string, reviewRoot: string): Promise<void> {
    if (this.disposed) return;
    const trimmed = text.trim();
    if (!trimmed.startsWith("/")) return;
    await this.enqueue(trimmed, () => this.runCommandTurn(trimmed, reviewRoot));
  }

  status(): ReviewChatStatus {
    const live = this.session?.describeModel?.();
    const model = live?.model ?? this.desiredModel;
    const thinkingLevel = live?.thinkingLevel ?? this.desiredThinking;
    return {
      ...propertiesWhen(model, () => ({ model })),
      ...propertiesWhen(thinkingLevel, () => ({ thinkingLevel })),
    };
  }

  async setModel(query: string): Promise<string> {
    const trimmed = query.trim();
    if (!trimmed) throw new Error("Give a model query, for example /model claude-fable-5.");
    if (this.session) {
      if (!this.session.setModel) throw new Error("This chat session cannot switch models.");
      this.desiredModel = await this.session.setModel(trimmed);
    } else {
      this.desiredModel = trimmed;
    }
    this.notify();
    return this.desiredModel;
  }

  setThinkingLevel(level: string): Promise<string> {
    return new Promise<string>((resolve) => {
      const parsed = parseThinkingLevel(level.trim());
      if (!parsed) {
        throw new Error(
          `Unknown thinking level "${level.trim()}". Use one of: ${REVIEW_CHAT_THINKING_LEVELS.join(", ")}.`,
        );
      }
      this.desiredThinking = this.appliedThinkingLevel(parsed);
      this.notify();
      resolve(this.desiredThinking);
    });
  }

  private appliedThinkingLevel(parsed: ReviewChatThinkingLevel): ReviewChatThinkingLevel {
    if (!this.session) return parsed;
    if (!this.session.setThinkingLevel)
      throw new Error("This chat session cannot change its thinking level.");
    return parseThinkingLevel(this.session.setThinkingLevel(parsed)) ?? parsed;
  }

  async reload(): Promise<void> {
    if (this.disposed) return;
    if (this.pendingCount > 0) {
      throw new Error("Wait for the current reply to finish before reloading the chat.");
    }
    if (!this.session) return;
    if (!this.session.reload) throw new Error("This chat session cannot reload resources.");
    await this.session.reload();
    this.notify();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.listeners.clear();
    const active = this.session;
    this.session = undefined;
    if (active) closeSession(active);
  }
}

export function createReviewChat(options: ReviewChatOptions): ReviewChat {
  const engine = new ReviewChatEngine(options);
  return {
    ask: (question, context) => engine.ask(question, context),
    get messages(): readonly ReviewChatMessage[] {
      return engine.messages;
    },
    onUpdate(listener: () => void): () => void {
      if (engine.disposed) return () => undefined;
      engine.listeners.add(listener);
      return () => {
        engine.listeners.delete(listener);
      };
    },
    get pending(): boolean {
      return engine.pendingCount > 0;
    },
    get status(): ReviewChatStatus {
      return engine.status();
    },
    setModel: (query) => engine.setModel(query),
    setThinkingLevel: (level) => engine.setThinkingLevel(level),
    reload: () => engine.reload(),
    async prepare(reviewRoot: string): Promise<void> {
      await engine.ensureSession(reviewRoot);
      engine.notify();
    },
    commands: () => engine.session?.listCommands?.() ?? [],
    toolDefinition: (name) => engine.session?.getToolDefinition?.(name),
    runCommand: (text, reviewRoot) => engine.runCommand(text, reviewRoot),
    dispose: () => {
      engine.dispose();
    },
  };
}

type PiCodingAgent = typeof import("@earendil-works/pi-coding-agent");

type ReviewModelRuntime = Awaited<ReturnType<PiCodingAgent["ModelRuntime"]["create"]>>;

type CreatedAgentSession = Awaited<ReturnType<PiCodingAgent["createAgentSession"]>>;

type ModelResolver = PiCodingAgent["resolveCliModel"];

function chatSessionAdapter(
  created: CreatedAgentSession,
  modelRuntime: ReviewModelRuntime,
  resolveCliModel: ModelResolver,
): ReviewChatSession {
  const { session, extensionsResult } = created;
  return {
    sendUserMessage: (content) => session.sendUserMessage(content),
    subscribe: (listener) =>
      session.subscribe((event) => {
        listener(event);
      }),
    abort: () => session.abort(),
    dispose: () => {
      session.dispose();
    },
    describeModel: () => ({
      ...propertiesWhen(session.model, () => ({
        model: `${session.model!.provider}/${session.model!.id}`,
      })),
      thinkingLevel: session.thinkingLevel,
    }),
    setModel: async (query) => {
      const resolved = resolveCliModel({ cliModel: query, modelRuntime });
      if (resolved.error || !resolved.model) {
        throw new Error(resolved.error ?? `No model matched ${query}.`);
      }
      await session.setModel(resolved.model);
      return `${resolved.model.provider}/${resolved.model.id}`;
    },
    setThinkingLevel: (level) => {
      const match = session.getAvailableThinkingLevels().find((candidate) => candidate === level);
      if (!match) {
        throw new Error(
          `Thinking level "${level}" is not available for this model. Available: ${session.getAvailableThinkingLevels().join(", ")}.`,
        );
      }
      session.setThinkingLevel(match);
      return session.thinkingLevel;
    },
    reload: () => session.reload(),
    runCommand: (text) => session.prompt(text),
    listCommands: () => {
      try {
        return extensionsResult.runtime.getCommands().map((info) => ({
          name: info.name,
          ...propertiesWhen(info.description, () => ({ description: info.description })),
        }));
      } catch {
        return [];
      }
    },
    getToolDefinition: (name) => session.getToolDefinition(name),
  };
}

async function createDefaultReviewSession(
  request: ReviewChatSessionRequest,
): Promise<ReviewChatSession> {
  const { ModelRuntime, SessionManager, createAgentSession, resolveCliModel } =
    await import("@earendil-works/pi-coding-agent");
  const { createToolSearchResourceLoader } = await import("../../lib/tool-surface.ts");
  const { chatToolGuard } = await import("./chat-guard.ts");

  const root = request.reviewRoot || request.cwd;
  const modelRuntime = await ModelRuntime.create();
  const hiddenPaths = request.hiddenPaths;
  const resourceLoader = await createToolSearchResourceLoader(root, {
    extensionFactories: hiddenPaths ? [chatToolGuard(root, hiddenPaths)] : [],
  });

  let model: Awaited<ReturnType<typeof resolveCliModel>>["model"];
  let deferredModelQuery: string | undefined;
  if (request.model) {
    const resolved = resolveCliModel({ cliModel: request.model, modelRuntime });
    if (resolved.model) model = resolved.model;
    else deferredModelQuery = request.model;
  }

  const created = await createAgentSession({
    cwd: root,
    model,
    modelRuntime,
    ...propertiesWhen(request.thinkingLevel, () => ({ thinkingLevel: request.thinkingLevel })),
    sessionManager: SessionManager.inMemory(root),
    resourceLoader,
  });
  const { session } = created;

  try {
    await session.bindExtensions({ mode: "print" });
  } catch (error) {
    session.dispose();
    throw error;
  }

  if (deferredModelQuery) {
    const resolved = resolveCliModel({ cliModel: deferredModelQuery, modelRuntime });
    if (resolved.error || !resolved.model) {
      session.dispose();
      throw new Error(resolved.error ?? `No model matched ${deferredModelQuery}.`);
    }
    await session.setModel(resolved.model);
  }

  return chatSessionAdapter(created, modelRuntime, resolveCliModel);
}

function parseThinkingLevel(level: string | undefined): ReviewChatThinkingLevel | undefined {
  return REVIEW_CHAT_THINKING_LEVELS.find((candidate) => candidate === level);
}

function isAssistantMessage(message: RuntimeValue): boolean {
  return isRuntimeRecord(message) && message.role === "assistant";
}

function assistantText(message: RuntimeValue): string {
  if (!isRuntimeRecord(message) || message.role !== "assistant") return "";
  const content = message.content;
  if (isString(content)) return content;
  if (!isRuntimeArray(content)) return "";
  let text = "";
  for (const part of content) {
    if (isRuntimeRecord(part) && part.type === "text" && isString(part.text)) text += part.text;
  }
  return text;
}

function messageFailure(message: RuntimeValue): string | undefined {
  if (!isRuntimeRecord(message) || message.role !== "assistant") return undefined;
  if (message.stopReason === "error") {
    return isString(message.errorMessage) && message.errorMessage.trim()
      ? message.errorMessage.trim()
      : "the model provider reported an error.";
  }
  if (message.stopReason === "aborted") return "the request was cancelled.";
  return undefined;
}

function describeError(error: RuntimeValue): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  const text = (error instanceof Error ? error.toString() : errorMessage(error)).trim();
  return text || "unknown failure.";
}
