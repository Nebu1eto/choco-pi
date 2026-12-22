import type { StopReason, Usage } from "@earendil-works/pi-ai";

import type { ModelBudget } from "../budget.ts";
import type { ProviderScope } from "./contract.ts";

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
