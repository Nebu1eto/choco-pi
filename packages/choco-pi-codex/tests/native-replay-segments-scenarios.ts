import { isBoundaryArray, type BoundaryValue } from "@choco-pi/code-mode/runtime-values";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { buildSessionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import type { ResponsesCompatibleRequestPayload } from "../src/adapter/compaction/compaction-runtime.ts";
import { serializeMessagesToResponsesInput } from "../src/adapter/compaction/serializer.ts";
import {
  createNativeCompactionDetails,
  isNativeCompactionEntry,
  NATIVE_COMPACTION_SHIM_SUMMARY,
  type NativeCompactionEntry,
} from "../src/adapter/compaction/types.ts";
import { buildNativeReplaySegments } from "../src/adapter/replay/native-replay-segments.ts";
import {
  collectReplayMessages,
  createCompactionSummaryAgentMessage,
} from "../src/adapter/replay/native-replay-matching.ts";

export interface ReplayScenario {
  readonly name: string;
  readonly run: () => ReturnType<typeof buildNativeReplaySegments>;
}

const model: Model<Api> = {
  id: "gpt-5.6-sol",
  name: "GPT-5.6 Sol",
  api: "openai-responses",
  provider: "fixture-replay",
  baseUrl: "https://replay.invalid/v1",
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 8_192,
};

const DEVELOPER_PREAMBLE = { role: "developer", content: "Fresh developer rules." };
const TRAILING_PREAMBLE = { role: "system", content: "Trailing system note." };
const OPAQUE_WINDOW = [{ type: "compaction", id: "cmp-0", encrypted_content: "sealed" }];

interface ReplaySession {
  readonly manager: SessionManager;
  readonly compactionEntry: NativeCompactionEntry;
}

function assistant(text: string, timestamp: number): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-responses",
    provider: model.provider,
    model: model.id,
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp,
  };
}

function appendTurn(manager: SessionManager, user: string, reply: string, timestamp: number): void {
  manager.appendMessage({ role: "user", content: user, timestamp });
  manager.appendMessage(assistant(reply, timestamp + 1));
}

