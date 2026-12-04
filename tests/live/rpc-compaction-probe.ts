import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { type FileHandle, mkdir, mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  arr,
  bool,
  lit,
  nullable,
  num,
  obj,
  oneOf,
  opt,
  str,
  unknown,
  type Static,
} from "@earendil-works/pi-schema";
import { matches } from "./background-compaction/schema-check.ts";

import {
  AUTO_COMPACTION_POINT_TOKENS,
  CONTEXT_SOFT_CAP_TOKENS,
} from "../../profile/extensions/lib/agent-preferences.ts";
import { isString, type RuntimeValue } from "../../profile/extensions/lib/runtime-values.ts";
import {
  PI_SDK_REQUIREMENT,
  isSupportedPiVersion,
} from "../../profile/extensions/lib/pi-target.ts";
import {
  type LaneEvent,
  REASONS,
} from "../../packages/choco-pi-compaction/src/background/lane-journal.ts";
import {
  OPAQUE_GUARD_NOTICE,
  OPAQUE_STRATEGIES,
} from "../../packages/choco-pi-compaction/src/opaque-checkpoint.ts";
import { isXaiDetails } from "../../packages/choco-pi-compaction/src/xai/details.ts";
import {
  APPROVED_LIVE_MODELS,
  type Expectation,
  LIVE_EXPECTATIONS,
  rpcProbeExpectationKey,
  RUNAWAY_FACTOR,
} from "./background-compaction/budget.ts";
import {
  credentialNotices,
  type JournalRequirements,
  journalReasons,
  laneRecordData,
  MAX_LANE_RECORDS,
  summarizeJournal,
  validRecords,
} from "./background-compaction/lane-journal-checks.ts";
import {
  buildAgentFiles,
  type Calibration,
  type Cell,
  copyAgentFiles,
  DEFAULT_RESERVE_TOKENS,
  DRY_RUN_CALIBRATION,
  type LaunchSettings,
  nativeLaneFor,
  type NativeLane,
  parseCli,
  planAuto,
  preparerPoints,
  type ProbeBackgroundCompaction,
  type ProbeOptions,
  resolveCells,
  SYSTEM_PROMPT_FIRST_LINE,
  USAGE,
} from "./rpc-compaction-probe-config.ts";

const WireSchema = obj(
  {
    type: str(),
    id: opt(str()),
    command: opt(str()),
    success: opt(bool()),
    error: opt(str()),
    reason: opt(str()),
    aborted: opt(bool()),
    errorMessage: opt(str()),
    method: opt(str()),
    message: opt(unknown()),
    messages: opt(arr(unknown())),
    statusKey: opt(str()),
    statusText: opt(nullable(str())),
    data: opt(unknown()),
    entry: opt(unknown()),
  },
  { open: true },
);
export type WireRecord = Static<typeof WireSchema>;
const AssistantMessageSchema = obj(
  {
    role: lit("assistant"),
    stopReason: opt(str()),
    errorMessage: opt(str()),
    timestamp: opt(num()),
    responseId: opt(str()),
  },
  { open: true },
);
const EntrySchema = obj(
  {
    id: str(),
    type: str(),
    parentId: opt(nullable(str())),
    customType: opt(str()),
    data: opt(unknown()),
  },
  { open: true },
);
type Entry = Static<typeof EntrySchema>;
const EntriesSchema = obj({ entries: arr(unknown()), leafId: nullable(str()) }, { open: true });
const CompactionEntrySchema = obj(
  {
    id: str(),
    type: lit("compaction"),
    summary: str(),
    tokensBefore: opt(num()),
    fromHook: opt(bool()),
    details: opt(unknown()),
  },
  { open: true },
);
export type CompactionEntry = Static<typeof CompactionEntrySchema>;
const CandidateDetailsSchema = obj({ candidateId: str({ minLength: 1 }) }, { open: true });
const BackgroundBlockSchema = obj(
  { background: obj({ mode: str() }, { open: true }) },
  { open: true },
);
const OwnerKeySchema = obj({ ownerKey: str() }, { open: true });
const StrategySchema = obj({ strategy: str() }, { open: true });
const CandidateRecordDataSchema = obj(
  { candidateId: str({ minLength: 1 }), backendId: str({ minLength: 1 }) },
  { open: true },
);
const AnthropicNativeDetailsSchema = obj(
  {
    strategy: lit("anthropic-compaction-on-demand-v1"),
    block: obj(
      {
        type: lit("compaction"),
        content: str({ minLength: 1 }),
        signature: str({ minLength: 1 }),
      },
      { open: true },
    ),
    stopReason: lit("compaction"),
  },
  { open: true },
);
const CodexNativeDetailsSchema = obj(
  {
    strategy: lit("openai-responses-compaction-v2"),
    compactedWindow: arr(unknown(), { minItems: 1 }),
  },
  { open: true },
);
const CodexDisplayDataSchema = obj({ compactionEntryId: str() }, { open: true });
const StateSchema = obj({ isStreaming: bool(), isCompacting: bool() }, { open: true });
const StatsSchema = obj(
  {
    contextUsage: obj(
      {
        tokens: nullable(num()),
        contextWindow: num(),
      },
      { open: true },
    ),
  },
  { open: true },
);
const StatusRowSchema = obj(
  {
    state: str(),
    candidateId: opt(str()),
    backendId: opt(str()),
    reason: opt(str()),
    detail: opt(str()),
    customInstructions: opt(str()),
    committedEntryId: opt(str()),
  },
  { open: true },
);
type StatusRow = Static<typeof StatusRowSchema>;
const NullableNumber = nullable(num());
const NullableString = nullable(str());
const ProbeStatusSchema = obj(
  {
    rows: arr(StatusRowSchema),
    captures: arr(obj({ status: num(), mapped: bool(), endpoint: str() }, { open: true })),
    refusals: num(),
    xaiCaptures: arr(obj({ status: num(), mapped: bool(), endpoint: str() }, { open: true })),
    window: NullableNumber,
    nativeWindow: NullableNumber,
    cap: NullableNumber,
    compactAt: NullableNumber,
    captureSystemHead: NullableString,
    requestSystemHead: NullableString,
    codexSends: arr(
      obj(
        {
          seq: num(),
          model: NullableString,
          prewarm: bool(),
          previousResponseId: bool(),
          compactionItems: num(),
          itemDigests: arr(str()),
        },
        { open: true },
      ),
    ),
  },
  { open: true },
);
export type CodexSend = ProbeStatus["codexSends"][number];
type ProbeStatus = Static<typeof ProbeStatusSchema>;
type Sidecar = ProbeBackgroundCompaction;

type Command = {
  id?: string;
  type: string;
  message?: string;
  customInstructions?: string;
  cancelled?: boolean;
  provider?: string;
  modelId?: string;
  sessionPath?: string;
};
const UsageMessageSchema = obj(
  {
    role: lit("assistant"),
    usage: obj(
      {
        input: num(),
        output: num(),
        cacheRead: num(),
        cacheWrite: num(),
      },
      { open: true },
    ),
  },
  { open: true },
);
type UsageMessage = Static<typeof UsageMessageSchema>;
const SessionFileSchema = obj({ sessionFile: str({ minLength: 1 }) }, { open: true });
const SwitchResultSchema = obj({ cancelled: bool() }, { open: true });

const EncryptedItemSchema = obj(
  {
    type: oneOf(["compaction", "compaction_summary"]),
    encrypted_content: str({ minLength: 1 }),
  },
  { open: true },
);
const CompactedWindowSchema = obj({ compactedWindow: arr(unknown()) }, { open: true });

export function checkpointDigests(entry: CompactionEntry): string[] {
  const { details } = entry;
  if (!matches(CompactedWindowSchema, details)) return [];
  return details.compactedWindow.flatMap((item) =>
    matches(EncryptedItemSchema, item)
      ? [createHash("sha256").update(item.encrypted_content).digest("hex")]
      : [],
  );
}

export interface FrozenCheckpoint {
  readonly entryId: string;
  readonly digests: readonly string[];
}

export interface ModelSwitchEvidence {
  readonly variant: "foreground" | "background";
  readonly frozen: FrozenCheckpoint;
  readonly frame: CodexSend | undefined;
  readonly latestAfterSwitch: string | null;
  readonly laneData: readonly unknown[];
  readonly switchedAway: boolean;
  readonly switchedBack: boolean;
  readonly switchedTurnErrors: number;
  readonly backTurnErrors: number;
}

export interface ModelSwitchVerdict {
  readonly verdict: "pass" | "fail";
  readonly failures: string[];
  readonly frameCarriesCheckpointItem: boolean;
  readonly replayFallbackRecords: number;
  readonly otherReplayCheckpoints: string[];
  readonly journalRecords: string[];
  readonly journalProblems: string[];
}

function switchTurnFailures(evidence: ModelSwitchEvidence, journalRecords: readonly string[]) {
  const failures: string[] = [];
  if (!evidence.switchedAway) failures.push("set_model to the switch target failed");
  if (!evidence.switchedBack) failures.push("set_model back to the subject failed");
  if (evidence.switchedTurnErrors > 0) failures.push("switched turn errored");
  if (evidence.backTurnErrors > 0) failures.push("back turn errored");
  if (journalRecords.some((item) => item.startsWith("refuse:")))
    failures.push("lane journal records a refusal");
  return failures;
}

function backgroundCheckpointFailures(
  evidence: ModelSwitchEvidence,
  replay: { frameCarriesCheckpointItem: boolean; fallbackRecords: number; others: string[] },
): string[] {
  const { frozen, frame } = evidence;
  const failures: string[] = [];
  if (frozen.digests.length === 0)
    failures.push(`checkpoint ${frozen.entryId} has no encrypted items`);
  if (frame === undefined) failures.push("no frame for the switch target");
  else if (!replay.frameCarriesCheckpointItem)
    failures.push(`first target frame lacks an encrypted item of ${frozen.entryId}`);
  if (replay.fallbackRecords === 0)
    failures.push(`no replay fallback record names checkpoint ${frozen.entryId}`);
  for (const other of replay.others)
    failures.push(`replay fallback record names checkpoint ${other}, not ${frozen.entryId}`);
  if (evidence.latestAfterSwitch !== frozen.entryId)
    failures.push(
      `checkpoint ${evidence.latestAfterSwitch ?? "none"} replaced ${frozen.entryId} during the switched turn`,
    );
  return failures;
}

