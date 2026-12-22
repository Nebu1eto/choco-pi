import "./isolated-agent-dir.ts";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { type JsonObject, type Model } from "@earendil-works/pi-ai";
import {
  type AgentSession,
  type ExtensionAPI,
  SessionManager,
} from "@earendil-works/pi-coding-agent";

import { ANTHROPIC_BACKEND_ID } from "../src/anthropic/backend.ts";
import { releaseSessionCaptures } from "../src/anthropic/capture.ts";
import { laneRecordsOf } from "../src/background/lane-journal.ts";
import { getCoordinator } from "../src/background/registry.ts";
import type { TextSummarizer } from "../src/background/text-backend-contract.ts";
import { TEXT_BACKEND_ID } from "../src/background/text-backend-factory.ts";
import registerCompaction from "../src/index.ts";
import { mainOwnerKey } from "../src/ownership.ts";
import {
  createOfflineModelRuntime,
  NO_RETRY_POLICY,
  quietCompactionSettings,
  recordNotices,
  registerSealedAnthropic,
  startBoundSession,
  writeLaneSidecar,
} from "./bound-session.ts";

const OAUTH_KEY = "sk-ant-oat01-manual-follower-non-secret-placeholder";
const MODEL: Model<"anthropic-messages"> = {
  id: "claude-haiku-5-5",
  name: "Synthetic Haiku",
  api: "anthropic-messages",
  provider: "anthropic",
  baseUrl: "https://api.anthropic.com",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 4_096,
};
const PADDING = "detail ".repeat(200);
const NOTICE_PREFIX = "Background compaction: ";
const TEXT_SUMMARY = [
  "## Goal",
  "FOLLOWER-TEXT-SUMMARY",
  "## Constraints & Preferences",
  "- None",
  "## Progress",
  "### Done",
  "- Seeded",
  "### In Progress",
  "- Working",
  "### Blocked",
  "",
  "## Key Decisions",
  "- None",
  "## Next Steps",
  "1. Continue",
  "## Critical Context",
  "- None",
].join("\n");

type Frame = JsonObject & { readonly type: string };

