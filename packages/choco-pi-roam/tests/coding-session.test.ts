import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { type CodingLink, CodingSession } from "../coding-session.ts";
import type { CodingView } from "../coding-view.ts";
import { codingLaunch } from "../launcher.ts";

const FAKE = fileURLToPath(new URL("fake-choco-pi.ts", import.meta.url));

async function fixture(
  t: test.TestContext,
  options: { idleMs?: number; args?: readonly string[]; link?: Partial<CodingLink> } = {},
) {
  const folder = await mkdtemp(path.join(tmpdir(), "coding-session-"));
  const log = path.join(folder, "log");
  const sessionFile = path.join(folder, "session.jsonl");
  await writeFile(log, "");
  const saved: CodingLink[] = [];
  const session = new CodingSession({
    link: {
      folder,
      sessionFile: null,
      hasHistory: false,
      running: false,
      trusted: false,
      ...options.link,
    },
    idleMs: options.idleMs ?? 60_000,
    launch: ({ sessionFile: resumed }) =>
      Promise.resolve({
        command: process.execPath,
        args: [
          FAKE,
          log,
          sessionFile,
          ...(options.args ?? []),
          resumed === null ? "new" : "resume",
        ],
        folder,
        env: process.env,
      }),
    save: (link) => {
      saved.push(link);
      return Promise.resolve();
    },
    changed: () => undefined,
    transcribed: () => undefined,
    failed: (error) => {
      throw error;
    },
  });
  t.after(async () => {
    await session.end();
    await rm(folder, { recursive: true, force: true });
  });
  const lines = async () => (await readFile(log, "utf8")).split("\n").filter(Boolean);
  const reaches = async (done: (view: CodingView) => boolean): Promise<void> => {
    for (let tries = 0; tries < 400; tries += 1) {
      if (done(session.view)) return;
      await delay(10);
    }
    assert.fail(`never reached: ${JSON.stringify(session.view)}`);
  };
  return { session, saved, lines, reaches, sessionFile };
}

test("a run marks its link as running until it settles", async (t) => {
  const { session, saved, reaches, sessionFile } = await fixture(t);
  await session.send("hello", "now");
  await reaches(({ status }) => status.kind === "ready" && saved.length === 3);
  assert.deepEqual(
    saved.map(({ running, hasHistory }) => [running, hasHistory]),
    [
      [false, false],
      [true, true],
      [false, true],
    ],
  );
  assert.equal(saved.at(-1)?.sessionFile, sessionFile);
});

test("a message choco-pi never confirmed is reported and never sent again", async (t) => {
  const { session, lines, reaches } = await fixture(t);
  await assert.rejects(session.send("die", "now"), /ended before it confirmed/);
  await reaches(({ status }) => status.kind === "failed");
  await session.start();
  assert.deepEqual(await lines(), ["start new", "prompt die", "start resume"]);
});

test("a new process starts only after the old one has ended", async (t) => {
  const { session, lines } = await fixture(t);
  await session.start();
  await Promise.all([session.restart(), session.send("hello", "now"), session.restart()]);
  const starts = (await lines()).filter((line) => !line.startsWith("prompt"));
  assert.deepEqual(starts.slice(0, 5), [
    "start new",
    "exit",
    "start resume",
    "exit",
    "start resume",
  ]);
});

test("stopping during a run leaves the session marked as interrupted", async (t) => {
  const { session, saved, reaches } = await fixture(t);
  await session.send("work forever", "now");
  await session.stop();
  await reaches(({ status }) => status.kind === "stopped");
  assert.equal(session.view.interrupted, true);
  assert.equal(saved.at(-1)?.running, true);
});

test("a session another process holds is refused with its reason", async (t) => {
  const { session } = await fixture(t, { args: ["locked"] });
  await assert.rejects(session.start(), /open elsewhere/);
  assert.deepEqual(session.view.status, { kind: "refused", why: "open elsewhere" });
});

test("a missing session file is reported instead of starting over", async (t) => {
  const gone = path.join(tmpdir(), "no-such-session.jsonl");
  const { session, lines } = await fixture(t, { link: { sessionFile: gone, hasHistory: true } });
  await assert.rejects(session.start(), /session file is gone/);
  assert.deepEqual(await lines(), []);
});

test("a dialog waits for a person, and one with a timeout leaves with it", async (t) => {
  const { session, lines, reaches } = await fixture(t);
  await session.send("ask", "now");
  assert.deepEqual(session.view.dialogs, [
    { kind: "confirm", id: "dialog", title: "Push?", message: "one\u2028two" },
  ]);
  assert.equal(session.answer("other", { kind: "cancelled" }), false);
  assert.equal(session.answer("dialog", { kind: "confirmed", confirmed: false }), true);
  assert.deepEqual(session.view.dialogs, []);
  await session.send("ask briefly", "now");
  await reaches(({ dialogs }) => dialogs.length === 0);
  assert.ok((await lines()).includes("answer false"));
});

test("an idle process stops, but never during background work", async (t) => {
  const { session, reaches } = await fixture(t, { idleMs: 100 });
  await session.send("background", "now");
  await delay(400);
  assert.equal(session.view.status.kind, "ready");
  await session.send("background done", "now");
  await reaches(({ status }) => status.kind === "stopped");
  assert.equal(session.view.interrupted, false);
});

test("interrupting gives the queued messages back", async (t) => {
  const { session, reaches } = await fixture(t);
  await session.send("work forever", "now");
  assert.deepEqual(await session.interrupt(), { steering: ["later"], followUp: [] });
  await reaches(({ status }) => status.kind === "ready");
});

test("an accepted message counts as running before choco-pi announces the run", async (t) => {
  const { session, reaches } = await fixture(t);
  await session.send("start late", "now");
  assert.equal(session.view.status.kind, "running");
  await reaches(({ status }) => status.kind === "ready");
  await session.send("hello", "now");
  await reaches(({ status }) => status.kind === "ready");
});

test("a report shows only when asked for, in place of its notice", async (t) => {
  const { session } = await fixture(t);
  await session.send("report by itself", "now");
  assert.equal(session.view.report, null);
  await session.send("/status", "now");
  assert.deepEqual(session.view.report, { at: "/status", title: "Status", sections: [] });
  assert.deepEqual(session.view.notices, []);
});

test("a deleted conversation can be left behind for a new one", async (t) => {
  const gone = path.join(tmpdir(), "no-such-session.jsonl");
  const { session, lines } = await fixture(t, { link: { sessionFile: gone, hasHistory: true } });
  await assert.rejects(session.send("hello", "now"), /session file is gone/);
  await session.startNew();
  assert.equal(session.view.status.kind, "ready");
  assert.deepEqual(await lines(), ["start new"]);
});

test("choco-pi can fall back to the Node.js Pi Roam runs on", async () => {
  const pluginFolder = fileURLToPath(new URL("..", import.meta.url));
  const link: CodingLink = {
    folder: tmpdir(),
    sessionFile: null,
    trusted: false,
    hasHistory: false,
    running: false,
  };
  const { env } = await codingLaunch(pluginFolder, link, { PATH: "/usr/bin" });
  assert.deepEqual(env.PATH?.split(path.delimiter), ["/usr/bin", path.dirname(process.execPath)]);
});