function appendNativeCompaction(
  manager: SessionManager,
  firstKeptEntryId: string,
  compactedWindow: BoundaryValue[],
): void {
  const details = createNativeCompactionDetails({
    provider: model.provider,
    api: model.api,
    model: model.id,
    baseUrl: model.baseUrl,
    compactedWindow: [],
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  manager.appendCompaction(NATIVE_COMPACTION_SHIM_SUMMARY, firstKeptEntryId, 50_000, {
    ...details,
    compactedWindow,
  });
}

function latestCompaction(manager: SessionManager, index: number): NativeCompactionEntry {
  const entry = manager.getBranch().filter((candidate) => candidate.type === "compaction")[index];
  if (!isNativeCompactionEntry(entry)) throw new Error("fixture compaction entry is not native");
  return entry;
}

function compactedSession(): ReplaySession {
  const manager = SessionManager.inMemory("/project");
  appendTurn(manager, "Earliest request.", "Earliest reply.", 1);
  appendTurn(manager, "Kept request.", "Kept reply.", 3);
  const keptEntryId = manager.getBranch().at(-2)?.id ?? "missing";
  appendNativeCompaction(manager, keptEntryId, OPAQUE_WINDOW);
  appendTurn(manager, "After compaction.", "Reply after compaction.", 5);
  return { manager, compactionEntry: latestCompaction(manager, 0) };
}

function piReplayInput(manager: SessionManager): BoundaryValue[] {
  return serializeMessagesToResponsesInput(
    model,
    buildSessionContext(manager.getBranch()).messages,
  );
}

function segmentedReplayInput(session: ReplaySession): BoundaryValue[] {
  const branch = session.manager.getBranch();
  const { id, firstKeptEntryId } = session.compactionEntry;
  const boundary = branch.findIndex((entry) => entry.id === id);
  const firstKept = branch.findIndex((entry) => entry.id === firstKeptEntryId);
  const summary = createCompactionSummaryAgentMessage(session.compactionEntry);
  return [
    ...serializeMessagesToResponsesInput(model, [summary]),
    ...serializeMessagesToResponsesInput(
      model,
      collectReplayMessages(branch.slice(firstKept, boundary)),
    ),
    ...serializeMessagesToResponsesInput(model, collectReplayMessages(branch.slice(boundary + 1))),
  ];
}

function payloadWith(
  input: BoundaryValue[],
  instructions: BoundaryValue = "Base instructions.",
): ResponsesCompatibleRequestPayload {
  return { model: model.id, instructions, input };
}

function wrapped(input: BoundaryValue[]): BoundaryValue[] {
  return [DEVELOPER_PREAMBLE, ...input, TRAILING_PREAMBLE];
}

function snapshot(
  session: ReplaySession,
  payload: ResponsesCompatibleRequestPayload,
): ReturnType<typeof buildNativeReplaySegments> {
  return buildNativeReplaySegments({
    model,
    payload,
    branchEntries: session.manager.getBranch(),
    compactionEntry: session.compactionEntry,
  });
}

function editedText(input: BoundaryValue[], from: string, to: string): BoundaryValue[] {
  const edited: unknown = JSON.parse(JSON.stringify(input).replace(from, to));
  if (!isBoundaryArray(edited)) throw new Error("edited replay input is not a list");
  return [...edited];
}

function withNewerCompaction(session: ReplaySession): ReplaySession {
  const keptEntryId = session.manager.getBranch().at(-2)?.id ?? "missing";
  appendNativeCompaction(session.manager, keptEntryId, OPAQUE_WINDOW);
  appendTurn(session.manager, "After the second compaction.", "Second reply.", 7);
  return session;
}

export const replayScenarios: readonly ReplayScenario[] = [
  {
    name: "segment-exact Pi replay",
    run: () => {
      const session = compactedSession();
      return snapshot(session, payloadWith(wrapped(segmentedReplayInput(session))));
    },
  },
  {
    name: "segment-exact Pi replay with an extra trailing turn",
    run: () => {
      const session = compactedSession();
      const extra = { role: "user", content: [{ type: "input_text", text: "Queued steer." }] };
      return snapshot(session, payloadWith(wrapped([...segmentedReplayInput(session), extra])));
    },
  },
  {
    name: "segment-exact Pi replay without a preamble",
    run: () => {
      const session = compactedSession();
      return snapshot(session, payloadWith(segmentedReplayInput(session), undefined));
    },
  },
  {
    name: "exact Pi replay",
    run: () => {
      const session = compactedSession();
      return snapshot(session, payloadWith(wrapped(piReplayInput(session.manager))));
    },
  },
  {
    name: "Pi replay with an extra trailing turn",
    run: () => {
      const session = compactedSession();
      const extra = { role: "user", content: [{ type: "input_text", text: "Queued steer." }] };
      return snapshot(session, payloadWith(wrapped([...piReplayInput(session.manager), extra])));
    },
  },
  {
    name: "edited kept turn replays leniently",
    run: () => {
      const session = compactedSession();
      const input = editedText(piReplayInput(session.manager), "Kept request.", "Edited request.");
      return snapshot(session, payloadWith(wrapped(input)));
    },
  },
  {
    name: "unreplayable payload reports parity",
    run: () => {
      const session = compactedSession();
      const input = editedText(piReplayInput(session.manager), "Kept request.", "Edited request.");
      return snapshot(session, payloadWith(wrapped([...input, "loose"])));
    },
  },
  {
    name: "newer compaction replays leniently",
    run: () => {
      const session = withNewerCompaction(compactedSession());
      return snapshot(session, payloadWith(wrapped(piReplayInput(session.manager))));
    },
  },
  {
    name: "newer compaction with an unreplayable payload",
    run: () => {
      const session = withNewerCompaction(compactedSession());
      const input = [...piReplayInput(session.manager), "loose"];
      return snapshot(session, payloadWith(wrapped(input)));
    },
  },
  {
    name: "compaction outside the branch",
    run: () => {
      const session = compactedSession();
      const other = compactedSession();
      return snapshot(
        { manager: session.manager, compactionEntry: other.compactionEntry },
        payloadWith(piReplayInput(session.manager)),
      );
    },
  },
  {
    name: "first kept entry after the boundary",
    run: () => {
      const session = compactedSession();
      const compactionEntry = { ...session.compactionEntry, firstKeptEntryId: "missing-entry" };
      return snapshot({ ...session, compactionEntry }, payloadWith(piReplayInput(session.manager)));
    },
  },
  {
    name: "non-string instructions",
    run: () => {
      const session = compactedSession();
      return snapshot(session, payloadWith(piReplayInput(session.manager), 42));
    },
  },
  {
    name: "compacted window with a non-record item",
    run: () => {
      const session = compactedSession();
      const original = session.compactionEntry.details;
      if (!original) throw new Error("fixture compaction entry has no details");
      const details = { ...original, compactedWindow: ["not a record"] };
      const compactionEntry = { ...session.compactionEntry, details };
      return snapshot({ ...session, compactionEntry }, payloadWith(piReplayInput(session.manager)));
    },
  },
];
