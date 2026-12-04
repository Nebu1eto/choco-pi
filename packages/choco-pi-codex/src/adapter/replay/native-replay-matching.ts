import type { BoundaryValue } from "@choco-pi/code-mode/runtime-values";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { ResponsesCompatibleRequestPayload } from "../compaction/compaction-runtime.ts";
import {
  serializeMessagesToResponsesInput,
  type ResponsesInputItem,
  type SerializeResponsesMessagesOptions,
} from "../compaction/serializer.ts";
import { areEquivalentValues, cloneResponsesInputSlice } from "./payload-structured.ts";
import type { FreshAuthoritativePreamble } from "./payload-preamble.ts";
import type { NativeCompactionEntry } from "../compaction/types.ts";
import { toPiReplayAgentMessage, toReplayAgentMessage } from "./replay-message-conversion.ts";

export type SerializedReplaySlice = {
  entries: SessionEntry[];
  messages: AgentMessage[];
  input: ResponsesInputItem[];
};

export type ReplayMessageSet = {
  messages: AgentMessage[];
  input: ResponsesInputItem[];
};

export type ReplayMatch = {
  originalPiReplayInput: ResponsesInputItem[];
  preCompactionKept: ReplayMessageSet;
  postCompactionTail: ReplayMessageSet;
  actualPostCompactionTail: ResponsesInputItem[];
  extraPostCompactionTail: ResponsesInputItem[];
};

export function collectReplayMessages(entries: readonly SessionEntry[]): AgentMessage[] {
  const messages: AgentMessage[] = [];

  for (const entry of entries) {
    const message = toReplayAgentMessage(entry);
    if (message) {
      messages.push(message);
    }
  }

  return messages;
}

function collectPiReplayMessages(entries: readonly SessionEntry[]): AgentMessage[] {
  const messages: AgentMessage[] = [];
  for (const entry of entries) {
    const message = toPiReplayAgentMessage(entry);
    if (message) messages.push(message);
  }
  return messages;
}

export function createCompactionSummaryAgentMessage(entry: NativeCompactionEntry): AgentMessage {
  // SAFETY: NativeCompactionEntry carries the complete persisted compactionSummary message fields.
  return {
    role: "compactionSummary",
    summary: entry.summary,
    tokensBefore: entry.tokensBefore,
    timestamp: new Date(entry.timestamp).getTime(),
  };
}

export function createReplaySlice(
  entries: readonly SessionEntry[],
  messages: readonly AgentMessage[],
  input: readonly ResponsesInputItem[],
): SerializedReplaySlice {
  return {
    entries: [...entries],
    messages: [...messages],
    input: [...input],
  };
}

function createReplayMessageSet<TApi extends Api>(
  model: Model<TApi>,
  messages: AgentMessage[],
  options?: SerializeResponsesMessagesOptions,
): ReplayMessageSet {
  return {
    messages,
    input: serializeMessagesToResponsesInput(model, messages, options),
  };
}

function createReplayVariants<TApi extends Api>(args: {
  model: Model<TApi>;
  entries: readonly SessionEntry[];
  serializationOptions?: SerializeResponsesMessagesOptions | undefined;
}): ReplayMessageSet[] {
  const contextMessages = collectReplayMessages(args.entries);
  const piMessages = collectPiReplayMessages(args.entries);
  const contextSet = createReplayMessageSet(args.model, contextMessages, args.serializationOptions);
  if (areEquivalentValues(contextMessages, piMessages)) return [contextSet];
  return [contextSet, createReplayMessageSet(args.model, piMessages, args.serializationOptions)];
}

function clonePayloadConversationInput(args: {
  payloadInput: readonly BoundaryValue[];
  freshPreamble: FreshAuthoritativePreamble;
}): ResponsesInputItem[] | undefined {
  const tailEndIndex = args.payloadInput.length - args.freshPreamble.trailingInput.length;
  if (tailEndIndex < args.freshPreamble.leadingInput.length) return undefined;
  return cloneResponsesInputSlice(
    args.payloadInput.slice(args.freshPreamble.leadingInput.length, tailEndIndex),
  );
}

function stripLeadingCompactionSummaryPlaceholder(args: {
  conversationInput: readonly ResponsesInputItem[];
  compactionSummaryInput: readonly ResponsesInputItem[];
}): ResponsesInputItem[] {
  if (args.compactionSummaryInput.length === 0) return [...args.conversationInput];
  if (
    !areEquivalentValues(
      args.conversationInput.slice(0, args.compactionSummaryInput.length),
      args.compactionSummaryInput,
    )
  ) {
    return [...args.conversationInput];
  }
  return args.conversationInput.slice(args.compactionSummaryInput.length);
}