export function modelSwitchVerdict(evidence: ModelSwitchEvidence): ModelSwitchVerdict {
  const { frozen, frame } = evidence;
  const background = evidence.variant === "background";
  const replay = validRecords(evidence.laneData).filter(
    (item) =>
      item.provider === "codex" &&
      item.route === "replay" &&
      item.event === "fallback" &&
      item.from === "codex-native-v2" &&
      item.to === "codex-foreground" &&
      item.reason === REASONS.incompatible &&
      item.detail === "model",
  );
  const replayFallbackRecords = replay.filter(
    (item) => item.checkpointEntryId === frozen.entryId,
  ).length;
  const otherReplayCheckpoints = replay
    .filter((item) => item.checkpointEntryId !== frozen.entryId)
    .map((item) => item.checkpointEntryId ?? "none");
  const frameCarriesCheckpointItem =
    frame !== undefined &&
    frozen.digests.length > 0 &&
    frozen.digests.every((item) => frame.itemDigests.includes(item));
  const journalProblems = journalReasons(
    evidence.laneData,
    background ? { events: ["fallback"] } : {},
  );
  const journalRecords = summarizeJournal(evidence.laneData).records;
  const failures = [...switchTurnFailures(evidence, journalRecords), ...journalProblems];
  if (background) {
    failures.push(
      ...backgroundCheckpointFailures(evidence, {
        frameCarriesCheckpointItem,
        fallbackRecords: replayFallbackRecords,
        others: otherReplayCheckpoints,
      }),
    );
  }
  return {
    verdict: failures.length === 0 ? "pass" : "fail",
    failures,
    frameCarriesCheckpointItem,
    replayFallbackRecords,
    otherReplayCheckpoints,
    journalRecords,
    journalProblems,
  };
}

export function abortedCompactions(records: readonly WireRecord[]): number {
  return records.filter((value) => value.type === "compaction_end" && value.aborted === true)
    .length;
}

export interface JournalVerdict {
  readonly verdict: "pass" | "fail";
  readonly problems: string[];
  readonly records: string[];
}

export function autoJournalVerdict(
  records: readonly WireRecord[],
  observedFallback: boolean,
  laneData: readonly unknown[],
): JournalVerdict {
  const events: LaneEvent[] = [
    ...(observedFallback ? (["fallback"] as const) : []),
    ...Array.from({ length: abortedCompactions(records) }, () => "cancel" as const),
  ];
  const problems = journalReasons(laneData, { events });
  return {
    verdict: problems.length === 0 ? "pass" : "fail",
    problems,
    records: summarizeJournal(laneData).records,
  };
}

const checkout = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
interface RunState {
  readonly options: ProbeOptions;
  readonly cells: ReturnType<typeof resolveCells>;
}
interface LiveState {
  readonly launcher: string;
  readonly capture: string;
  readonly scratch: string;
  readonly evidence: FileHandle;
}
let runState: RunState | undefined;
let liveState: LiveState | undefined;
function run(): RunState {
  assert.ok(runState !== undefined, "probe state read before main()");
  return runState;
}
function live(): LiveState {
  assert.ok(liveState !== undefined, "live probe state read before main()");
  return liveState;
}
function opts(): ProbeOptions {
  return run().options;
}
const STATUS_PREFIX = "PROBE-STATUS ";
const CODEX_SWITCH_TARGET = "openai-codex/gpt-6-sol";
function noSwitchModel(): string {
  return `captures-cleared-before-compact needs a second approved ${opts().provider} model and none is approved: pass --switch-model <approved ${opts().provider} model> (add it to APPROVED_LIVE_MODELS, or to SWITCH_ONLY_LIVE_MODELS in tests/live/background-compaction/budget.ts once the user approves it)`;
}

function writeLine(line: string): void {
  process.stdout.write(`${line}\n`);
}

function writeDryRunHeader(): void {
  writeLine(`model ${opts().model} logic ${opts().logic} (approved)`);
  writeLine(
    `contextSoftCap ${opts().softCap} (${CONTEXT_SOFT_CAP_TOKENS[opts().softCap]}), autoCompactionPoint ${opts().compactionPoint} (${AUTO_COMPACTION_POINT_TOKENS[opts().compactionPoint]})`,
  );
  writeLine(
    `text lane ${opts().text ? "on" : "off"}; switch model ${opts().switchModel ?? "none"}; runaway stop ${RUNAWAY_FACTOR}x the cell's LIVE_EXPECTATIONS row`,
  );
  writeLine("stop: the first cell with a failed case ends the run; later cells are not run");
  if (opts().switchModel === undefined && laneFor()?.needsCapture === true)
    writeLine(`warning: ${noSwitchModel()}`);
}

function cellAgentFiles(cell: Cell, reserveTokens: number, sidecarReserveTokens: number) {
  return buildAgentFiles(
    opts(),
    { background: cell.background, reserveTokens, sidecarReserveTokens },
    join(opts().source, "choco-pi-codex.json"),
  );
}

async function writeDryRunSettings(cell: Cell): Promise<void> {
  const reserve =
    cell.point === "manual"
      ? `${DEFAULT_RESERVE_TOKENS}`
      : "calibrated: window - plannedPoint - 8000 (planAuto)";
  const files = await cellAgentFiles(cell, DEFAULT_RESERVE_TOKENS, 0);
  writeLine(`  compaction.reserveTokens: ${reserve}`);
  writeLine(`  settings.json overrides: ${JSON.stringify(files.settingsOverrides)}`);
  writeLine(
    `  settings.json chocoPi.backgroundCompaction: ${JSON.stringify(files.backgroundCompaction)}`,
  );
  writeLine(
    `  settings.json chocoPi.codex compaction: ${JSON.stringify(files.codex.compaction ?? null)}`,
  );
  writeLine(
    `  SYSTEM.md: first line ${JSON.stringify(files.systemPrompt.split("\n")[0])}, ${Buffer.byteLength(files.systemPrompt)} bytes, source ${files.systemPromptSource}`,
  );
}

function writeDryRunCases(cell: Cell): void {
  if (cell.point === "manual")
    writeLine(
      "  cases: RPC compact (plain), RPC compact (instructions), each + one follow-up prompt",
    );
  else
    writeLine("  cases: calibrate, seed, prompt until the cap point fires, one follow-up prompt");
  if (backgroundSwitchApplies(cell))
    writeLine(
      `  model-switch-replay: background Codex checkpoint (details.background.providerScope), then one ${CODEX_SWITCH_TARGET} turn: fallback/incompatible/model replay record, encrypted item on the frame, no refusal`,
    );
  writeLine(`  case names: ${caseNames(cell).join(", ")}`);
}

async function writeDryRunAutoPoints(cell: Cell): Promise<void> {
  const plan = planAuto(opts(), DRY_RUN_CALIBRATION);
  const files = await cellAgentFiles(cell, plan.reserveTokens, plan.sidecarReserveTokens);
  const sidecar = files.backgroundCompaction;
  const points = preparerPoints(plan.window, sidecar.reserveTokens, sidecar.prepareAt);
  writeLine(
    `  points (example calibration ${JSON.stringify(DRY_RUN_CALIBRATION)}): window ${plan.window}, backgroundTrigger ${points.backgroundTrigger}, preparePoint ${points.preparePoint}, prepareAt ${sidecar.prepareAt}, capPoint ${plan.capPoint ?? `none (host threshold ${plan.hostThreshold})`}, hostThreshold ${plan.hostThreshold}`,
  );
  writeLine(
    cell.background
      ? `  pass: new threshold candidate adopted (details.candidateId), no compact RPC, tokensBefore >= preparePoint ${points.preparePoint}; the cap point need not be crossed`
      : `  pass: compaction_start/end:${plan.capApplies ? "manual" : "threshold"}, no compact RPC, tokensBefore >= capPoint ${plan.capPoint ?? plan.hostThreshold}`,
  );
}

function writeDryRunExpectation(cell: Cell): void {
  const expected =
    cell.point === "manual" ? caseLane(cell) : { lane: laneFor(), background: cell.background };
  const backend = expected.background ? (expected.lane?.backendId ?? "text") : "none (foreground)";
  writeLine(
    `  expect ${cell.point}: backend ${backend}, strategy ${expected.lane?.strategy ?? "local-reconciled"}; journal < ${MAX_LANE_RECORDS} records, one per observed fallback/cancel`,
  );
}

async function writeDryRunCell(cell: Cell): Promise<void> {
  const unprovable = unprovableReason(cell);
  const key = rpcProbeExpectationKey(opts().model, cell.point);
  writeLine(`\ncell ${cell.key}${unprovable === undefined ? "" : ` (unprovable: ${unprovable})`}`);
  writeLine(`  budget row: ${key ?? "none (no runaway stop)"}`);
  await writeDryRunSettings(cell);
  writeDryRunCases(cell);
  if (cell.point === "auto") await writeDryRunAutoPoints(cell);
  writeDryRunExpectation(cell);
}

async function dryRun(): Promise<void> {
  writeDryRunHeader();
  for (const cell of run().cells) await writeDryRunCell(cell);
}

const runFile = promisify(execFile);
type DetailValue = string | number | boolean | null | readonly string[];
type Detail = { readonly [key: string]: DetailValue };
function redact<T>(key: string, value: T): T | string {
  return key === "signature" && isString(value) ? `<redacted:${value.length}>` : value;
}
let logQueue: Promise<void> = Promise.resolve();
type LogRecord = Readonly<Record<string, RuntimeValue>>;
function log(record: LogRecord): void {
  const line = `${JSON.stringify({ at: Date.now(), ...record }, redact)}\n`;
  logQueue = logQueue.then(async () => {
    await live().evidence.write(line);
  });
}

interface Session {
  readonly label: string;
  readonly dir: string;
  readonly records: WireRecord[];
  readonly sidecar: Sidecar;
  command(type: string, extra?: Partial<Command>): Promise<WireRecord>;
  waitFor(predicate: (value: WireRecord) => boolean, since: number): Promise<WireRecord>;
  close(): Promise<void>;
}

const CODEX_SENDS_KEY = "choco-pi.rpc-probe.codex-sends";

const PROBE_CAPTURE_HELPERS = `const HEAD_CHARS = 80;
const SEND_LIMIT = 16;
type Sent = { seq: number; model: string | null; prewarm: boolean; previousResponseId: boolean; digests: string[] };
function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
/** Digests of the encrypted compaction items in a Responses input list. */
function encryptedDigests(items: unknown): string[] {
  if (!Array.isArray(items)) return [];
  const found: string[] = [];
  for (const item of items) {
    if (typeof item !== "object" || item === null || !("type" in item) || !("encrypted_content" in item)) continue;
    if (item.type !== "compaction" && item.type !== "compaction_summary") continue;
    if (typeof item.encrypted_content === "string" && item.encrypted_content !== "") found.push(digest(item.encrypted_content));
  }
  return found;
}
function codexSends(): Sent[] {
  const key = Symbol.for(${JSON.stringify(CODEX_SENDS_KEY)});
  const existing: unknown = Object.getOwnPropertyDescriptor(globalThis, key)?.value;
  if (Array.isArray(existing)) return existing;
  const sends: Sent[] = [];
  Object.defineProperty(globalThis, key, { value: sends, configurable: true });
  const Socket = globalThis.WebSocket;
  if (typeof Socket === "function") {
    const send = Socket.prototype.send;
    let seq = 0;
    Socket.prototype.send = function (data: Parameters<typeof send>[0]) {
      if (typeof data === "string" && data.startsWith('{"type":"response.create"')) {
        try {
          const frame: unknown = JSON.parse(data);
          if (typeof frame === "object" && frame !== null) {
            const model = "model" in frame && typeof frame.model === "string" ? frame.model : null;
            sends.push({
              seq: ++seq,
              model,
              prewarm: "generate" in frame && frame.generate === false,
              previousResponseId: "previous_response_id" in frame && Boolean(frame.previous_response_id),
              digests: encryptedDigests("input" in frame ? frame.input : undefined),
            });
            if (sends.length > SEND_LIMIT) sends.shift();
          }
        } catch {
          // Observation only: never affect the transport.
        }
      }
      return send.call(this, data);
    };
  }
  return sends;
}
/** First characters of system[0].text (or a string system); never headers or auth. */
function systemHead(body: unknown): string | null {
  if (typeof body !== "object" || body === null || !("system" in body)) return null;
  const system: unknown = body.system;
  if (typeof system === "string") return system.slice(0, HEAD_CHARS);
  if (!Array.isArray(system)) return null;
  const first: unknown = system[0];
  if (typeof first !== "object" || first === null || !("text" in first)) return null;
  return typeof first.text === "string" ? first.text.slice(0, HEAD_CHARS) : null;
}
let requestSystemHead: string | null = null;
`;

