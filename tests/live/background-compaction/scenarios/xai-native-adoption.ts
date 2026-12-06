import type { Api, Model } from "@earendil-works/pi-ai";
import { obj, str } from "@earendil-works/pi-schema";

import { matches } from "../schema-check.ts";

import { OPAQUE_HISTORY_KEY } from "../../../../packages/choco-pi-compaction/src/anthropic/mode.ts";
import {
  countCompactionItems,
  isCompactionWireItem,
} from "../../../../packages/choco-pi-compaction/src/xai/capture.ts";
import {
  isXaiDetails,
  placeholderSummary,
  type XaiDetails,
} from "../../../../packages/choco-pi-compaction/src/xai/details.ts";
import { XAI_COMPACTION_MODE_KEY } from "../../../../packages/choco-pi-compaction/src/xai/mode.ts";
import type { EvidenceRecord } from "../artifacts.ts";
import type { CheckEvidence, Observation } from "../checks.ts";
import type { XaiWireRequest } from "../host-state.ts";
import { XAI_GROK_MIRROR, XAI_HARNESS_ITEM } from "../xai-offline.ts";
import { replyPrompt } from "./prompts.ts";
import { evidence, type Host, type Scenario } from "./types.ts";
import { awaitPreparation, requestPreparation } from "./workload.ts";

const CAPTURE_REQUEST = "HARNESS-XAI-NATIVE-A";
const BOUNDARY_REQUEST = "HARNESS-XAI-NATIVE-BOUNDARY";
const TAIL_REQUEST = "HARNESS-XAI-NATIVE-TAIL";
const XAI_NOTICE = "xAI server-side compaction";
const GUARD_NOTICE = "compaction cancelled";

const NoticeSchema = obj({ message: str() }, { open: true });

const AdoptionSignalSchema = obj(
  { backendId: str(), committedEntryId: str(), route: str() },
  { open: true },
);

interface Checkpoint {
  readonly id: string;
  readonly summary: string;
  readonly details: XaiDetails | undefined;
}

function checkpoints(host: Host): Checkpoint[] {
  return host.manager.getBranch().flatMap((entry) => {
    if (entry.type !== "compaction") return [];
    const details: unknown = entry.details;
    return [
      {
        id: entry.id,
        summary: entry.summary,
        details: isXaiDetails(details) ? details : undefined,
      },
    ];
  });
}

function notices(host: Host, from: number, text: string): EvidenceRecord[] {
  return host.recorder.records
    .slice(from)
    .filter((record) => record.kind === "ui-notify")
    .filter((record) => matches(NoticeSchema, record.data) && record.data.message.includes(text));
}

function observe<T>(
  description: string,
  actual: T,
  expected: T,
  evidenceRefs: number[],
): Observation {
  return { description, actual, expected, evidenceRefs };
}

function refsOr(host: Host, records: readonly EvidenceRecord[]): number[] {
  return records.length ? records.map((record) => record.sequence) : [host.snapshot()];
}

interface Marks {
  readonly records: number;
  readonly wire: number;
  readonly lane: number;
  readonly checkpoints: number;
}

function mark(host: Host): Marks {
  return {
    records: host.recorder.records.length,
    wire: host.xaiWire.length,
    lane: host.xaiLane.length,
    checkpoints: checkpoints(host).length,
  };
}

function firstReplayAfter(host: Host, from: number): XaiWireRequest | undefined {
  return host.xaiWire.slice(from).find((item) => !item.summary);
}

async function prompt(host: Host, marker: string, ack: string): Promise<void> {
  try {
    await host.session.prompt(replyPrompt(host, marker, ack));
  } catch (error) {
    host.recorder.record("prompt-error", {
      marker,
      name: error instanceof Error ? error.name : "Unknown",
      message: error instanceof Error ? error.message : "Unexpected prompt failure",
    });
  }
}

function adoptionSignals(host: Host, from: Marks) {
  return host.recorder.records
    .slice(from.records)
    .filter((record) => record.kind === "background-adoption-signal")
    .flatMap((record) => (matches(AdoptionSignalSchema, record.data) ? [record.data] : []));
}

function laneRequestObservations(
  host: Host,
  from: Marks,
  boundary: Marks,
  to: Marks,
  ref: number,
): Observation[] {
  const laneRequests = host.xaiLane.slice(from.lane);
  return [
    observe(
      "Preparation performs one background /responses/compact for the subject model",
      laneRequests.map((request) => request.model),
      [XAI_GROK_MIRROR.id],
      [ref],
    ),
    observe(
      "The session kept serving turns around the background preparation",
      [boundary.wire > from.wire, to.wire > boundary.wire],
      [true, true],
      [ref],
    ),
  ];
}

