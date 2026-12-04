import { conditionalProperties } from "@choco-pi/code-mode/runtime-values";
import type { BoundaryValue } from "@choco-pi/code-mode/runtime-values";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { getCurrentTools, type Api, type Model, type Tool } from "@earendil-works/pi-ai";
import {
  buildSessionContext,
  convertToLlm,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { ResponsesCompatibleRequestPayload } from "../compaction/compaction-runtime.ts";
import type { NativeCompactionEntry } from "../compaction/types.ts";
import {
  compareResponsesInputParity,
  serializeMessagesToResponsesInput,
  type ResponsesInputItem,
  type ResponsesInputMessageItem,
  type SerializeResponsesMessagesOptions,
} from "../compaction/serializer.ts";
import { cloneOpaqueCompactedWindow, cloneResponsesInputSlice } from "./payload-structured.ts";
import {
  extractFreshAuthoritativePreamble,
  type FreshAuthoritativePreamble,
} from "./payload-preamble.ts";
import {
  buildLenientNativeReplayPayload,
  collectReplayMessages,
  createCompactionSummaryAgentMessage,
  createReplaySlice,
  findReplayMatch,
  type ReplayMatch,
  type SerializedReplaySlice,
} from "./native-replay-matching.ts";

export type NativeReplaySegments = {
  boundaryIndex: number;
  firstKeptEntryIndex: number;
  instructions?: string | undefined;
  freshPreamble: ResponsesInputMessageItem[];
  trailingPreamble: ResponsesInputMessageItem[];
  compactionSummary: ResponsesInputItem[];
  preCompactionKeptWindow: SerializedReplaySlice;
  compactedWindow: BoundaryValue[];
  postCompactionTail: SerializedReplaySlice;
  originalPiReplayInput: ResponsesInputItem[];
  replayInput: BoundaryValue[];
};

export type NativeReplayPayloadRewrite = {
  ok: true;
  segments: NativeReplaySegments;
  rewrittenPayload: ResponsesCompatibleRequestPayload;
};

export type NativeReplayPayloadRewriteFailureReason =
  | "compaction-boundary-not-found"
  | "first-kept-entry-not-found"
  | "unsupported-instructions"
  | "invalid-compacted-window"
  | "unexpected-compaction-after-boundary"
  | "expected-pi-replay-mismatch";

export type NativeReplayPayloadRewriteFailure = {
  ok: false;
  reason: NativeReplayPayloadRewriteFailureReason;
  parity?:
    | {
        actual: string[];
        expected: string[];
        mismatches: string[];
      }
    | undefined;
};

export type NativeReplayPayloadRewriteResult =
  | NativeReplayPayloadRewrite
  | NativeReplayPayloadRewriteFailure;

function findEntryIndexByIdBeforeBoundary(
  entries: readonly SessionEntry[],
  entryId: string,
  boundaryIndex: number,
): number | undefined {
  const index = entries.findIndex(
    (entry, candidateIndex) => candidateIndex < boundaryIndex && entry.id === entryId,
  );
  return index >= 0 ? index : undefined;
}

export function findCompactionBoundaryIndex(
  entries: readonly SessionEntry[],
  compactionEntryId: string,
): number | undefined {
  const boundaryIndex = entries.findIndex((entry) => entry.id === compactionEntryId);
  return boundaryIndex >= 0 ? boundaryIndex : undefined;
}

export function serializeLiveTailToResponsesInput<TApi extends Api>(args: {
  model: Model<TApi>;
  entries: readonly SessionEntry[];
  baselineEntries?: readonly SessionEntry[] | undefined;
  baselineTools?: readonly Tool[] | undefined;
  serializationOptions?: SerializeResponsesMessagesOptions | undefined;
}): ResponsesInputItem[] {
  return serializeMessagesToResponsesInput(args.model, collectReplayMessages(args.entries), {
    ...args.serializationOptions,
    leadingSystemHandled: false,
    baselineTools:
      args.baselineTools ??
      getCurrentTools(
        convertToLlm(buildSessionContext([...(args.baselineEntries ?? [])]).messages),
      ),
  });
}

type NativeReplayArgs<TApi extends Api> = {
  model: Model<TApi>;
  payload: ResponsesCompatibleRequestPayload;
  branchEntries: readonly SessionEntry[];
  compactionEntry: NativeCompactionEntry;
  serializationOptions?: SerializeResponsesMessagesOptions | undefined;
};

interface NativeReplayContext<TApi extends Api> {
  readonly args: NativeReplayArgs<TApi>;
  readonly boundaryIndex: number;
  readonly firstKeptEntryIndex: number;
  readonly freshPreamble: FreshAuthoritativePreamble;
  readonly compactedWindow: BoundaryValue[];
}

type NativeReplayContextResolution<TApi extends Api> =
  | { ok: true; context: NativeReplayContext<TApi> }
  | NativeReplayPayloadRewriteFailure;

interface LatestCompactionReplay {
  readonly preCompactionEntries: SessionEntry[];
  readonly postCompactionEntries: SessionEntry[];
  readonly compactionSummaryMessage: AgentMessage;
}

function replayFailure(
  reason: NativeReplayPayloadRewriteFailureReason,
): NativeReplayPayloadRewriteFailure {
  return { ok: false, reason };
}

function buildNativeReplaySegmentsInternal<TApi extends Api>(
  args: NativeReplayArgs<TApi>,
): NativeReplayPayloadRewriteResult {
  const resolution = resolveNativeReplayContext(args);
  if (!resolution.ok) return resolution;
  const { context } = resolution;
  const newerCompactionEntry = args.branchEntries
    .slice(context.boundaryIndex + 1)
    .some((entry) => entry.type === "compaction");
  if (newerCompactionEntry) return replayAcrossNewerCompaction(context);
  return replayAtLatestCompaction(context);
}

function resolveNativeReplayContext<TApi extends Api>(
  args: NativeReplayArgs<TApi>,
): NativeReplayContextResolution<TApi> {
  const boundaryIndex = findCompactionBoundaryIndex(args.branchEntries, args.compactionEntry.id);
  if (boundaryIndex === undefined) return replayFailure("compaction-boundary-not-found");

  const firstKeptEntryIndex = findEntryIndexByIdBeforeBoundary(
    args.branchEntries,
    args.compactionEntry.firstKeptEntryId,
    boundaryIndex,
  );
  if (firstKeptEntryIndex === undefined) return replayFailure("first-kept-entry-not-found");

  const freshPreamble = extractFreshAuthoritativePreamble(args.payload);
  if (!freshPreamble) return replayFailure("unsupported-instructions");

  const compactedWindow = cloneOpaqueCompactedWindow(
    args.compactionEntry.details?.compactedWindow ?? [],
  );
  if (!compactedWindow) return replayFailure("invalid-compacted-window");

  return {
    ok: true,
    context: { args, boundaryIndex, firstKeptEntryIndex, freshPreamble, compactedWindow },
  };
}

function replaySegmentFrame<TApi extends Api>(context: NativeReplayContext<TApi>) {
  return {
    boundaryIndex: context.boundaryIndex,
    firstKeptEntryIndex: context.firstKeptEntryIndex,
    instructions: context.freshPreamble.instructions,
    freshPreamble: context.freshPreamble.leadingInput,
    trailingPreamble: context.freshPreamble.trailingInput,
  };
}

function rewrittenReplayPayload<TApi extends Api>(
  context: NativeReplayContext<TApi>,
  input: BoundaryValue[],
): ResponsesCompatibleRequestPayload {
  const { instructions } = context.freshPreamble;
  return {
    ...context.args.payload,
    ...conditionalProperties(instructions !== undefined, { instructions }),
    input,
  };
}

function serializeCompactionSummary<TApi extends Api>(
  context: NativeReplayContext<TApi>,
  compactionSummaryMessage: AgentMessage,
): ResponsesInputItem[] {
  return serializeMessagesToResponsesInput(
    context.args.model,
    [compactionSummaryMessage],
    context.args.serializationOptions,
  );
}

function replayAcrossNewerCompaction<TApi extends Api>(
  context: NativeReplayContext<TApi>,
): NativeReplayPayloadRewriteResult {
  const { args, freshPreamble, compactedWindow } = context;
  const compactionSummaryInput = serializeCompactionSummary(
    context,
    createCompactionSummaryAgentMessage(args.compactionEntry),
  );
  const lenientReplay = buildLenientNativeReplayPayload({
    payload: args.payload,
    freshPreamble,
    compactedWindow,
    compactionSummaryInput,
  });
  const originalPiReplayInput = cloneResponsesInputSlice(args.payload.input);
  if (!lenientReplay || !originalPiReplayInput) {
    return replayFailure("unexpected-compaction-after-boundary");
  }

  return {
    ok: true,
    segments: {
      ...replaySegmentFrame(context),
      compactionSummary: [],
      preCompactionKeptWindow: createReplaySlice([], [], []),
      compactedWindow,
      postCompactionTail: createReplaySlice(
        args.branchEntries.slice(context.boundaryIndex + 1),
        [],
        lenientReplay.conversationInput,
      ),
      originalPiReplayInput,
      replayInput: lenientReplay.input,
    },
    rewrittenPayload: rewrittenReplayPayload(context, lenientReplay.input),
  };
}

function replayAtLatestCompaction<TApi extends Api>(
  context: NativeReplayContext<TApi>,
): NativeReplayPayloadRewriteResult {
  const { args, boundaryIndex, firstKeptEntryIndex, freshPreamble } = context;
  const latest: LatestCompactionReplay = {
    preCompactionEntries: args.branchEntries.slice(firstKeptEntryIndex, boundaryIndex),
    postCompactionEntries: args.branchEntries.slice(boundaryIndex + 1),
    compactionSummaryMessage: createCompactionSummaryAgentMessage(args.compactionEntry),
  };
  const replayMatch = findReplayMatch({
    model: args.model,
    payloadInput: args.payload.input,
    freshPreamble,
    compactionSummaryMessage: latest.compactionSummaryMessage,
    preCompactionEntries: latest.preCompactionEntries,
    postCompactionEntries: latest.postCompactionEntries,
    serializationOptions: args.serializationOptions,
  });
  if (!replayMatch) return replayWithoutExactMatch(context, latest);
  return replayExactMatch(context, latest, replayMatch);
}

function replayWithoutExactMatch<TApi extends Api>(
  context: NativeReplayContext<TApi>,
  latest: LatestCompactionReplay,
): NativeReplayPayloadRewriteResult {
  const { args, freshPreamble, compactedWindow } = context;
  const compactionSummaryInput = serializeCompactionSummary(
    context,
    latest.compactionSummaryMessage,
  );
  const lenientReplay = buildLenientNativeReplayPayload({
    payload: args.payload,
    freshPreamble,
    compactedWindow,
    compactionSummaryInput,
  });
  if (!lenientReplay) return replayParityFailure(context, latest, compactionSummaryInput);
  return {
    ok: true,
    segments: {
      ...replaySegmentFrame(context),
      compactionSummary: compactionSummaryInput,
      preCompactionKeptWindow: createReplaySlice(latest.preCompactionEntries, [], []),
      compactedWindow,
      postCompactionTail: createReplaySlice(
        latest.postCompactionEntries,
        [],
        lenientReplay.conversationInput,
      ),
      originalPiReplayInput: cloneResponsesInputSlice(args.payload.input) ?? [],
      replayInput: lenientReplay.input,
    },
    rewrittenPayload: rewrittenReplayPayload(context, lenientReplay.input),
  };
}

function replayParityFailure<TApi extends Api>(
  context: NativeReplayContext<TApi>,
  latest: LatestCompactionReplay,
  compactionSummaryInput: ResponsesInputItem[],
): NativeReplayPayloadRewriteFailure {
  const { args, freshPreamble } = context;
  const expectedInput = [
    ...freshPreamble.leadingInput,
    ...compactionSummaryInput,
    ...serializeMessagesToResponsesInput(
      args.model,
      collectReplayMessages(latest.preCompactionEntries),
      args.serializationOptions,
    ),
    ...serializeMessagesToResponsesInput(
      args.model,
      collectReplayMessages(latest.postCompactionEntries),
      args.serializationOptions,
    ),
    ...freshPreamble.trailingInput,
  ];
  const parity = compareResponsesInputParity(args.payload.input, expectedInput);
  return {
    ok: false,
    reason: "expected-pi-replay-mismatch",
    parity: {
      actual: parity.actual,
      expected: parity.expected,
      mismatches: parity.mismatches,
    },
  };
}

function replayExactMatch<TApi extends Api>(
  context: NativeReplayContext<TApi>,
  latest: LatestCompactionReplay,
  replayMatch: ReplayMatch,
): NativeReplayPayloadRewriteResult {
  const { args, freshPreamble, compactedWindow } = context;
  const contextPostCompactionTailMessages = collectReplayMessages(latest.postCompactionEntries);
  const freshPreambleCount = freshPreamble.leadingInput.length;
  const compactionSummaryCount = serializeCompactionSummary(
    context,
    latest.compactionSummaryMessage,
  ).length;
  const keptStart = freshPreambleCount + compactionSummaryCount;
  const actualCompactionSummary = cloneResponsesInputSlice(
    args.payload.input.slice(freshPreambleCount, keptStart),
  );
  const actualPreCompactionKeptWindow = cloneResponsesInputSlice(
    args.payload.input.slice(keptStart, keptStart + replayMatch.preCompactionKept.input.length),
  );
  const contextPostCompactionTail = [
    ...serializeMessagesToResponsesInput(
      args.model,
      contextPostCompactionTailMessages,
      args.serializationOptions,
    ),
    ...replayMatch.extraPostCompactionTail,
  ];
  if (!actualCompactionSummary || !actualPreCompactionKeptWindow) {
    return replayFailure("expected-pi-replay-mismatch");
  }

  const replayInput = (): BoundaryValue[] => [
    ...freshPreamble.leadingInput,
    ...compactedWindow,
    ...contextPostCompactionTail,
    ...freshPreamble.trailingInput,
  ];
  return {
    ok: true,
    segments: {
      ...replaySegmentFrame(context),
      compactionSummary: actualCompactionSummary,
      preCompactionKeptWindow: createReplaySlice(
        latest.preCompactionEntries,
        replayMatch.preCompactionKept.messages,
        actualPreCompactionKeptWindow,
      ),
      compactedWindow,
      postCompactionTail: createReplaySlice(
        latest.postCompactionEntries,
        contextPostCompactionTailMessages,
        contextPostCompactionTail,
      ),
      originalPiReplayInput: replayMatch.originalPiReplayInput,
      replayInput: replayInput(),
    },
    rewrittenPayload: rewrittenReplayPayload(context, replayInput()),
  };
}

export function buildNativeReplaySegments<TApi extends Api>(args: {
  model: Model<TApi>;
  payload: ResponsesCompatibleRequestPayload;
  branchEntries: readonly SessionEntry[];
  compactionEntry: NativeCompactionEntry;
  serializationOptions?: SerializeResponsesMessagesOptions | undefined;
}): NativeReplayPayloadRewriteResult {
  return buildNativeReplaySegmentsInternal(args);
}

export function rewriteResponsesPayloadWithNativeReplay<TApi extends Api>(args: {
  model: Model<TApi>;
  payload: ResponsesCompatibleRequestPayload;
  branchEntries: readonly SessionEntry[];
  compactionEntry: NativeCompactionEntry;
  serializationOptions?: SerializeResponsesMessagesOptions | undefined;
}): NativeReplayPayloadRewriteResult {
  return buildNativeReplaySegmentsInternal(args);
}