const PROBE_EXTENSION_BODY = `export default function (pi: ExtensionAPI) {
  const sends = codexSends();
  pi.on("before_provider_request", (event) => {
    const head = systemHead(event.payload);
    if (head !== null) requestSystemHead = head;
    return undefined;
  });
  pi.registerCommand("probe-compaction-status", {
    description: "Probe: coordinator status, Anthropic captures and the context cap policy",
    handler: async (_args, ctx) => {
      const rows = [...getRegistry().coordinators.values()].map((coordinator) => coordinator.status());
      const sessionId = ctx.sessionManager.getSessionId();
      const all = capturesFor(sessionId);
      const captures = all.map((capture) => ({ status: capture.status, mapped: capture.mapping !== undefined, endpoint: capture.endpoint }));
      const latest = all.at(-1);
      const captureSystemHead = latest === undefined ? null : systemHead(latest.body);
      const refusals = transportRefusals(sessionId).length;
      const xaiCaptures = xaiCapturesFor(sessionId).map((capture) => ({ status: capture.status, mapped: capture.mapping !== undefined, endpoint: capture.endpoint }));
      const model = ctx.model;
      const nativeWindow = model ? (readNativeContextWindow(model) ?? model.contextWindow) : null;
      const policy = model && nativeWindow !== null ? resolvePolicy(model, nativeWindow, SETTINGS) : {};
      const codexFrames = sends.map((sent) => ({
        seq: sent.seq,
        model: sent.model,
        prewarm: sent.prewarm,
        previousResponseId: sent.previousResponseId,
        compactionItems: sent.digests.length,
        itemDigests: sent.digests,
      }));
      ctx.ui.notify(${JSON.stringify(STATUS_PREFIX)} + JSON.stringify({
        rows, captures, refusals, xaiCaptures, codexSends: codexFrames,
        window: model ? model.contextWindow : null,
        nativeWindow,
        cap: policy.cap ?? null,
        compactAt: policy.compactAt ?? null,
        captureSystemHead,
        requestSystemHead,
      }), "info");
    },
  });
}
`;

function probeExtensionSource(hostReserve: number): string {
  const imports = {
    api: join(checkout, "node_modules/@earendil-works/pi-coding-agent/dist/index.js"),
    registry: join(checkout, "packages/choco-pi-compaction/src/background/registry.ts"),
    capture: join(checkout, "packages/choco-pi-compaction/src/anthropic/capture.ts"),
    xaiCapture: join(checkout, "packages/choco-pi-compaction/src/xai/capture.ts"),
    cap: join(checkout, "profile/extensions/model-context-cap.ts"),
    policy: join(checkout, "profile/extensions/lib/context-policy.ts"),
  };
  const settings = {
    softCap: opts().softCap,
    compactionPoint: opts().compactionPoint,
    hostReserve,
  };
  return `import type { ExtensionAPI } from ${JSON.stringify(imports.api)};
import { getRegistry } from ${JSON.stringify(imports.registry)};
import { capturesFor, transportRefusals } from ${JSON.stringify(imports.capture)};
import { xaiCapturesFor } from ${JSON.stringify(imports.xaiCapture)};
import { resolvePolicy } from ${JSON.stringify(imports.cap)};
import { readNativeContextWindow } from ${JSON.stringify(imports.policy)};
import { createHash } from "node:crypto";
const SETTINGS = ${JSON.stringify(settings)};
${PROBE_CAPTURE_HELPERS}${PROBE_EXTENSION_BODY}`;
}

class RunawayError extends Error {
  override name = "RunawayError";
}

const cellUsage = { requests: 0, inputTokens: 0, outputTokens: 0 };
let cellBudget: { readonly key: string; readonly expected: Expectation } | undefined;

function startCellBudget(cell: Cell): void {
  cellUsage.requests = 0;
  cellUsage.inputTokens = 0;
  cellUsage.outputTokens = 0;
  const key = rpcProbeExpectationKey(opts().model, cell.point);
  const expected = key === undefined ? undefined : LIVE_EXPECTATIONS[key];
  cellBudget = key === undefined || expected === undefined ? undefined : { key, expected };
  log({
    label: cell.key,
    budget:
      cellBudget === undefined
        ? "none: no LIVE_EXPECTATIONS row for this model and point; no runaway stop"
        : { key: cellBudget.key, ...cellBudget.expected, runawayFactor: RUNAWAY_FACTOR },
  });
}

function countUsage(message: UsageMessage): RunawayError | undefined {
  const { usage } = message;
  cellUsage.requests += 1;
  cellUsage.inputTokens += usage.input + usage.cacheRead + usage.cacheWrite;
  cellUsage.outputTokens += usage.output;
  if (cellBudget === undefined) return undefined;
  const { expected, key } = cellBudget;
  if (
    cellUsage.inputTokens <= expected.inputTokens * RUNAWAY_FACTOR &&
    cellUsage.outputTokens <= expected.outputTokens * RUNAWAY_FACTOR
  )
    return undefined;
  return new RunawayError(
    `runaway stop (${key} x${RUNAWAY_FACTOR}): ${cellUsage.inputTokens} input / ${cellUsage.outputTokens} output tokens over ${cellUsage.requests} assistant messages`,
  );
}

let launches = 0;

interface LaunchDirs {
  readonly dir: string;
  readonly agentDir: string;
  readonly workspace: string;
  readonly sessionsDir: string;
  readonly probeExtension: string;
}

function launchDirs(label: string, reuse: string | undefined): LaunchDirs {
  const dir =
    reuse ?? `${String(++launches).padStart(2, "0")}-${label.replace(/[^A-Za-z0-9.-]+/g, "_")}`;
  const { scratch } = live();
  const agentDir = join(scratch, dir, "agent");
  return {
    dir,
    agentDir,
    workspace: join(scratch, dir, "workspace"),
    sessionsDir: join(scratch, dir, "sessions"),
    probeExtension: join(agentDir, "probe-compaction-status.ts"),
  };
}

async function prepareAgentDir(dirs: LaunchDirs, settings: LaunchSettings, fresh: boolean) {
  if (fresh) {
    await Promise.all([
      mkdir(join(dirs.agentDir, "extensions"), { recursive: true }),
      mkdir(dirs.workspace, { recursive: true }),
      mkdir(dirs.sessionsDir, { recursive: true }),
    ]);
    await copyAgentFiles(opts().source, dirs.agentDir);
  }
  const files = await buildAgentFiles(opts(), settings, join(dirs.agentDir, "choco-pi-codex.json"));
  if (fresh) {
    await Promise.all([
      writeFile(join(dirs.agentDir, "settings.json"), JSON.stringify(files.settings, null, 2)),
      writeFile(join(dirs.agentDir, "SYSTEM.md"), files.systemPrompt),
    ]);
    await writeFile(dirs.probeExtension, probeExtensionSource(settings.reserveTokens));
  }
  return files;
}

function spawnProbePi(dirs: LaunchDirs): ChildProcess {
  const { launcher, scratch } = live();
  return spawn(
    launcher,
    [
      "--mode",
      "rpc",
      "--approve",
      "--session-dir",
      dirs.sessionsDir,
      "--provider",
      opts().provider,
      "--model",
      opts().modelId,
      "--thinking",
      "off",
      "--extension",
      dirs.probeExtension,
    ],
    {
      cwd: dirs.workspace,
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: dirs.agentDir,
        PI_CODING_AGENT_SESSION_DIR: dirs.sessionsDir,
        TMPDIR: scratch,
        PI_SKIP_VERSION_CHECK: "1",
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
}

const UI_DIALOG_METHODS: readonly string[] = ["select", "input", "editor", "confirm"];

function uiDialogId(value: WireRecord): string | undefined {
  if (value.type !== "extension_ui_request" || !value.id) return undefined;
  return UI_DIALOG_METHODS.includes(value.method ?? "") ? value.id : undefined;
}

function asError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

class ProbeRpc {
  readonly records: WireRecord[] = [];
  readonly label: string;
  readonly child: ChildProcess;
  private pending = "";
  private failure: Error | undefined;
  private alive = true;
  private closing = false;
  private nextId = 0;

  constructor(label: string, child: ChildProcess) {
    this.label = label;
    this.child = child;
    child.once("error", (error) => {
      this.alive = false;
      this.failure ??= error;
    });
    child.once("exit", (code, signal) => {
      this.alive = false;
      if (!this.closing) this.failure ??= new Error(`pi exited unexpectedly: ${code ?? signal}`);
    });
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      this.receive(chunk);
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      log({ label, stderr: chunk });
    });
  }

  private receive(chunk: string): void {
    this.pending += chunk;
    let boundary = this.pending.indexOf("\n");
    while (boundary >= 0) {
      const line = this.pending.slice(0, boundary).replace(/\r$/, "");
      this.pending = this.pending.slice(boundary + 1);
      boundary = this.pending.indexOf("\n");
      this.receiveLine(line);
    }
  }

  private receiveLine(line: string): void {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch (error) {
      this.failure ??= asError(error);
      return;
    }
    if (!matches(WireSchema, value)) return;
    this.records.push(value);
    log({ label: this.label, wire: value });
    if (value.type === "message_end" && matches(UsageMessageSchema, value.message)) {
      const runaway = countUsage(value.message);
      if (runaway !== undefined) this.failure ??= runaway;
    }
    const dialogId = uiDialogId(value);
    if (dialogId === undefined) return;
    this.send({ type: "extension_ui_response", id: dialogId, cancelled: true }).catch(
      (cause: unknown) => {
        this.failure ??= asError(cause);
      },
    );
  }

  async send(value: Command): Promise<void> {
    const stdin = this.child.stdin;
    assert(this.alive && stdin, `${this.label}: pi is not writable`);
    await new Promise<void>((resolveWrite, reject) => {
      stdin.write(`${JSON.stringify(value)}\n`, (error) => {
        if (error) reject(error);
        else resolveWrite();
      });
    });
  }

  async waitFor(predicate: (value: WireRecord) => boolean, since: number): Promise<WireRecord> {
    const deadline = Date.now() + opts().caseTimeoutMs;
    while (Date.now() < deadline) {
      if (this.failure) throw this.failure;
      const found = this.records.slice(since).find(predicate);
      if (found) return found;
      await delay(25);
    }
    throw new Error(
      `${this.label}: timed out; last records: ${JSON.stringify(this.records.slice(-3))}`,
    );
  }

  async command(type: string, extra: Partial<Command> = {}): Promise<WireRecord> {
    const id = `probe-${++this.nextId}`;
    const since = this.records.length;
    await this.send({ id, type, ...extra });
    return this.waitFor((value) => value.type === "response" && value.id === id, since);
  }

  async close(): Promise<void> {
    this.closing = true;
    this.child.stdin?.end();
    const deadline = Date.now() + 15_000;
    while (this.alive && Date.now() < deadline) await delay(50);
    if (this.alive) this.child.kill("SIGKILL");
  }
}

