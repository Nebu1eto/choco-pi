import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isRuntimeRecord } from "@choco-pi/shared/runtime-values";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  createMailboxController,
  queueMailboxMessage,
} from "../profile/extensions/lib/session-bridge/mailbox.ts";
import {
  formatIncomingMessage,
  MAILBOX_ACCEPT_TIMEOUT_MS,
  mailboxPath,
  messageMarker,
  type Lifecycle,
  type LiveSessionBridgeDependencies,
  type MailboxMessage,
} from "../profile/extensions/lib/session-bridge/types.ts";
import type { RuntimeValue } from "../profile/extensions/lib/runtime-values.ts";
import {
  makeExtensionAPI,
  makeExtensionContext,
  makeReadonlySessionManager,
} from "./helpers/host-fixtures.ts";
import { makeMessageEntry, makeUserMessage } from "./test-fixtures.ts";

const TARGET = "target-session";
const PEER = "peer-session";
const OWNER = "owner-1";

type Delivered = { content: RuntimeValue; deliverAs: string | undefined };

type Harness = {
  directory: string;
  lifecycle: Lifecycle;
  branch: SessionEntry[];
  delivered: Delivered[];
  errors: RuntimeValue[];
  idle: { value: boolean };
  failSend: { value: boolean };
  current: { value: boolean };
  staleSends: { count: number };
  controller: ReturnType<typeof createMailboxController>;
};

function mail(id: string, overrides: Partial<MailboxMessage> = {}): MailboxMessage {
  return {
    version: 1,
    id,
    fromSessionId: PEER,
    targetSessionId: TARGET,
    mode: "steer",
    message: `hello ${id}`,
    createdAt: "2025-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function harness(root: string): Harness {
  const directory = join(root, TARGET);
  const branch: SessionEntry[] = [];
  const delivered: Delivered[] = [];
  const errors: RuntimeValue[] = [];
  const idle = { value: false };
  const failSend = { value: false };
  const current = { value: true };
  const staleSends = { count: 0 };
  const pi = makeExtensionAPI({
    sendUserMessage: (content, options) => {
      if (failSend.value) throw new Error("send failed");
      if (!current.value) staleSends.count += 1;
      delivered.push({ content, deliverAs: options?.deliverAs });
    },
    sendMessage: (message) => {
      errors.push(message.details ?? null);
    },
  });
  const ctx = makeExtensionContext({
    sessionManager: makeReadonlySessionManager({ getBranch: () => branch }),
    isIdle: () => idle.value,
  });
  const lifecycle: Lifecycle = {
    generation: 1,
    ctx,
    sessionId: TARGET,
    cwd: root,
    abortController: new AbortController(),
    desiredStatus: "idle",
    mailboxRunning: false,
    mailboxPending: false,
    mailboxRetryAt: 0,
    recoverClaimedMessages: false,
    submitted: new Map(),
    held: new Map(),
  };
  const dependencies: LiveSessionBridgeDependencies = {
    mailboxPath: (sessionId) => join(root, sessionId),
    publishLiveState: () => Promise.resolve(undefined),
    removeOwnedLiveState: () => Promise.resolve(undefined),
    watchMailbox: () => Promise.resolve(undefined),
  };
  const controller = createMailboxController(
    pi,
    OWNER,
    dependencies,
    (candidate) => current.value && candidate === lifecycle,
  );
  return {
    directory,
    lifecycle,
    branch,
    delivered,
    errors,
    idle,
    failSend,
    current,
    staleSends,
    controller,
  };
}

async function withRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "profile-lib-mailbox-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function writeMail(directory: string, name: string, value: MailboxMessage): Promise<void> {
  await writeFile(join(directory, name), JSON.stringify(value));
}

function claimedName(file: string): string {
  return `${file}.${process.pid}.${OWNER}.claimed`;
}

