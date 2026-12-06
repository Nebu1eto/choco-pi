import type { Api, Model, RetryPolicy, StopReason, Usage } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { ModelBudget } from "../budget.ts";
import type { TextCheckpointDetails } from "../details.ts";
import { lazyModule } from "../lazy-module.ts";
import type { SessionThinkingLevel } from "../summarize.ts";
import type { Backend, CapabilityVerdict, LegalityVerdict, ProviderScope } from "./contract.ts";
import { checkSnapshotLegality } from "./snapshot.ts";

export const TEXT_BACKEND_ID = "text";

const loadTextBackend = lazyModule(() => import("./text-backend.ts"));
const loadSummarize = lazyModule(() => import("../summarize.ts"));

export interface TextSummaryRequest {
  readonly pass: 1 | 2;
  readonly label: string;
  readonly systemPrompt: string;
  readonly promptText: string;
  readonly maxTokens: number;
  readonly signal: AbortSignal;
}

export interface TextSummaryResponse {
  readonly text: string;
  readonly usage: Usage;
  readonly stopReason: StopReason;
  readonly toolCallCount: number;
}

export interface TextSummarizer {
  readonly scope: ProviderScope;
  summarize(request: TextSummaryRequest): Promise<TextSummaryResponse>;
}

export interface PromptInput {
  readonly pass: 1 | 2;
  readonly entryIds: readonly string[];
  readonly systemPrompt: string;
  readonly promptText: string;
}

export type PromptInputHook = (input: PromptInput) => void;

export interface TextBackendOptions {
  readonly summarize: TextSummarizer | undefined;
  readonly budget: ModelBudget;
  readonly id?: string;
  readonly now?: () => number;
  readonly onPromptInput?: PromptInputHook;
}

function conflicting(left: string | undefined, right: string | undefined): boolean {
  return left !== undefined && right !== undefined && left !== right;
}

export function summarizerScopeCompatible(
  summarizer: ProviderScope,
  session: ProviderScope,
): boolean {
  return (
    summarizer.provider === session.provider &&
    !conflicting(summarizer.baseUrl, session.baseUrl) &&
    !conflicting(summarizer.authMode, session.authMode) &&
    !conflicting(summarizer.accountScope, session.accountScope)
  );
}

function textCapability(
  summarizer: TextSummarizer | undefined,
  scope: ProviderScope,
): CapabilityVerdict {
  if (!summarizer) return { supported: false, reason: "unsupported" };
  if (!summarizerScopeCompatible(summarizer.scope, scope))
    return { supported: false, reason: "incompatible" };
  return { supported: true };
}

export function createTextBackend(options: TextBackendOptions): Backend<TextCheckpointDetails> {
  const context = { backendId: options.id ?? TEXT_BACKEND_ID, now: options.now ?? Date.now };
  return {
    id: context.backendId,
    capability: (scope) => Promise.resolve(textCapability(options.summarize, scope)),
    isLegalCut: (snapshot): LegalityVerdict => checkSnapshotLegality(snapshot),
    prepare: async (snapshot, request) => {
      const textBackend = await loadTextBackend();
      return textBackend.prepareTextCheckpoint(options, context, snapshot, request);
    },
  };
}

interface ModelSummarizerDeps {
  readonly modelRegistry: ExtensionContext["modelRegistry"];
  readonly model: Model<Api>;
  readonly thinkingLevel: SessionThinkingLevel | undefined;
  readonly retry: RetryPolicy | undefined;
}

export function createModelSummarizer(deps: ModelSummarizerDeps): TextSummarizer {
  const scope: ProviderScope = {
    provider: deps.model.provider,
    model: deps.model.id,
  };
  if (deps.model.baseUrl.length > 0) {
    scope.baseUrl = deps.model.baseUrl;
  }
  return {
    scope,
    summarize: async (request) => {
      const { runSummaryCall } = await loadSummarize();
      const result = await runSummaryCall({
        modelRegistry: deps.modelRegistry,
        model: deps.model,
        systemPrompt: request.systemPrompt,
        promptText: request.promptText,
        maxTokens: request.maxTokens,
        signal: request.signal,
        thinkingLevel: deps.thinkingLevel,
        retry: deps.retry,
        label: request.label,
      });
      return { text: result.text, usage: result.usage, stopReason: "stop", toolCallCount: 0 };
    },
  };
}