async function launch(label: string, settings: LaunchSettings, reuse?: string): Promise<Session> {
  const dirs = launchDirs(label, reuse);
  const files = await prepareAgentDir(dirs, settings, reuse === undefined);
  log({
    label,
    relaunch: reuse !== undefined,
    launch: {
      background: settings.background,
      reserveTokens: settings.reserveTokens,
      sidecarReserveTokens: settings.sidecarReserveTokens,
      settingsOverrides: files.settingsOverrides,
      systemPromptSource: files.systemPromptSource,
    },
  });
  const rpc = new ProbeRpc(label, spawnProbePi(dirs));
  const session: Session = {
    label,
    dir: dirs.dir,
    records: rpc.records,
    sidecar: files.backgroundCompaction,
    command: (type, extra) => rpc.command(type, extra),
    waitFor: (predicate, since) => rpc.waitFor(predicate, since),
    close: () => rpc.close(),
  };
  try {
    const state = await rpc.command("get_state");
    assert.equal(state.success, true, `get_state failed: ${state.error ?? ""}`);
  } catch (error) {
    await rpc.close();
    throw error;
  }
  return session;
}

async function allEntries(session: Session): Promise<{ entries: Entry[]; branch: Entry[] }> {
  const result = await session.command("get_entries");
  assert.equal(result.success, true, "get_entries failed");
  assert(matches(EntriesSchema, result.data), "get_entries returned no entries");
  const entries = result.data.entries.filter((entry): entry is Entry =>
    matches(EntrySchema, entry),
  );
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const branch: Entry[] = [];
  let cursor = result.data.leafId === null ? undefined : byId.get(result.data.leafId);
  while (cursor !== undefined) {
    branch.unshift(cursor);
    cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
  }
  return { entries, branch };
}

function compactions(entries: readonly Entry[]): CompactionEntry[] {
  return entries.filter((entry): entry is Entry & CompactionEntry =>
    matches(CompactionEntrySchema, entry),
  );
}

async function branchCompactionCount(session: Session): Promise<number> {
  return compactions((await allEntries(session)).branch).length;
}

function backgroundCandidate(entry: CompactionEntry): string | undefined {
  return matches(CandidateDetailsSchema, entry.details) ? entry.details.candidateId : undefined;
}

function strategyOf(entry: CompactionEntry): string | null {
  return matches(StrategySchema, entry.details) ? entry.details.strategy : null;
}

function recordedBackend(entries: readonly Entry[], candidateId: string): string | null {
  for (const entry of entries) {
    if (entry.type !== "custom" || entry.customType !== "choco-compaction-candidate") continue;
    if (matches(CandidateRecordDataSchema, entry.data) && entry.data.candidateId === candidateId)
      return entry.data.backendId;
  }
  return null;
}

interface ErrorTally {
  readonly count: number;
  readonly first: string | null;
}
type AssistantMessage = Static<typeof AssistantMessageSchema>;

function recordMessages(value: WireRecord): unknown[] {
  if (value.type === "agent_end") return [...(value.messages ?? [])];
  if (value.type === "message_end" || value.type === "turn_end") return [value.message];
  return [];
}

function isErroredAssistant(message: AssistantMessage): boolean {
  return message.stopReason === "error" || message.errorMessage !== undefined;
}

function assistantErrorKey(message: AssistantMessage): string {
  return JSON.stringify([
    message.timestamp ?? null,
    message.responseId ?? null,
    message.stopReason ?? null,
    message.errorMessage ?? null,
  ]);
}

function errorsSince(session: Session, since: number): ErrorTally {
  const seen = new Set<string>();
  let first: string | null = null;
  let compactionErrors = 0;
  for (const value of session.records.slice(since)) {
    for (const message of recordMessages(value)) {
      if (!matches(AssistantMessageSchema, message) || !isErroredAssistant(message)) continue;
      seen.add(assistantErrorKey(message));
      first ??= message.errorMessage ?? `stopReason ${message.stopReason ?? ""}`;
    }
    if (value.type === "compaction_end" && value.errorMessage !== undefined) {
      compactionErrors += 1;
      first ??= `compaction: ${value.errorMessage}`;
    }
  }
  return { count: seen.size + compactionErrors, first };
}

async function waitIdle(session: Session): Promise<void> {
  const deadline = Date.now() + opts().caseTimeoutMs;
  while (Date.now() < deadline) {
    const state = await session.command("get_state");
    if (matches(StateSchema, state.data) && !state.data.isStreaming && !state.data.isCompacting)
      return;
    await delay(100);
  }
  throw new Error(`${session.label}: host never became idle`);
}

async function prompt(session: Session, text: string): Promise<void> {
  await waitIdle(session);
  for (let attempt = 0; ; attempt += 1) {
    const since = session.records.length;
    const response = await session.command("prompt", { message: text });
    if (response.success) {
      await session.waitFor((value) => value.type === "agent_end", since);
      break;
    }
    assert.ok(attempt < 20, `prompt failed: ${response.error ?? ""}`);
    await delay(250);
  }
  await waitIdle(session);
}

class SeedTurnError extends Error {
  override name = "SeedTurnError";
}

const FILLER = "The quick brown fox jumps over the lazy dog. ".repeat(60);
async function seed(session: Session, turns: number, tag: string, from = 0): Promise<void> {
  for (let index = from; index < from + turns; index += 1) {
    const since = session.records.length;
    await prompt(session, `${tag}-${index}: ${FILLER}\nReply with exactly: ACK-${index}`);
    const errors = errorsSince(session, since);
    if (errors.count > 0)
      throw new SeedTurnError(
        `${session.label}: seed turn ${tag}-${index} errored: ${errors.first}`,
      );
  }
}

async function probeStatus(session: Session): Promise<ProbeStatus> {
  const since = session.records.length;
  const response = await session.command("prompt", { message: "/probe-compaction-status" });
  assert.equal(response.success, true, `/probe-compaction-status failed: ${response.error ?? ""}`);
  const notice = session.records
    .slice(since)
    .find(
      (value) =>
        value.method === "notify" &&
        isString(value.message) &&
        value.message.startsWith(STATUS_PREFIX),
    );
  const text = notice !== undefined && isString(notice.message) ? notice.message : undefined;
  assert(text !== undefined, "/probe-compaction-status printed nothing");
  const status: unknown = JSON.parse(text.slice(STATUS_PREFIX.length));
  assert(matches(ProbeStatusSchema, status), `invalid probe status: ${text}`);
  return status;
}

const READY_STATES: readonly string[] = ["ready", "adopting", "installed"];
const FAILED_STATES: readonly string[] = ["failed", "canceled", "discarded-stale"];
async function waitForNewCandidate(
  session: Session,
  prior: ReadonlySet<string>,
): Promise<StatusRow> {
  const deadline = Date.now() + opts().caseTimeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    const status = await probeStatus(session);
    last = JSON.stringify(status.rows);
    const row = status.rows.find(
      (item) =>
        item.candidateId !== undefined &&
        !prior.has(item.candidateId) &&
        (READY_STATES.includes(item.state) || FAILED_STATES.includes(item.state)),
    );
    if (row !== undefined) return row;
    await delay(500);
  }
  throw new Error(`no new background candidate became ready; last rows ${last}`);
}

async function waitForNewCompaction(
  session: Session,
  before: number,
  timeoutMs: number,
): Promise<CompactionEntry | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const now = compactions((await allEntries(session)).branch);
    const latest = now.at(-1);
    if (now.length > before && latest !== undefined) return latest;
    await delay(500);
  }
  return undefined;
}

function compactionEvents(session: Session, since: number): string[] {
  return session.records
    .slice(since)
    .filter((value) => value.type === "compaction_start" || value.type === "compaction_end")
    .map(
      (value) =>
        `${value.type}:${value.reason ?? ""}${value.aborted ? ":aborted" : ""}${value.errorMessage ? ":error" : ""}`,
    );
}

type DetailMap = Map<string, DetailValue>;

interface Provenance {
  readonly pass: boolean;
  readonly detail: DetailMap;
}

async function provenance(
  session: Session,
  entry: CompactionEntry,
  background: boolean,
  lane: NativeLane | undefined,
): Promise<Provenance> {
  const { entries } = await allEntries(session);
  const candidate = backgroundCandidate(entry) ?? null;
  const strategy = strategyOf(entry);
  const expectedStrategy = lane?.strategy ?? "local-reconciled";
  const checks = new Map<string, boolean>([["strategy", strategy === expectedStrategy]]);
  const detail = new Map<string, DetailValue>([
    ["candidate", candidate],
    ["strategy", strategy],
    ["expectedStrategy", expectedStrategy],
    ["fromHook", entry.fromHook ?? false],
  ]);
  if (background) {
    const backend = candidate === null ? null : recordedBackend(entries, candidate);
    const expectedBackend = lane?.backendId ?? "text";
    detail.set("recordedBackend", backend);
    detail.set("expectedBackend", expectedBackend);
    checks.set("candidate", candidate !== null);
    checks.set("backend", backend === expectedBackend);
  } else {
    checks.set("noCandidate", candidate === null);
    if (lane !== undefined) {
      checks.set("fromHook", entry.fromHook === true);
      if (lane.strategy === "anthropic-compaction-on-demand-v1") {
        checks.set("signedBlock", matches(AnthropicNativeDetailsSchema, entry.details));
      } else if (lane.strategy === "xai-responses-compaction-v1") {
        checks.set("xaiItem", isXaiDetails(entry.details));
      } else {
        checks.set("compactedWindow", matches(CodexNativeDetailsSchema, entry.details));
        checks.set(
          "displayEntry",
          entries.some(
            (item) =>
              item.customType === "codex-native-compaction-display" &&
              matches(CodexDisplayDataSchema, item.data) &&
              item.data.compactionEntryId === entry.id,
          ),
        );
      }
    }
  }
  if (lane?.needsCapture) {
    const status = await probeStatus(session);
    const captures =
      lane.strategy === "xai-responses-compaction-v1" ? status.xaiCaptures : status.captures;
    const ok = captures.filter((item) => item.status === 200).length;
    detail.set("captures200", ok);
    detail.set("refusals", status.refusals);
    checks.set("capture200", ok > 0);
  }
  const failed = [...checks].filter(([, value]) => !value).map(([key]) => key);
  detail.set("failedChecks", failed);
  return { pass: failed.length === 0, detail };
}