function checkpointObservations(added: readonly Checkpoint[], ref: number): Observation[] {
  return [
    observe("The branch commits one compaction entry", added.length, 1, [ref]),
    observe(
      "The entry carries xAI details with the lane-compacted item",
      added.map(
        (item) =>
          item.details?.item.encrypted_content === XAI_HARNESS_ITEM.encrypted_content &&
          item.details.scope.model === XAI_GROK_MIRROR.id,
      ),
      added.map(() => true),
      [ref],
    ),
    observe(
      "The entry summary is the neutral placeholder (no local summary)",
      added.map(
        (item) =>
          item.details !== undefined &&
          item.summary === placeholderSummary(item.details.wire.compactedItems),
      ),
      added.map(() => true),
      [ref],
    ),
  ];
}

function replayObservations(
  replay: XaiWireRequest | undefined,
  added: readonly Checkpoint[],
  ref: number,
): Observation[] {
  if (replay === undefined) {
    return [observe("A foreground request after the commit replays the item", false, true, [ref])];
  }
  return [
    observe("One compaction item on the next request", countCompactionItems(replay.body.input), 1, [
      ref,
    ]),
    observe(
      "input[0] is the persisted compaction item, exactly",
      replay.body.input[0] !== undefined &&
        isCompactionWireItem(replay.body.input[0]) &&
        JSON.stringify(replay.body.input[0]) === JSON.stringify(added[0]?.details?.item),
      true,
      [ref],
    ),
    observe("The replayed request is accepted", replay.status, 200, [ref]),
  ];
}

function adoptionObservations(
  adoptions: ReturnType<typeof adoptionSignals>,
  added: readonly Checkpoint[],
  ref: number,
): Observation[] {
  return [
    observe(
      "The adoption signal records the xai-native backend",
      adoptions.map((signal) => signal.backendId),
      ["xai-native"],
      [ref],
    ),
    observe(
      "The adopted candidate committed the checkpoint entry",
      adoptions.map((signal) => signal.committedEntryId),
      added.map((item) => item.id),
      [ref],
    ),
  ];
}

async function run(host: Host): Promise<CheckEvidence> {
  const from = mark(host);
  await prompt(host, CAPTURE_REQUEST, "HARNESS-XAI-NATIVE-ACK-A");
  host.recorder.record("xai-native-captures", { captured: host.xaiCaptures().length });
  const handle = await requestPreparation(host, undefined, "xai-native");
  const prepared = handle ? await awaitPreparation(host, handle) : false;
  host.recorder.record("xai-native-preparation", { prepared });
  await prompt(host, BOUNDARY_REQUEST, "HARNESS-XAI-NATIVE-ACK-BOUNDARY");
  const boundary = mark(host);
  await prompt(host, TAIL_REQUEST, "HARNESS-XAI-NATIVE-ACK-TAIL");
  const to = mark(host);

  const result = evidence(host);
  result.knownSecrets = [...(result.knownSecrets ?? []), XAI_HARNESS_ITEM.encrypted_content];

  const added = checkpoints(host).slice(from.checkpoints);
  const replay = firstReplayAfter(host, boundary.wire);
  const ref = host.snapshot();
  const fallbacks = [
    ...notices(host, from.records, XAI_NOTICE),
    ...notices(host, from.records, GUARD_NOTICE),
  ];
  const summaryRequests = host.xaiWire.slice(from.wire).filter((item) => item.summary).length;

  result.observations["lane-request"] = laneRequestObservations(host, from, boundary, to, ref);
  result.observations["committed-checkpoint"] = checkpointObservations(added, ref);
  result.observations.replay = replayObservations(replay, added, ref);
  result.observations["no-local-fallback"] = [
    observe("No xAI fallback or guard notice", fallbacks.length, 0, refsOr(host, fallbacks)),
    observe("No local summarizer request", summaryRequests, 0, [ref]),
  ];
  result.observations["adoption-signal"] = adoptionObservations(
    adoptionSignals(host, from),
    added,
    ref,
  );
  return result;
}

const OFFLINE_MODELS: ReadonlyMap<string, Model<Api>> = new Map([
  ["grok-4.7-mirror", XAI_GROK_MIRROR],
]);

export const scenario: Scenario = {
  name: "xai-native-adoption",
  description:
    "Background on, xAI server-side: turns continue while the coordinator prepares, the ready candidate is adopted and the item replays",
  settings: { enabled: true, xaiNative: true },
  agentSettings: { [XAI_COMPACTION_MODE_KEY]: "server-side", [OPAQUE_HISTORY_KEY]: "preserve" },
  xaiForeground: true,
  offlineModels: OFFLINE_MODELS,
  seedBytes: 20_000,
  keepRecentTokens: 3_000,
  checks: [
    "lane-request",
    "committed-checkpoint",
    "replay",
    "no-local-fallback",
    "adoption-signal",
  ],
  markers: [CAPTURE_REQUEST, BOUNDARY_REQUEST, TAIL_REQUEST],
  execute: run,
};