export function buildLenientNativeReplayPayload(args: {
  payload: ResponsesCompatibleRequestPayload;
  freshPreamble: FreshAuthoritativePreamble;
  compactedWindow: readonly BoundaryValue[];
  compactionSummaryInput: readonly ResponsesInputItem[];
}): { input: BoundaryValue[]; conversationInput: ResponsesInputItem[] } | undefined {
  const conversationInput = clonePayloadConversationInput({
    payloadInput: args.payload.input,
    freshPreamble: args.freshPreamble,
  });
  if (!conversationInput) return undefined;
  const replayConversationInput = stripLeadingCompactionSummaryPlaceholder({
    conversationInput,
    compactionSummaryInput: args.compactionSummaryInput,
  });
  return {
    conversationInput: replayConversationInput,
    input: [
      ...args.freshPreamble.leadingInput,
      ...args.compactedWindow,
      ...replayConversationInput,
      ...args.freshPreamble.trailingInput,
    ],
  };
}

export function findReplayMatch<TApi extends Api>(args: {
  model: Model<TApi>;
  payloadInput: readonly BoundaryValue[];
  freshPreamble: FreshAuthoritativePreamble;
  compactionSummaryMessage: AgentMessage;
  preCompactionEntries: readonly SessionEntry[];
  postCompactionEntries: readonly SessionEntry[];
  serializationOptions?: SerializeResponsesMessagesOptions | undefined;
}): ReplayMatch | undefined {
  const compactionSummaryInput = serializeMessagesToResponsesInput(
    args.model,
    [args.compactionSummaryMessage],
    args.serializationOptions,
  );
  const preCompactionVariants = [
    ...createReplayVariants({
      model: args.model,
      entries: args.preCompactionEntries,
      serializationOptions: args.serializationOptions,
    }),
    createReplayMessageSet(args.model, [], args.serializationOptions),
  ];
  const postCompactionVariants = createReplayVariants({
    model: args.model,
    entries: args.postCompactionEntries,
    serializationOptions: args.serializationOptions,
  });

  for (const [preCompactionKept, postCompactionTail] of variantPairs(
    preCompactionVariants,
    postCompactionVariants,
  )) {
    const candidate: ReplayCandidate = {
      payloadInput: args.payloadInput,
      freshPreamble: args.freshPreamble,
      compactionSummaryInput,
      preCompactionKept,
      postCompactionTail,
    };
    const layout = expectedReplayLayout(candidate);
    if (matchesReplayLayout(candidate, layout)) return buildReplayMatch(candidate, layout);
  }

  return undefined;
}

interface ReplayCandidate {
  readonly payloadInput: readonly BoundaryValue[];
  readonly freshPreamble: FreshAuthoritativePreamble;
  readonly compactionSummaryInput: ResponsesInputItem[];
  readonly preCompactionKept: ReplayMessageSet;
  readonly postCompactionTail: ReplayMessageSet;
}

interface ReplayLayout {
  readonly expectedBeforeTrailing: ResponsesInputItem[];
  readonly originalPiReplayInput: ResponsesInputItem[];
  readonly tailEndIndex: number;
}

function* variantPairs<Left, Right>(
  lefts: readonly Left[],
  rights: readonly Right[],
): Generator<[Left, Right]> {
  for (const left of lefts) {
    for (const right of rights) yield [left, right];
  }
}

function expectedReplayLayout(candidate: ReplayCandidate): ReplayLayout {
  const { freshPreamble } = candidate;
  const expectedBeforeTrailing: ResponsesInputItem[] = [
    ...freshPreamble.leadingInput,
    ...candidate.compactionSummaryInput,
    ...candidate.preCompactionKept.input,
    ...candidate.postCompactionTail.input,
  ];
  return {
    expectedBeforeTrailing,
    originalPiReplayInput: [...expectedBeforeTrailing, ...freshPreamble.trailingInput],
    tailEndIndex: candidate.payloadInput.length - freshPreamble.trailingInput.length,
  };
}

function matchesReplayLayout(candidate: ReplayCandidate, layout: ReplayLayout): boolean {
  const { payloadInput, freshPreamble } = candidate;
  const { expectedBeforeTrailing, tailEndIndex } = layout;
  const prefixMatches = areEquivalentValues(
    payloadInput.slice(0, expectedBeforeTrailing.length),
    expectedBeforeTrailing,
  );
  const trailingMatches = areEquivalentValues(
    payloadInput.slice(tailEndIndex),
    freshPreamble.trailingInput,
  );
  return prefixMatches && trailingMatches && tailEndIndex >= expectedBeforeTrailing.length;
}

function buildReplayMatch(
  candidate: ReplayCandidate,
  layout: ReplayLayout,
): ReplayMatch | undefined {
  const { payloadInput, freshPreamble, preCompactionKept, postCompactionTail } = candidate;
  const { expectedBeforeTrailing, tailEndIndex } = layout;
  const actualPostCompactionTail = cloneResponsesInputSlice(
    payloadInput.slice(
      freshPreamble.leadingInput.length +
        candidate.compactionSummaryInput.length +
        preCompactionKept.input.length,
      tailEndIndex,
    ),
  );
  const extraPostCompactionTail = cloneResponsesInputSlice(
    payloadInput.slice(expectedBeforeTrailing.length, tailEndIndex),
  );
  if (!actualPostCompactionTail || !extraPostCompactionTail) return undefined;
  return {
    originalPiReplayInput: layout.originalPiReplayInput,
    preCompactionKept,
    postCompactionTail,
    actualPostCompactionTail,
    extraPostCompactionTail,
  };
}