type Outcome = "pass" | "fail" | "unprovable" | "not-run";
interface CaseResult {
  readonly cell: string;
  readonly name: string;
  readonly outcome: Outcome;
  readonly detail: Detail;
}
const results: CaseResult[] = [];
function record(cell: Cell, name: string, outcome: Outcome, details: Detail | DetailMap): void {
  const detail: Detail = details instanceof Map ? Object.fromEntries(details) : details;
  results.push({ cell: cell.key, name, outcome, detail });
  log({ case: name, cell: cell.key, outcome, detail });
  process.stdout.write(`${outcome.toUpperCase()} ${name} ${JSON.stringify(detail)}\n`);
}

function laneFor(): NativeLane | undefined {
  return opts().logic === "server-side" ? nativeLaneFor(opts().provider) : undefined;
}

interface CaseLane {
  readonly lane: NativeLane | undefined;
  readonly background: boolean;
}

function caseLane(cell: Cell): CaseLane {
  const lane = laneFor();
  return { lane, background: cell.background && lane?.manualForeground !== true };
}

function noticesSince(session: Session, since: number): string[] {
  return session.records
    .slice(since)
    .flatMap((value) =>
      value.method === "notify" && isString(value.message) ? [value.message] : [],
    );
}

async function journalSince(
  session: Session,
  start: number,
  requirements: JournalRequirements,
): Promise<{ readonly problems: string[]; readonly records: string[] }> {
  const data = laneRecordData((await allEntries(session)).entries).slice(start);
  return { problems: journalReasons(data, requirements), records: summarizeJournal(data).records };
}

async function journalCount(session: Session): Promise<number> {
  return laneRecordData((await allEntries(session)).entries).length;
}

async function identityProof(session: Session): Promise<Provenance> {
  if (opts().provider !== "anthropic")
    return {
      pass: true,
      detail: new Map<string, DetailValue>([
        ["identity", `not applicable: provider ${opts().provider}`],
      ]),
    };
  const status = await probeStatus(session);
  const heads = [status.captureSystemHead, status.requestSystemHead].filter(
    (head): head is string => head !== null,
  );
  const pass = heads.length > 0 && heads.every((head) => head.startsWith(SYSTEM_PROMPT_FIRST_LINE));
  return {
    pass,
    detail: new Map<string, DetailValue>([
      ["identityLine", SYSTEM_PROMPT_FIRST_LINE],
      ["captureSystemHead", status.captureSystemHead],
      ["requestSystemHead", status.requestSystemHead],
      ["identityOnRequest", pass],
    ]),
  };
}

async function seedWithIdentity(session: Session, cell: Cell, turns: number): Promise<Provenance> {
  await seed(session, 1, "SEED");
  const identity = await identityProof(session);
  log({ seed: cell.key, identity: Object.fromEntries(identity.detail) });
  await seed(session, turns - 1, "SEED", 1);
  return identity;
}

interface CaseOptions {
  readonly pre?: { readonly pass: boolean; readonly detail: DetailMap };
  readonly journal?: JournalRequirements;
}

const FOCUS_INSTRUCTIONS = "FOCUS-MARKER list every SEED index you saw";

function focusJournal(lane: NativeLane | undefined): JournalRequirements {
  const forwarded =
    lane?.strategy === "openai-responses-compaction-v2" ||
    lane?.strategy === "xai-responses-compaction-v1";
  return {
    forbiddenReasons: [REASONS.instructionsIgnored],
    reasons: forwarded ? [REASONS.instructionsForwarded] : [],
  };
}

interface ManualRun {
  readonly session: Session;
  readonly cell: Cell;
  readonly name: string;
  readonly lane: NativeLane | undefined;
  readonly detail: DetailMap;
  readonly since: number;
  readonly before: number;
  readonly response: WireRecord;
  readonly commandEvents: string[];
}

interface ManualOutcome {
  readonly pass: boolean;
  readonly entry: CompactionEntry | undefined;
}

async function priorCandidateIds(session: Session, background: boolean): Promise<Set<string>> {
  const prior = new Set<string>();
  if (!background) return prior;
  for (const row of (await probeStatus(session)).rows)
    if (row.candidateId !== undefined) prior.add(row.candidateId);
  return prior;
}

function manualCompactDetail(
  instructions: string | undefined,
  background: boolean,
  command: { readonly response: WireRecord; readonly events: string[] },
  pre: DetailMap | undefined,
  identity: Provenance,
): DetailMap {
  const { response, events } = command;
  return new Map<string, DetailValue>([
    ["instructions", instructions ?? null],
    ["path", background ? "background" : "foreground"],
    ["rpcSuccess", response.success === true],
    ["rpcError", response.error ?? null],
    [
      "rpcData",
      response.data === undefined ? "undefined" : JSON.stringify(response.data).slice(0, 200),
    ],
    ["commandEvents", events],
    ...(pre ?? []),
    ...identity.detail,
  ]);
}

function setErrorDetail(detail: DetailMap, errors: ErrorTally): void {
  detail.set("erroredTurns", errors.count);
  detail.set("firstError", errors.first);
}

function promptAfter(run: ManualRun): Promise<void> {
  return prompt(run.session, `AFTER-${run.name}: reply with exactly ACK-AFTER`);
}

async function backgroundManualOutcome(
  run: ManualRun,
  prior: ReadonlySet<string>,
): Promise<ManualOutcome | undefined> {
  const { session, detail, response, commandEvents } = run;
  const accepted =
    response.success === true && response.data === undefined && commandEvents.length === 0;
  detail.set("accepted", accepted);
  if (!accepted) {
    await promptAfter(run);
    setErrorDetail(detail, errorsSince(session, run.since));
    record(run.cell, run.name, "fail", detail);
    return undefined;
  }
  const row = await waitForNewCandidate(session, prior);
  const adoptedBeforePrompt = (await branchCompactionCount(session)) > run.before;
  detail.set("candidateState", row.state);
  detail.set("statusBackend", row.backendId ?? null);
  detail.set("statusReason", row.reason ?? null);
  detail.set("adoptedBeforePrompt", adoptedBeforePrompt);
  const promptSince = session.records.length;
  await promptAfter(run);
  detail.set("followUpEvents", compactionEvents(session, promptSince));
  const entry = await waitForNewCompaction(session, run.before, 30_000);
  detail.set("adopted", entry !== undefined);
  if (entry === undefined) return { pass: false, entry };
  const settled = row.state === "ready" || row.state === "installed";
  const proof = await provenance(session, entry, true, run.lane);
  for (const [key, value] of proof.detail) detail.set(key, value);
  const expectedBackend = run.lane?.backendId ?? "text";
  detail.set("statusNamesBackend", row.backendId === expectedBackend);
  const pass =
    settled &&
    proof.pass &&
    row.backendId === expectedBackend &&
    backgroundCandidate(entry) === row.candidateId;
  return { pass, entry };
}

async function foregroundManualOutcome(run: ManualRun): Promise<ManualOutcome> {
  const { session, detail, commandEvents } = run;
  const entry = await waitForNewCompaction(session, run.before, 30_000);
  const hostRan =
    commandEvents.includes("compaction_start:manual") &&
    commandEvents.includes("compaction_end:manual");
  detail.set("hostRan", hostRan);
  detail.set("compacted", entry !== undefined);
  await promptAfter(run);
  const pass = run.response.success === true && hostRan && entry !== undefined;
  if (entry === undefined) return { pass, entry };
  const proof = await provenance(session, entry, false, run.lane);
  for (const [key, value] of proof.detail) detail.set(key, value);
  return { pass: pass && proof.pass, entry };
}

async function manualJournalClean(
  run: ManualRun,
  entry: CompactionEntry | undefined,
  window: { readonly journalStart: number; readonly commandSince: number },
  requirements: JournalRequirements | undefined,
): Promise<boolean> {
  const { lane } = run;
  const observedFallback =
    lane !== undefined && entry !== undefined && strategyOf(entry) !== lane.strategy;
  const aborts = abortedCompactions(run.session.records.slice(window.commandSince));
  const cancels = Math.max(aborts, run.response.success === true ? 0 : 1);
  const journal = await journalSince(run.session, window.journalStart, {
    ...requirements,
    events: [
      ...(requirements?.events ?? []),
      ...(observedFallback ? (["fallback"] as const) : []),
      ...Array.from({ length: cancels }, () => "cancel" as const),
    ],
  });
  run.detail.set("journalRecords", journal.records);
  run.detail.set("journalProblems", journal.problems);
  return journal.problems.length === 0;
}

async function manualCase(
  session: Session,
  cell: Cell,
  name: string,
  instructions: string | undefined,
  identity: Provenance,
  caseOptions: CaseOptions = {},
): Promise<void> {
  const { lane, background } = caseLane(cell);
  const since = session.records.length;
  const journalStart = await journalCount(session);
  const before = await branchCompactionCount(session);
  const prior = await priorCandidateIds(session, background);
  const commandSince = session.records.length;
  const extra: Partial<Command> = {};
  if (instructions !== undefined) extra.customInstructions = instructions;
  const response = await session.command("compact", extra);
  const commandEvents = compactionEvents(session, commandSince);
  const detail = manualCompactDetail(
    instructions,
    background,
    { response, events: commandEvents },
    caseOptions.pre?.detail,
    identity,
  );
  const run: ManualRun = {
    session,
    cell,
    name,
    lane,
    detail,
    since,
    before,
    response,
    commandEvents,
  };
  const outcome = background
    ? await backgroundManualOutcome(run, prior)
    : await foregroundManualOutcome(run);
  if (outcome === undefined) return;
  const journalClean = await manualJournalClean(
    run,
    outcome.entry,
    { journalStart, commandSince },
    caseOptions.journal,
  );
  const errors = errorsSince(session, since);
  setErrorDetail(detail, errors);
  const pass = outcome.pass && (caseOptions.pre?.pass ?? true) && journalClean;
  record(cell, name, pass && identity.pass && errors.count === 0 ? "pass" : "fail", detail);
}

interface ModelSelection {
  readonly provider: string;
  readonly modelId: string;
}

function modelParts(model: string): ModelSelection {
  const separator = model.indexOf("/");
  return { provider: model.slice(0, separator), modelId: model.slice(separator + 1) };
}

