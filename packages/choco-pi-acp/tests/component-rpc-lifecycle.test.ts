import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionManagerLike } from "../src/acp/agent.ts";
import { SessionManager } from "../src/acp/session.ts";
import { boundaryText } from "../src/boundary.ts";
import type { PiRpcEvent } from "../src/pi-rpc/protocol.ts";
import { createFakeAcpToPiHarness, createRealPiRpcHarness } from "./component-rpc-harness.ts";

test("component harness: ACP adapter initializes fake Pi RPC and shuts it down once", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "choco-pi-acp cwd "));
  const harness = createFakeAcpToPiHarness(cwd);
  const previousMarker = process.env.PI_ACP_HARNESS_MARKER;
  const previousStandalone = process.env.CHOCO_PI_STANDALONE;
  const previousChocoHome = process.env.CHOCO_PI_HOME;
  process.env.PI_ACP_HARNESS_MARKER = "preserved";
  delete process.env.CHOCO_PI_STANDALONE;
  delete process.env.CHOCO_PI_HOME;

  try {
    const initialized = await harness.agent.initialize({ protocolVersion: 1 });
    assert.equal(initialized.agentCapabilities?.promptCapabilities?.embeddedContext, false);

    const session = await harness.agent.newSession({ cwd, mcpServers: [] });
    assert.equal(session.sessionId, "fake-session");
    await harness.agent.shutdown(500);
    await harness.agent.shutdown(500);

    const records = harness.readRecords();
    const spawn = records.find((record) => record.type === "spawn");
    assert.equal(realpathSync(boundaryText(spawn?.cwd)), realpathSync(cwd));
    assert.deepEqual(spawn?.argv, ["--mode", "rpc", "--no-themes"]);
    assert.equal(spawn?.marker, "preserved");

    const commands = records
      .filter((record) => record.type === "request")
      .map((record) => record.command);
    assert.ok(commands.includes("get_state"));
    assert.ok(commands.includes("get_available_models"));
    assert.ok(commands.includes("get_commands"));
    assert.equal(
      records.filter((record) => record.type === "signal" && record.signal === "SIGTERM").length,
      1,
    );
  } finally {
    if (previousMarker === undefined) delete process.env.PI_ACP_HARNESS_MARKER;
    else process.env.PI_ACP_HARNESS_MARKER = previousMarker;
    if (previousStandalone === undefined) delete process.env.CHOCO_PI_STANDALONE;
    else process.env.CHOCO_PI_STANDALONE = previousStandalone;
    if (previousChocoHome === undefined) delete process.env.CHOCO_PI_HOME;
    else process.env.CHOCO_PI_HOME = previousChocoHome;
  }
});

test("component harness: real-Pi variant is lazy and uses the same adapter boundary", () => {
  const harness = createRealPiRpcHarness(process.cwd());
  assert.equal(harness.cwd, process.cwd());
  harness.agent.dispose();
});

type RealPiHarness = ReturnType<typeof createRealPiRpcHarness>;

const PHASE2_COMMANDS = [
  "status",
  "context",
  "goal",
  "sessions",
  "hooks",
  "check",
  "skill:check",
  "review",
  "review-assist",
] as const;

const MODEL_CONTEXT_EVENT_TYPES = new Set([
  "agent_start",
  "turn_start",
  "message_start",
  "message_update",
  "message_end",
  "turn_end",
  "agent_end",
]);

function advertisedCommandNames(harness: RealPiHarness): Set<string> {
  const commandUpdate = harness.client.updates.findLast(
    (entry) => entry.update.sessionUpdate === "available_commands_update",
  );
  return new Set(
    commandUpdate?.update.sessionUpdate === "available_commands_update"
      ? commandUpdate.update.availableCommands.map((command) => command.name)
      : [],
  );
}

async function assertCommandEndsTurn(
  harness: RealPiHarness,
  sessionId: string,
  text: string,
): Promise<void> {
  assert.deepEqual(await harness.agent.prompt({ sessionId, prompt: [{ type: "text", text }] }), {
    stopReason: "end_turn",
  });
}

function agentMessageTextSince(harness: RealPiHarness, fromIndex: number): string {
  return harness.client.updates
    .slice(fromIndex)
    .flatMap((entry) =>
      entry.update.sessionUpdate === "agent_message_chunk" && entry.update.content.type === "text"
        ? [entry.update.content.text]
        : [],
    )
    .join("\n");
}

async function assertReviewAssistStaysOutOfModelContext(
  harness: RealPiHarness,
  sessions: SessionManager,
  sessionId: string,
): Promise<void> {
  const reviewSession = sessions.maybeGet(sessionId);
  assert.ok(reviewSession, "missing real Pi session for /review-assist event observation");
  assert.ok(
    reviewSession.proc.getMessages !== undefined,
    "real Pi process must support message replay",
  );
  const modelContextEvents: PiRpcEvent[] = [];
  const reviewNotifications: string[] = [];
  const stopObservingReview = reviewSession.proc.onEvent((event) => {
    if (event.type === "extension_ui_request" && event.method === "notify") {
      reviewNotifications.push(event.message ?? "");
    }
    if (MODEL_CONTEXT_EVENT_TYPES.has(event.type)) modelContextEvents.push(event);
  });
  const reviewUpdateIndex = harness.client.updates.length;
  const messagesBeforeReview = await reviewSession.proc.getMessages();

  try {
    await assertCommandEndsTurn(harness, sessionId, "/review-assist branch main HEAD");
    await new Promise<void>((resolve) => setImmediate(resolve));
  } finally {
    stopObservingReview();
  }

  assert.ok(
    reviewNotifications.some((message) => message.includes("Review:")),
    "/review-assist must emit a headless Review: notification",
  );
  assert.match(agentMessageTextSince(harness, reviewUpdateIndex), /Review:/);
  assert.deepEqual(modelContextEvents, [], "/review-assist must not start a model-context turn");
  assert.deepEqual(
    await reviewSession.proc.getMessages(),
    messagesBeforeReview,
    "/review-assist must not add messages to Pi model context",
  );
}

test(
  "component harness: real Pi discovers and executes Phase 2 commands",
  { skip: process.env.PI_ACP_REAL_PI !== "1" },
  async () => {
    const harness = createRealPiRpcHarness(process.cwd());
    const sessions = new SessionManager();
    Object.assign(harness.agent, { sessions } satisfies { sessions: SessionManagerLike });
    try {
      const created = await harness.agent.newSession({ cwd: harness.cwd, mcpServers: [] });
      await new Promise((resolve) => setTimeout(resolve, 250));

      const commandNames = advertisedCommandNames(harness);
      for (const name of PHASE2_COMMANDS) {
        assert.equal(commandNames.has(name), true, `missing real Pi command: ${name}`);
      }

      for (const name of ["status", "context", "goal", "sessions", "hooks"]) {
        await assertCommandEndsTurn(harness, created.sessionId, `/${name}`);
      }

      await assertReviewAssistStaysOutOfModelContext(harness, sessions, created.sessionId);

      for (const name of ["check", "skill:check"]) {
        await assertCommandEndsTurn(harness, created.sessionId, `/${name}`);
      }
    } finally {
      await harness.agent.shutdown(1_000);
    }
  },
);