function stageOf(details: RuntimeValue): RuntimeValue {
  return isRuntimeRecord(details) ? details.stage : undefined;
}

test("drain delivers only valid peer mail, discards the rest, and keeps the claim until accepted", async () => {
  await withRoot(async (root) => {
    const box = harness(root);
    await mkdir(box.directory, { recursive: true });
    await writeMail(box.directory, "01-a.json", mail("a"));
    await writeMail(box.directory, "02-b.json", mail("b", { targetSessionId: "elsewhere" }));
    await writeMail(box.directory, "03-c.json", mail("c", { fromSessionId: TARGET }));
    await writeMail(box.directory, "04-d.json", mail("d"));
    await writeFile(join(box.directory, "05-e.json"), JSON.stringify({ version: 0, id: "e" }));
    await writeMail(box.directory, ".hidden.json", mail("h"));
    await writeFile(join(box.directory, "notes.txt"), "ignored");
    box.branch.push(makeMessageEntry(makeUserMessage({ content: `${messageMarker("d")}\nseen` })));

    await box.controller.drainMailbox(box.lifecycle);

    assert.deepEqual(box.delivered, [
      { content: formatIncomingMessage(PEER, "hello a", "a"), deliverAs: "steer" },
    ]);
    assert.deepEqual((await readdir(box.directory)).sort(), [
      ".hidden.json",
      claimedName("01-a.json"),
      "notes.txt",
    ]);
    assert.deepEqual([...box.lifecycle.submitted.keys()], ["a"]);
    assert.deepEqual(box.errors, []);
    assert.equal(box.lifecycle.mailboxRunning, false);

    box.branch.push(
      makeMessageEntry(makeUserMessage({ content: formatIncomingMessage(PEER, "hello a", "a") })),
    );
    await box.controller.reconcileSubmitted(box.lifecycle);
    assert.deepEqual((await readdir(box.directory)).sort(), [".hidden.json", "notes.txt"]);
    assert.equal(box.lifecycle.submitted.size, 0);
  });
});

test("a failed send restores the claim, backs off further drains, and reports a dispatch error", async () => {
  await withRoot(async (root) => {
    const box = harness(root);
    await mkdir(box.directory, { recursive: true });
    await writeMail(box.directory, "01-a.json", mail("a"));
    box.failSend.value = true;

    const before = Date.now();
    await box.controller.drainMailbox(box.lifecycle);

    assert.deepEqual(await readdir(box.directory), ["01-a.json"]);
    assert.equal(box.lifecycle.submitted.size, 0);
    assert.ok(box.lifecycle.mailboxRetryAt > before);
    assert.deepEqual(box.errors.map(stageOf), ["dispatch"]);

    box.failSend.value = false;
    await box.controller.drainMailbox(box.lifecycle);
    assert.deepEqual(box.delivered, []);
    assert.deepEqual(await readdir(box.directory), ["01-a.json"]);
  });
});

test("startup recovery redelivers a claim left by an earlier process under its existing name", async () => {
  await withRoot(async (root) => {
    const box = harness(root);
    await mkdir(box.directory, { recursive: true });
    const leftover = "01-a.json.999.old-owner.claimed";
    await writeMail(box.directory, leftover, mail("a"));

    await box.controller.drainMailbox(box.lifecycle);
    assert.deepEqual(box.delivered, [], "claims are ignored without recovery");

    box.lifecycle.recoverClaimedMessages = true;
    await box.controller.drainMailbox(box.lifecycle);
    assert.equal(box.delivered.length, 1);
    assert.equal(box.lifecycle.recoverClaimedMessages, false);
    assert.deepEqual(box.lifecycle.submitted.get("a")?.claimedPath, join(box.directory, leftover));
    assert.deepEqual(
      box.lifecycle.submitted.get("a")?.sourcePath,
      join(box.directory, "01-a.json"),
    );
  });
});