async function capturesClearedCase(session: Session, cell: Cell, identity: Provenance) {
  const name = `${cell.key}:captures-cleared-before-compact`;
  const target = opts().switchModel;
  if (target === undefined) {
    record(cell, name, "fail", { reason: noSwitchModel() });
    return;
  }
  const xai = laneFor()?.strategy === "xai-responses-compaction-v1";
  const capturesOf = (status: ProbeStatus) => (xai ? status.xaiCaptures : status.captures);
  const before = capturesOf(await probeStatus(session)).filter((item) => item.status === 200);
  const away = await session.command("set_model", modelParts(target));
  const back = await session.command("set_model", modelParts(opts().model));
  const after = capturesOf(await probeStatus(session)).filter((item) => item.status === 200);
  const detail: DetailMap = new Map<string, DetailValue>([
    ["switchModel", target],
    ["switchedAway", away.success === true],
    ["switchedBack", back.success === true],
    ["captures200Before", before.length],
    ["captures200After", after.length],
  ]);
  const pass =
    away.success === true &&
    back.success === true &&
    before.length > 0 &&
    after.length >= before.length;
  await manualCase(session, cell, name, undefined, identity, {
    pre: { pass, detail },
    journal: { forbiddenReasons: [REASONS.noCapture, REASONS.noUsableCapture] },
  });
}

const BackgroundScopeSchema = obj(
  {
    background: obj(
      {
        providerScope: obj({ provider: str(), model: str() }, { open: true }),
      },
      { open: true },
    ),
  },
  { open: true },
);

function backgroundSwitchApplies(cell: Cell): boolean {
  return (
    cell.point === "auto" &&
    cell.background &&
    laneFor()?.strategy === "openai-responses-compaction-v2"
  );
}

function firstFrameFor(
  status: ProbeStatus,
  modelId: string,
  afterSeq: number,
): CodexSend | undefined {
  return status.codexSends.find(
    (frame) => frame.seq > afterSeq && !frame.prewarm && frame.model === modelId,
  );
}

interface SwitchCheckpoint {
  readonly latest: CompactionEntry | undefined;
  readonly codexCheckpoint: boolean;
  readonly candidate: string | null;
  readonly scopeModel: string | null;
  readonly backgroundCheckpoint: boolean;
}

async function latestSwitchCheckpoint(session: Session): Promise<SwitchCheckpoint> {
  const latest = compactions((await allEntries(session)).branch).at(-1);
  if (latest === undefined) {
    return {
      latest,
      codexCheckpoint: false,
      candidate: null,
      scopeModel: null,
      backgroundCheckpoint: false,
    };
  }
  const scope = matches(BackgroundScopeSchema, latest.details)
    ? latest.details.background.providerScope
    : undefined;
  const candidate = backgroundCandidate(latest) ?? null;
  return {
    latest,
    codexCheckpoint: strategyOf(latest) === laneFor()?.strategy,
    candidate,
    scopeModel: scope?.model ?? null,
    backgroundCheckpoint:
      candidate !== null && scope?.provider === opts().provider && scope.model === opts().modelId,
  };
}

interface SwitchTurns {
  readonly away: WireRecord;
  readonly back: WireRecord;
  readonly awayErrors: ErrorTally;
  readonly backErrors: ErrorTally;
  readonly shown: string[];
  readonly frame: CodexSend | undefined;
  readonly latestAfterSwitch: string | null;
  readonly laneData: ReturnType<typeof laneRecordData>;
}

async function runSwitchTurns(
  session: Session,
  since: number,
  journalStart: number,
): Promise<SwitchTurns> {
  const target = modelParts(CODEX_SWITCH_TARGET);
  const framesBefore = (await probeStatus(session)).codexSends.at(-1)?.seq ?? 0;
  const away = await session.command("set_model", target);
  const awaySince = session.records.length;
  await prompt(session, "SWITCHED-TURN: reply with exactly ACK-SWITCHED");
  const awayErrors = errorsSince(session, since);
  const shown = noticesSince(session, awaySince);
  const frame = firstFrameFor(await probeStatus(session), target.modelId, framesBefore);
  const latestAfterSwitch = compactions((await allEntries(session)).branch).at(-1)?.id ?? null;
  const backSince = session.records.length;
  const back = await session.command("set_model", modelParts(opts().model));
  await prompt(session, "SWITCHED-BACK: reply with exactly ACK-BACK");
  const backErrors = errorsSince(session, backSince);
  const laneData = laneRecordData((await allEntries(session)).entries).slice(journalStart);
  return { away, back, awayErrors, backErrors, shown, frame, latestAfterSwitch, laneData };
}

function switchOutcomeDetail(
  turns: SwitchTurns,
  verdict: ModelSwitchVerdict,
  replayNotice: string,
): Array<[string, DetailValue]> {
  const { frame } = turns;
  return [
    ["switchedAway", turns.away.success === true],
    ["switchedTurnErrors", turns.awayErrors.count],
    ["switchedTurnFirstError", turns.awayErrors.first],
    ["frameSeen", frame !== undefined],
    ["framePreviousResponseId", frame?.previousResponseId ?? null],
    ["frameCompactionItems", frame?.compactionItems ?? null],
    ["frameCarriesCheckpointItem", verdict.frameCarriesCheckpointItem],
    ["latestCheckpointAfterSwitch", turns.latestAfterSwitch],
    ["replayFallbackRecords", verdict.replayFallbackRecords],
    ["otherReplayCheckpoints", verdict.otherReplayCheckpoints],
    ["replayNoticeShown", turns.shown.some((message) => message.includes(replayNotice))],
    ["switchedBack", turns.back.success === true],
    ["backTurnErrors", turns.backErrors.count],
    ["backTurnFirstError", turns.backErrors.first],
    ["journalRecords", verdict.journalRecords],
    ["journalProblems", verdict.journalProblems],
    ["failures", verdict.failures],
  ];
}

async function modelSwitchReplayCase(
  session: Session,
  cell: Cell,
  variant: "foreground" | "background",
): Promise<void> {
  const name = `${cell.key}:model-switch-replay`;
  assert.ok(
    APPROVED_LIVE_MODELS.includes(CODEX_SWITCH_TARGET),
    `${CODEX_SWITCH_TARGET} unapproved`,
  );
  const since = session.records.length;
  const journalStart = await journalCount(session);
  const checkpoint = await latestSwitchCheckpoint(session);
  const { latest } = checkpoint;
  const detail: DetailMap = new Map<string, DetailValue>([
    ["variant", variant],
    ["switchModel", CODEX_SWITCH_TARGET],
    ["codexCheckpointBefore", checkpoint.codexCheckpoint],
    ["checkpointEntryId", latest?.id ?? null],
    ["checkpointCandidate", checkpoint.candidate],
    ["providerScopeModel", checkpoint.scopeModel],
    ["backgroundCheckpoint", checkpoint.backgroundCheckpoint],
  ]);
  const precondition =
    checkpoint.codexCheckpoint && (variant === "foreground" || checkpoint.backgroundCheckpoint);
  if (!precondition || latest === undefined) {
    detail.set("notPrompted", "precondition failed: no matching Codex checkpoint");
    record(cell, name, "fail", detail);
    return;
  }
  const frozen: FrozenCheckpoint = {
    entryId: latest.id,
    digests: checkpointDigests(latest),
  };
  detail.set("frozenCheckpointItems", frozen.digests.length);
  const turns = await runSwitchTurns(session, since, journalStart);
  const verdict = modelSwitchVerdict({
    variant,
    frozen,
    frame: turns.frame,
    latestAfterSwitch: turns.latestAfterSwitch,
    laneData: turns.laneData,
    switchedAway: turns.away.success === true,
    switchedBack: turns.back.success === true,
    switchedTurnErrors: turns.awayErrors.count,
    backTurnErrors: turns.backErrors.count,
  });
  const replayNotice = `Codex background checkpoint ${frozen.entryId} was made for model ${opts().modelId}; replaying it for ${modelParts(CODEX_SWITCH_TARGET).modelId} through the foreground path`;
  for (const [key, value] of switchOutcomeDetail(turns, verdict, replayNotice))
    detail.set(key, value);
  record(cell, name, verdict.verdict, detail);
}

type ResumeExpectation = "native" | "guard-cancel" | "local-fallback";

function resumeExpectation(lane: NativeLane, latestStrategy: string | null): ResumeExpectation {
  if (!lane.needsCapture) return "native";
  const opaque = latestStrategy !== null && OPAQUE_STRATEGIES.has(latestStrategy);
  return opaque ? "guard-cancel" : "local-fallback";
}

function noticeShown(shown: readonly string[], text: string | undefined): boolean {
  if (text === undefined) return false;
  return shown.some((message) => message.includes(text));
}

interface FirstResumeCompact {
  readonly first: WireRecord;
  readonly firstEvents: string[];
  readonly firstEntry: CompactionEntry | undefined;
  readonly shown: string[];
  readonly guardText: string | undefined;
}

interface StageOne {
  readonly stageOne: boolean;
  readonly requirements: JournalRequirements;
}

const STAGE_ONE = {
  native: ({ first, firstEntry }: FirstResumeCompact, laneStrategy: string): StageOne => ({
    stageOne:
      first.success === true && firstEntry !== undefined && strategyOf(firstEntry) === laneStrategy,
    requirements: {},
  }),
  "guard-cancel": ({ first, firstEntry, shown, guardText }: FirstResumeCompact): StageOne => ({
    stageOne: first.success !== true && firstEntry === undefined && noticeShown(shown, guardText),
    requirements: { events: ["cancel"], reasons: [REASONS.opaqueCheckpoint] },
  }),
  "local-fallback": (
    { first, firstEntry, shown }: FirstResumeCompact,
    laneStrategy: string,
  ): StageOne => ({
    stageOne:
      first.success === true &&
      firstEntry !== undefined &&
      strategyOf(firstEntry) !== laneStrategy &&
      shown.some((message) => message.includes("server-side compaction")),
    requirements: { events: ["fallback"] },
  }),
} satisfies Record<
  ResumeExpectation,
  (compact: FirstResumeCompact, laneStrategy: string) => StageOne
>;

async function resumeInNewProcess(holder: { current: Session }, cell: Cell) {
  const state = await holder.current.command("get_state");
  assert.ok(matches(SessionFileSchema, state.data), "get_state carries no sessionFile");
  const sessionFile = state.data.sessionFile;
  const dir = holder.current.dir;
  await holder.current.close();
  const resumed = await launch(
    `${cell.key}:resume`,
    { background: cell.background, reserveTokens: DEFAULT_RESERVE_TOKENS, sidecarReserveTokens: 0 },
    dir,
  );
  holder.current = resumed;
  const switched = await resumed.command("switch_session", { sessionPath: sessionFile });
  const switchedOk =
    switched.success === true &&
    matches(SwitchResultSchema, switched.data) &&
    !switched.data.cancelled;
  return { resumed, switchedOk };
}

async function firstResumeCompact(
  resumed: Session,
  lane: NativeLane,
  latest: CompactionEntry | undefined,
  before: number,
): Promise<FirstResumeCompact> {
  const since = resumed.records.length;
  const first = await resumed.command("compact");
  const firstEvents = compactionEvents(resumed, since);
  const firstEntry = await waitForNewCompaction(resumed, before, first.success ? 30_000 : 2_000);
  const shown = noticesSince(resumed, since);
  const provider = lane.strategy === "xai-responses-compaction-v1" ? "xai" : "codex";
  const guardText = latest === undefined ? undefined : OPAQUE_GUARD_NOTICE(provider, latest.id);
  return { first, firstEvents, firstEntry, shown, guardText };
}