function textReply(text: string): Response {
  const frames: Frame[] = [
    {
      type: "message_start",
      message: {
        id: "follower",
        type: "message",
        role: "assistant",
        model: MODEL.id,
        content: [],
        stop_reason: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text } },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { input_tokens: 0, output_tokens: 1 },
    },
    { type: "message_stop" },
  ];
  const body = frames.map((frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`);
  return new Response(body.join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function errorResponse(status: number, error: JsonObject): Response {
  return new Response(JSON.stringify({ type: "error", error }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function heldUntil(gate: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const abort = (): void => {
      reject(new DOMException("aborted", "AbortError"));
    };
    if (signal?.aborted === true) {
      abort();
      return;
    }
    signal?.addEventListener("abort", abort, { once: true });
    void gate.then(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    });
  });
}

const usage = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

interface Rig {
  readonly session: AgentSession;
  readonly manager: SessionManager;
  readonly notices: string[];
  readonly lane: { count: number };
  readonly summarized: { count: number };
  dispose(): Promise<void>;
}

async function createRig(
  laneRespond: (signal: AbortSignal | undefined) => Response | Promise<Response>,
): Promise<Rig> {
  const dir = await mkdtemp(join(tmpdir(), "choco-pi-manual-follower-"));
  const sidecar = await writeLaneSidecar(dir);
  const lane = { count: 0 };
  const laneFetch: typeof globalThis.fetch = async (_input, init) => {
    lane.count += 1;
    return laneRespond(init?.signal ?? undefined);
  };
  let index = 0;
  const foregroundFetch: typeof globalThis.fetch = () =>
    Promise.resolve(textReply(`FOLLOWER-ACK-${index++} ${PADDING}`));
  const summarized = { count: 0 };
  const summarizer: TextSummarizer = {
    scope: { provider: MODEL.provider, model: MODEL.id, baseUrl: MODEL.baseUrl },
    summarize: () => {
      summarized.count += 1;
      return Promise.resolve({ text: TEXT_SUMMARY, usage, stopReason: "stop", toolCallCount: 0 });
    },
  };
  const runtime = await createOfflineModelRuntime();
  registerSealedAnthropic(runtime, OAUTH_KEY, [MODEL]);
  const settings = quietCompactionSettings();
  const notices: string[] = [];
  const compaction = (pi: ExtensionAPI): void => {
    registerCompaction(pi, {
      retryPolicy: NO_RETRY_POLICY,
      compactionPolicy: () => ({ keepRecentTokens: 1, reserveTokens: 16_384 }),
      background: {
        settingsPaths: () => [sidecar],
        createTextSummarizer: () => summarizer,
        anthropic: {
          readMode: () => Promise.resolve("server-side"),
          fetch: laneFetch,
          capture: { fetch: foregroundFetch },
        },
      },
    });
  };
  const manager = SessionManager.inMemory(dir);
  const session = await startBoundSession({
    dir,
    model: MODEL,
    runtime,
    settings,
    manager,
    extensions: [recordNotices(notices), compaction],
  });
  for (let turn = 0; turn < 3; turn++) await session.prompt(`FOLLOWER-SEED-${turn} ${PADDING}`);
  const sessionId = manager.getSessionId();
  return {
    session,
    manager,
    notices,
    lane,
    summarized,
    async dispose() {
      session.dispose();
      releaseSessionCaptures(sessionId);
      await rm(dir, { recursive: true, force: true });
    },
  };
}

function coordinatorOf(rig: Rig): NonNullable<ReturnType<typeof getCoordinator>> {
  const coordinator = getCoordinator(mainOwnerKey(rig.manager.getSessionId()));
  assert.ok(coordinator, "the main owner has a coordinator");
  return coordinator;
}

async function waitFor(label: string, predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function drain(): Promise<void> {
  for (let tick = 0; tick < 20; tick++) await new Promise((resolve) => setTimeout(resolve, 5));
}

const START_NOTICE = /continuing in the background/u;

function compactionNotices(rig: Rig): string[] {
  const notices = rig.notices.filter((notice) => notice.startsWith(NOTICE_PREFIX));
  assert.equal(notices.filter((notice) => START_NOTICE.test(notice)).length, 1, "one start notice");
  return notices.filter((notice) => !START_NOTICE.test(notice));
}

test(
  "a manual candidate cancelled by a branch switch stops silently without a text retry",
  { timeout: 30_000 },
  async () => {
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const rig = await createRig(async (signal) => {
      await heldUntil(held, signal);
      return textReply("unused");
    });
    try {
      assert.equal(await rig.session.compact(), undefined);
      await waitFor("the native request", () => rig.lane.count === 1);
      const status = coordinatorOf(rig).status();
      assert.equal(status.backendId, ANTHROPIC_BACKEND_ID);
      const leaf = rig.manager.getLeafId();
      await rig.session.extensionRunner.emit({
        type: "session_tree",
        newLeafId: leaf,
        oldLeafId: leaf,
      });
      release();
      await waitFor(
        "the cancelled candidate",
        () => coordinatorOf(rig).status().state === "canceled",
      );
      await drain();
      assert.equal(coordinatorOf(rig).status().candidateId, status.candidateId, "no new candidate");
      assert.equal(rig.summarized.count, 0, "no text candidate was requested");
      assert.deepEqual(compactionNotices(rig), [], "no warning for a cancellation");
      const cancels = laneRecordsOf(rig.manager.getBranch()).filter(
        (record) => record.event === "cancel" && record.candidateId === status.candidateId,
      );
      assert.equal(cancels.length, 1, "the cancellation is journaled");
    } finally {
      release();
      await rig.dispose();
    }
  },
);

test("an auth failure stops with one warning and no text retry", { timeout: 30_000 }, async () => {
  const rig = await createRig(() =>
    errorResponse(401, { type: "authentication_error", message: "synthetic" }),
  );
  try {
    assert.equal(await rig.session.compact(), undefined);
    await waitFor("the failed candidate", () => coordinatorOf(rig).status().state === "failed");
    await drain();
    assert.equal(rig.lane.count, 1);
    assert.equal(rig.summarized.count, 0, "the text lane uses the same login: no retry");
    const notices = compactionNotices(rig);
    assert.equal(notices.length, 1, JSON.stringify(rig.notices));
    assert.match(notices[0] ?? "", /auth/u);
  } finally {
    await rig.dispose();
  }
});

test(
  "a classified lane failure retries once on text with one notice naming both lanes",
  { timeout: 30_000 },
  async () => {
    const rig = await createRig(() =>
      errorResponse(400, { type: "invalid_request_error", message: "synthetic incompatible" }),
    );
    try {
      assert.equal(await rig.session.compact(), undefined);
      await waitFor(
        "the text checkpoint",
        () =>
          coordinatorOf(rig).status().state === "installed" &&
          coordinatorOf(rig).status().backendId === TEXT_BACKEND_ID,
      );
      await drain();
      assert.equal(rig.lane.count, 1, "one native attempt");
      assert.equal(rig.summarized.count, 1, "one text retry");
      const failures = coordinatorOf(rig).status().recentFailures ?? [];
      const failed = failures.find((failure) => failure.backendId === ANTHROPIC_BACKEND_ID);
      assert.ok(failed, JSON.stringify(failures));
      const notices = compactionNotices(rig);
      assert.deepEqual(notices, [
        `${NOTICE_PREFIX}checkpoint made by the text lane after the Anthropic lane failed (${failed.reason}${failed.detail ? `: ${failed.detail}` : ""})`,
      ]);
      const records = laneRecordsOf(rig.manager.getBranch());
      const fallbacks = records.filter(
        (record) => record.event === "fallback" && record.candidateId === failed.candidateId,
      );
      assert.equal(fallbacks.length, 1, "the failed native candidate is journaled");
      assert.equal(fallbacks[0]?.route, "manual");
      assert.equal(fallbacks[0]?.to, undefined, "the failure itself names no destination");
      const handoffs = records.filter((record) => record.event === "fallback" && record.to);
      assert.deepEqual(
        handoffs.map((record) => [record.from, record.to, record.route, record.candidateId]),
        [["anthropic-native", "text", "manual", coordinatorOf(rig).status().candidateId]],
        "one native-to-text hand-off names the text candidate",
      );
    } finally {
      await rig.dispose();
    }
  },
);