test("an idle submission past the accept timeout is restored to its source file", async () => {
  await withRoot(async (root) => {
    const box = harness(root);
    await mkdir(box.directory, { recursive: true });
    const claimedPath = join(box.directory, claimedName("01-a.json"));
    const sourcePath = join(box.directory, "01-a.json");
    await writeMail(box.directory, claimedName("01-a.json"), mail("a"));
    box.lifecycle.submitted.set("a", { claimedPath, sourcePath, submittedAt: Date.now() });
    box.idle.value = true;

    await box.controller.reconcileSubmitted(box.lifecycle);
    assert.deepEqual(await readdir(box.directory), [claimedName("01-a.json")], "fresh claims wait");

    box.lifecycle.submitted.set("a", {
      claimedPath,
      sourcePath,
      submittedAt: Date.now() - MAILBOX_ACCEPT_TIMEOUT_MS - 1,
    });
    await box.controller.reconcileSubmitted(box.lifecycle);
    assert.deepEqual(await readdir(box.directory), ["01-a.json"]);
    assert.equal(box.lifecycle.submitted.size, 0);
  });
});

test("an unreadable claim is restored, backs off, and reports a claim-read error", async () => {
  await withRoot(async (root) => {
    const box = harness(root);
    await mkdir(join(box.directory, "01-a.json"), { recursive: true });

    const before = Date.now();
    await box.controller.drainMailbox(box.lifecycle);

    assert.deepEqual(await readdir(box.directory), ["01-a.json"]);
    assert.deepEqual(box.errors.map(stageOf), ["claim-read"]);
    assert.ok(box.lifecycle.mailboxRetryAt > before);
    assert.deepEqual(box.delivered, []);
  });
});

test("a stale lifecycle drains nothing", async () => {
  await withRoot(async (root) => {
    const box = harness(root);
    await mkdir(box.directory, { recursive: true });
    await writeMail(box.directory, "01-a.json", mail("a"));
    const stale: Lifecycle = { ...box.lifecycle };
    await box.controller.drainMailbox(stale);
    assert.deepEqual(await readdir(box.directory), ["01-a.json"]);
    assert.deepEqual(box.delivered, []);
  });
});

test("a released held message never reaches a session invalidated while it was dispatching", async () => {
  await withRoot(async (root) => {
    const box = harness(root);
    await mkdir(box.directory, { recursive: true });
    const sourcePath = join(box.directory, "01-a.json");
    const claimedPath = join(box.directory, claimedName("01-a.json"));
    await writeMail(box.directory, claimedName("01-a.json"), mail("a"));
    box.lifecycle.held.set("a", { message: mail("a"), claimedPath, sourcePath });

    const release = box.controller.releaseHeldMessages(box.lifecycle);
    box.current.value = false;
    await release;

    assert.equal(box.staleSends.count, 0, "no message is sent after the session was replaced");
    assert.equal(box.lifecycle.held.size, 0);
  });
});

test(
  "queued messages get increasing zero-padded sequence names",
  { skip: process.env.PI_CODING_AGENT_DIR === undefined && "needs an isolated agent directory" },
  async () => {
    const target = `profile-lib-${process.pid}-${Date.now()}`;
    const directory = mailboxPath(target);
    try {
      await queueMailboxMessage(mail("first", { targetSessionId: target }));
      await queueMailboxMessage(mail("second", { targetSessionId: target }));
      const files = (await readdir(directory)).filter((file) => !file.startsWith("."));
      assert.deepEqual(files.sort(), [
        `${"1".padStart(20, "0")}-first.json`,
        `${"2".padStart(20, "0")}-second.json`,
      ]);
      const state: unknown = JSON.parse(await readFile(join(directory, ".sequence.json"), "utf8"));
      assert.deepEqual(state, { version: 1, sequence: 2 });
      assert.deepEqual((await readdir(directory)).filter((file) => file.startsWith(".")).sort(), [
        ".sequence.json",
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);