async function secondResumeCompact(resumed: Session, lane: NativeLane) {
  const beforeSecond = await branchCompactionCount(resumed);
  const secondSince = resumed.records.length;
  const second = await resumed.command("compact");
  const secondEvents = compactionEvents(resumed, secondSince);
  const secondEntry = await waitForNewCompaction(resumed, beforeSecond, 30_000);
  const proof =
    secondEntry === undefined ? undefined : await provenance(resumed, secondEntry, false, lane);
  return { second, secondEvents, proof };
}

async function resumeThenCompactCase(
  holder: { current: Session },
  cell: Cell,
  identity: Provenance,
): Promise<void> {
  const name = `${cell.key}:resume-then-compact`;
  const lane = laneFor();
  assert.ok(lane !== undefined, "resume case needs a native lane");
  const { resumed, switchedOk } = await resumeInNewProcess(holder, cell);
  const { entries, branch } = await allEntries(resumed);
  const journalStart = laneRecordData(entries).length;
  const latest = compactions(branch).at(-1);
  const latestStrategy = latest === undefined ? null : strategyOf(latest);
  const expectation = resumeExpectation(lane, latestStrategy);
  const firstCompact = await firstResumeCompact(resumed, lane, latest, compactions(branch).length);
  const { first, firstEntry } = firstCompact;
  const { stageOne, requirements } = STAGE_ONE[expectation](firstCompact, lane.strategy);
  const journal = await journalSince(resumed, journalStart, requirements);
  const turnSince = resumed.records.length;
  await prompt(resumed, "RESUME-TURN: reply with exactly ACK-RESUME");
  const { second, secondEvents, proof } = await secondResumeCompact(resumed, lane);
  await prompt(resumed, "AFTER-RESUME: reply with exactly ACK-AFTER");
  const errors = errorsSince(resumed, turnSince);
  const detail: DetailMap = new Map<string, DetailValue>([
    ["switchedSession", switchedOk],
    ["latestStrategy", latestStrategy],
    ["expectation", expectation],
    ["firstRpcSuccess", first.success === true],
    ["firstRpcError", first.error ?? null],
    ["firstEvents", firstCompact.firstEvents],
    ["firstStrategy", firstEntry === undefined ? null : strategyOf(firstEntry)],
    ["guardNoticeShown", noticeShown(firstCompact.shown, firstCompact.guardText)],
    ["stageOne", stageOne],
    ["journalRecords", journal.records],
    ["journalProblems", journal.problems],
    ["secondRpcSuccess", second.success === true],
    ["secondEvents", secondEvents],
    ...(proof?.detail ?? []),
    ["erroredTurns", errors.count],
    ["firstError", errors.first],
    ...identity.detail,
  ]);
  const pass =
    switchedOk &&
    stageOne &&
    journal.problems.length === 0 &&
    second.success === true &&
    proof?.pass === true &&
    errors.count === 0;
  record(cell, name, pass ? "pass" : "fail", detail);
}

async function journalCellCase(sessions: readonly Session[], cell: Cell): Promise<void> {
  const [current] = sessions;
  assert.ok(current !== undefined, "journal case needs a session");
  const data = laneRecordData((await allEntries(current)).entries);
  const notices = [...new Set(sessions)].flatMap((session) =>
    noticesSince(session, 0).filter((message) => !message.startsWith(STATUS_PREFIX)),
  );
  const problems = [
    ...journalReasons(data, { below: MAX_LANE_RECORDS }),
    ...credentialNotices(notices),
  ];
  record(cell, `${cell.key}:journal`, problems.length === 0 ? "pass" : "fail", {
    count: data.length,
    limit: MAX_LANE_RECORDS,
    records: summarizeJournal(data).records,
    noticesScanned: notices.length,
    problems,
  });
}

function extraManualCases(cell: Cell): string[] {
  const lane = laneFor();
  if (lane === undefined) return [];
  const names: string[] = [];
  if (lane.needsCapture) names.push("captures-cleared-before-compact");
  if (lane.strategy === "openai-responses-compaction-v2") names.push("model-switch-replay");
  if (!caseLane(cell).background) names.push("resume-then-compact");
  return names;
}

async function runManualCell(cell: Cell): Promise<void> {
  const holder = {
    current: await launch(cell.key, {
      background: cell.background,
      reserveTokens: DEFAULT_RESERVE_TOKENS,
      sidecarReserveTokens: 0,
    }),
  };
  const session = holder.current;
  try {
    const identity = await seedWithIdentity(session, cell, opts().seedTurns);
    await manualCase(session, cell, `${cell.key}:plain`, undefined, identity);
    await seed(session, 2, "SEED-B");
    await manualCase(session, cell, `${cell.key}:instructions`, FOCUS_INSTRUCTIONS, identity, {
      journal: focusJournal(laneFor()),
    });
    const extras = extraManualCases(cell);
    if (extras.includes("captures-cleared-before-compact"))
      await capturesClearedCase(session, cell, identity);
    if (extras.includes("model-switch-replay"))
      await modelSwitchReplayCase(session, cell, "foreground");
    if (extras.includes("resume-then-compact")) await resumeThenCompactCase(holder, cell, identity);
    await journalCellCase([holder.current, session], cell);
  } finally {
    await holder.current.close();
    if (holder.current !== session) await session.close();
  }
}

async function calibrate(cell: Cell): Promise<Calibration> {
  const session = await launch(`${cell.key}:calibrate`, {
    background: false,
    reserveTokens: DEFAULT_RESERVE_TOKENS,
    sidecarReserveTokens: 0,
  });
  try {
    const usage = async (): Promise<number> => {
      const stats = await session.command("get_session_stats");
      assert.ok(matches(StatsSchema, stats.data), "session stats unavailable");
      const tokens = stats.data.contextUsage.tokens;
      assert.ok(tokens !== null && tokens > 0, "context usage unavailable");
      return tokens;
    };
    await seed(session, 1, "CAL");
    const first = await usage();
    await seed(session, 1, "CAL-X");
    const second = await usage();
    assert.ok(second > first, "context did not grow between turns");
    const status = await probeStatus(session);
    assert.ok(status.window !== null, "model window unavailable");
    log({ label: cell.key, calibrationStatus: status });
    return { window: status.window, first, perTurn: second - first };
  } finally {
    await session.close();
  }
}

type AutoPlan = ReturnType<typeof planAuto>;

interface AutoFire {
  readonly fired: boolean;
  readonly tokensAtFire: number | null;
}

async function promptUntilAutoCompaction(
  session: Session,
  cell: Cell,
  before: number,
  since: number,
): Promise<AutoFire> {
  for (let index = 0; index < 12; index += 1) {
    const turnSince = session.records.length;
    await prompt(session, `AUTO-SEED-${index}: ${FILLER}\nReply with exactly: ACK-${index}`);
    await delay(1000);
    await waitIdle(session);
    const status = await probeStatus(session);
    const stats = await session.command("get_session_stats");
    const tokens = matches(StatsSchema, stats.data) ? stats.data.contextUsage.tokens : null;
    log({ probe: `${cell.key} auto turn ${index}`, tokens, status });
    const fired =
      compactionEvents(session, turnSince).length > 0 ||
      (await branchCompactionCount(session)) > before;
    if (fired) return { fired, tokensAtFire: tokens };
    if (errorsSince(session, since).count > 0) break;
  }
  return { fired: false, tokensAtFire: null };
}

interface AutoObservation {
  readonly events: string[];
  readonly compactRpcCalls: number;
  readonly point: number | null;
  readonly expectedReason: "manual" | "threshold";
  readonly capPoint: number;
  readonly window: number;
  readonly points: ReturnType<typeof preparerPoints>;
  readonly adoptedAt: number | null;
}

function observeAutoRun(
  session: Session,
  since: number,
  start: ProbeStatus,
  plan: AutoPlan,
  entry: CompactionEntry | undefined,
): AutoObservation {
  const point = start.compactAt;
  const window = start.window ?? plan.window;
  return {
    events: compactionEvents(session, since),
    compactRpcCalls: session.records
      .slice(since)
      .filter((value) => value.type === "response" && value.command === "compact").length,
    point,
    expectedReason: point !== null ? "manual" : "threshold",
    capPoint: point ?? plan.hostThreshold,
    window,
    points: preparerPoints(window, session.sidecar.reserveTokens, session.sidecar.prepareAt),
    adoptedAt: entry?.tokensBefore ?? null,
  };
}

function autoDetail(
  fire: AutoFire,
  observed: AutoObservation,
  context: { readonly start: ProbeStatus; readonly plan: AutoPlan; readonly session: Session },
  identity: Provenance,
): DetailMap {
  const { start, plan, session } = context;
  return new Map<string, DetailValue>([
    ["fired", fire.fired],
    ["window", observed.window],
    ["nativeWindow", start.nativeWindow],
    ["point", observed.point],
    ["capPoint", observed.capPoint],
    ["backgroundTrigger", observed.points.backgroundTrigger],
    ["preparePoint", observed.points.preparePoint],
    ["prepareAt", session.sidecar.prepareAt],
    ["adoptedAt", observed.adoptedAt],
    ["compactRpcCalls", observed.compactRpcCalls],
    ["plannedPoint", plan.plannedPoint],
    ["reserveTokens", plan.reserveTokens],
    ["hostThreshold", plan.hostThreshold],
    ["sidecarReserveTokens", plan.sidecarReserveTokens],
    ["softCap", opts().softCap],
    ["compactionPoint", opts().compactionPoint],
    ["tokensAtFire", fire.tokensAtFire],
    ["events", observed.events.slice(0, 6)],
    ["expectedReason", observed.expectedReason],
    ...identity.detail,
  ]);
}

function setAdoptedRowDetail(detail: DetailMap, row: StatusRow | undefined): void {
  detail.set("statusCandidate", row?.candidateId ?? null);
  detail.set("statusState", row?.state ?? null);
  detail.set("statusBackend", row?.backendId ?? null);
  detail.set("statusCommittedEntryId", row?.committedEntryId ?? null);
}

function setEntryBlockDetail(detail: DetailMap, entry: CompactionEntry | undefined): void {
  detail.set(
    "backgroundBlock",
    entry !== undefined && matches(BackgroundBlockSchema, entry.details),
  );
  detail.set(
    "ownerKey",
    entry !== undefined && matches(OwnerKeySchema, entry.details) ? entry.details.ownerKey : null,
  );
}

function adoptedRowReady(
  row: StatusRow | undefined,
  expectedBackend: string,
  entryId: string | undefined,
): boolean {
  if (row === undefined) return false;
  return (
    READY_STATES.includes(row.state) &&
    row.backendId === expectedBackend &&
    (row.committedEntryId === undefined || row.committedEntryId === entryId)
  );
}

interface BackgroundAdoption {
  readonly lane: NativeLane | undefined;
  readonly entry: CompactionEntry | undefined;
  readonly adoptedStatus: ProbeStatus | undefined;
  readonly prior: ReadonlySet<string>;
}

function backgroundAutoChecks(
  detail: DetailMap,
  adoption: BackgroundAdoption,
  observed: AutoObservation,
): boolean {
  const { entry, prior } = adoption;
  const { adoptedAt } = observed;
  const candidate = entry === undefined ? null : (backgroundCandidate(entry) ?? null);
  const row = adoption.adoptedStatus?.rows.find(
    (item) => candidate !== null && item.candidateId === candidate,
  );
  const newCandidate = candidate !== null && !prior.has(candidate);
  const automaticRoute = row !== undefined && row.customInstructions === undefined;
  const reachedPreparePoint = adoptedAt !== null && adoptedAt >= observed.points.preparePoint;
  const cleanEvents = observed.events.every(
    (event) => !event.endsWith(":aborted") && !event.endsWith(":error"),
  );
  setAdoptedRowDetail(detail, row);
  detail.set("newCandidate", newCandidate);
  detail.set("automaticRoute", automaticRoute);
  detail.set("reachedPreparePoint", reachedPreparePoint);
  detail.set("adoptedBeforeCap", adoptedAt !== null && adoptedAt < observed.capPoint);
  setEntryBlockDetail(detail, entry);
  return (
    newCandidate &&
    automaticRoute &&
    adoptedRowReady(row, adoption.lane?.backendId ?? "text", entry?.id) &&
    reachedPreparePoint &&
    cleanEvents
  );
}

function foregroundAutoChecks(detail: DetailMap, observed: AutoObservation): boolean {
  const { adoptedAt, expectedReason } = observed;
  const reachedCap = adoptedAt !== null && adoptedAt >= observed.capPoint;
  detail.set("reachedCapPoint", reachedCap);
  return (
    observed.events.includes(`compaction_start:${expectedReason}`) &&
    observed.events.includes(`compaction_end:${expectedReason}`) &&
    reachedCap
  );
}

async function autoJournalClean(
  session: Session,
  window: { readonly since: number; readonly journalStart: number },
  lane: NativeLane | undefined,
  entry: CompactionEntry | undefined,
  detail: DetailMap,
): Promise<boolean> {
  const observedFallback =
    lane !== undefined && entry !== undefined && strategyOf(entry) !== lane.strategy;
  const journal = autoJournalVerdict(
    session.records.slice(window.since),
    observedFallback,
    laneRecordData((await allEntries(session)).entries).slice(window.journalStart),
  );
  detail.set("journalRecords", journal.records);
  detail.set("journalProblems", journal.problems);
  return journal.verdict === "pass";
}

async function autoCase(session: Session, cell: Cell, plan: AutoPlan): Promise<void> {
  const lane = laneFor();
  const identity = await seedWithIdentity(session, cell, opts().seedTurns);
  const start = await probeStatus(session);
  const prior = new Set(
    start.rows.flatMap((row) => (row.candidateId === undefined ? [] : [row.candidateId])),
  );
  const before = await branchCompactionCount(session);
  const since = session.records.length;
  const journalStart = await journalCount(session);
  const fire = await promptUntilAutoCompaction(session, cell, before, since);
  const entry = fire.fired ? await waitForNewCompaction(session, before, 60_000) : undefined;
  const adoptedStatus = entry === undefined ? undefined : await probeStatus(session);
  await prompt(session, "AFTER-AUTO: reply with exactly ACK-AUTO");
  const observed = observeAutoRun(session, since, start, plan, entry);
  const detail = autoDetail(fire, observed, { start, plan, session }, identity);
  const routeChecks = cell.background
    ? backgroundAutoChecks(detail, { lane, entry, adoptedStatus, prior }, observed)
    : foregroundAutoChecks(detail, observed);
  let pass = fire.fired && entry !== undefined && observed.compactRpcCalls === 0 && routeChecks;
  if (entry !== undefined) {
    const proof = await provenance(session, entry, cell.background, lane);
    for (const [key, value] of proof.detail) detail.set(key, value);
    pass &&= proof.pass;
  }
  const journalClean = await autoJournalClean(
    session,
    { since, journalStart },
    lane,
    entry,
    detail,
  );
  pass &&= journalClean;
  const errors = errorsSince(session, since);
  setErrorDetail(detail, errors);
  record(cell, cell.key, pass && identity.pass && errors.count === 0 ? "pass" : "fail", detail);
}

async function runAutoCell(cell: Cell): Promise<void> {
  const calibration = await calibrate(cell);
  const plan = planAuto(opts(), calibration);
  log({ label: cell.key, calibration: { ...calibration }, plan: { ...plan } });
  const session = await launch(cell.key, {
    background: cell.background,
    reserveTokens: plan.reserveTokens,
    sidecarReserveTokens: plan.sidecarReserveTokens,
  });
  try {
    await autoCase(session, cell, plan);
    if (backgroundSwitchApplies(cell)) await modelSwitchReplayCase(session, cell, "background");
    await journalCellCase([session], cell);
  } finally {
    await session.close();
  }
}

function caseNames(cell: Cell): string[] {
  const journal = `${cell.key}:journal`;
  if (cell.point === "auto")
    return [
      cell.key,
      ...(backgroundSwitchApplies(cell) ? [`${cell.key}:model-switch-replay`] : []),
      journal,
    ];
  return [
    `${cell.key}:plain`,
    `${cell.key}:instructions`,
    ...extraManualCases(cell).map((name) => `${cell.key}:${name}`),
    journal,
  ];
}

function unprovableReason(cell: Cell): string | undefined {
  if (opts().logic !== "server-side") return undefined;
  const lane = laneFor();
  if (lane === undefined)
    return `provider ${opts().provider} has no server-side compaction lane in this profile (anthropic, openai-codex and xai only); nothing could show server-side logic ran`;
  if (cell.background && lane.foregroundOnly)
    return `provider ${opts().provider} has no background backend; its lane runs in the foreground only (run --background off)`;
  return undefined;
}

function recordSkippedCell(cell: Cell, outcome: "not-run" | "unprovable", reason: string): void {
  for (const name of caseNames(cell)) record(cell, name, outcome, { reason });
}

async function runCellCases(cell: Cell, recorded: number): Promise<string | undefined> {
  try {
    if (cell.point === "manual") await runManualCell(cell);
    else await runAutoCell(cell);
    return undefined;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const stop = error instanceof SeedTurnError || error instanceof RunawayError;
    const done = new Set(results.slice(recorded).map((item) => item.name));
    for (const name of caseNames(cell))
      if (!done.has(name)) record(cell, name, "fail", { error: message });
    if (!stop) return undefined;
    process.stderr.write(`ABORT: ${message}\n`);
    return `aborted: ${message}`;
  }
}

async function runCell(cell: Cell, stopped: string | undefined): Promise<string | undefined> {
  if (stopped !== undefined) {
    recordSkippedCell(cell, "not-run", `run stopped: ${stopped}`);
    return stopped;
  }
  const unprovable = unprovableReason(cell);
  if (unprovable !== undefined) {
    recordSkippedCell(cell, "unprovable", unprovable);
    return undefined;
  }
  const recorded = results.length;
  startCellBudget(cell);
  const aborted = await runCellCases(cell, recorded);
  log({ label: cell.key, usage: { ...cellUsage } });
  if (aborted !== undefined) return aborted;
  const failed = results
    .slice(recorded)
    .filter((item) => item.outcome === "fail")
    .map((item) => item.name.slice(cell.key.length + 1) || "auto");
  if (failed.length === 0) return undefined;
  const stop = `cell ${cell.key} failed (${failed.join(", ")})`;
  process.stderr.write(`STOP: ${stop}; later cells are not run\n`);
  return stop;
}

function cellOutcome(cases: readonly CaseResult[]): Outcome {
  if (cases.length === 0 || cases.some((item) => item.outcome === "fail")) return "fail";
  if (cases.some((item) => item.outcome === "not-run")) return "not-run";
  if (cases.some((item) => item.outcome === "unprovable")) return "unprovable";
  return "pass";
}

function reportCells(cells: readonly Cell[], capture: string): void {
  const totals = { pass: 0, fail: 0, unprovable: 0, "not-run": 0 } satisfies Record<
    Outcome,
    number
  >;
  process.stdout.write("\n");
  for (const cell of cells) {
    const cases = results.filter((item) => item.cell === cell.key);
    const outcome = cellOutcome(cases);
    totals[outcome] += 1;
    process.stdout.write(
      `${outcome.toUpperCase()} ${cell.key} ${cases.map((item) => `${item.name.slice(cell.key.length) || "auto"}=${item.outcome}`).join(" ")}\n`,
    );
  }
  process.stdout.write(
    `cells: ${totals.pass} pass, ${totals.fail} fail, ${totals.unprovable} unprovable, ${totals["not-run"]} not run of ${cells.length}; cases: ${results.filter((item) => item.outcome === "pass").length}/${results.length} pass; evidence ${capture}\n`,
  );
  process.exitCode = totals.pass === cells.length ? 0 : 1;
}

function parsedCliOrExit(): ProbeOptions {
  let parsed: ReturnType<typeof parseCli>;
  try {
    parsed = parseCli(process.argv.slice(2), checkout);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    process.exit(2);
  }
  if (parsed.help) {
    process.stdout.write(USAGE);
    process.exit(0);
  }
  return parsed.options;
}

async function runCells(cells: readonly Cell[], evidence: FileHandle, scratch: string) {
  let stopped: string | undefined;
  try {
    log({
      options: { ...opts(), backgrounds: opts().backgrounds.map(String) },
      cells: cells.map((cell) => cell.key),
    });
    for (const cell of cells) stopped = await runCell(cell, stopped);
  } finally {
    log({ results: results.map((item) => ({ ...item })) });
    await logQueue;
    await evidence.close();
    await rm(scratch, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 });
  }
}

async function main(): Promise<void> {
  const options = parsedCliOrExit();
  const cells = resolveCells(options);
  runState = { options, cells };
  if (options.dryRun) {
    await dryRun();
    process.exit(0);
  }
  const { launcher, capture } = options;
  assert(launcher !== undefined && capture !== undefined, "launcher and capture required");
  const version = await runFile(launcher, ["--version"], { timeout: 5000, maxBuffer: 4096 });
  assert.ok(isSupportedPiVersion(version.stdout.trim()), `Probe requires Pi ${PI_SDK_REQUIREMENT}`);
  const scratch = await mkdtemp(join(tmpdir(), "choco-pi-rpc-compaction-"));
  const evidence = await open(capture, "wx", 0o600);
  liveState = { launcher, capture, scratch, evidence };
  await runCells(cells, evidence, scratch);
  reportCells(cells, capture);
}

const entryScript = process.argv[1] === undefined ? undefined : await realpath(process.argv[1]);
if (entryScript === fileURLToPath(import.meta.url)) await main();
