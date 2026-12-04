import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import sessionAliases, { deleteSessionRecord } from "../profile/extensions/session-aliases.ts";
import {
  defaultExtensionCommandContext,
  loadFixtureExtension,
  makeExtensionCommandContext,
  makeExtensionUIContext,
  makeReadonlySessionManager,
} from "./helpers/host-fixtures.ts";

type NewSessionOptions = NonNullable<Parameters<ExtensionCommandContext["newSession"]>[0]>;
type ReplacedSessionContext = Parameters<NonNullable<NewSessionOptions["withSession"]>>[0];

async function aliasCommand(name: string) {
  const extension = await loadFixtureExtension(sessionAliases);
  return extension.command(name).handler;
}

test("deleteSessionRecord permanently removes a persisted session", async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), "choco-pi-delete-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const sessionFile = path.join(directory, "session.jsonl");
  await writeFile(sessionFile, "session record\n");

  await deleteSessionRecord(sessionFile);
  await assert.rejects(readFile(sessionFile), { code: "ENOENT" });
});

test("/delete confirms, deletes the session record, and shuts down", async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), "choco-pi-delete-command-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const sessionFile = path.join(directory, "session.jsonl");
  await writeFile(sessionFile, "session record\n");
  const deleteHandler = await aliasCommand("delete");
  let shutdown = false;

  await deleteHandler(
    "",
    makeExtensionCommandContext({
      mode: "tui",
      ui: makeExtensionUIContext({
        confirm: () => Promise.resolve(true),
        notify: () => assert.fail("unexpected notification"),
      }),
      sessionManager: makeReadonlySessionManager({ getSessionFile: () => sessionFile }),
      shutdown: () => {
        shutdown = true;
      },
    }),
  );

  assert.equal(shutdown, true);
  await assert.rejects(readFile(sessionFile), { code: "ENOENT" });
});

test("/delete leaves the session intact when confirmation is declined", async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), "choco-pi-delete-cancel-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const sessionFile = path.join(directory, "session.jsonl");
  await writeFile(sessionFile, "session record\n");
  const deleteHandler = await aliasCommand("delete");
  let shutdown = false;

  await deleteHandler(
    "",
    makeExtensionCommandContext({
      ui: makeExtensionUIContext({ confirm: () => Promise.resolve(false) }),
      sessionManager: makeReadonlySessionManager({ getSessionFile: () => sessionFile }),
      shutdown: () => {
        shutdown = true;
      },
    }),
  );

  assert.equal(shutdown, false);
  assert.equal(await readFile(sessionFile, "utf8"), "session record\n");
});

function replacedSessionContext(notify: (message: string) => void): ReplacedSessionContext {
  return {
    ...makeExtensionCommandContext({ ui: makeExtensionUIContext({ notify }) }),
    sendMessage: () => Promise.resolve(),
    sendUserMessage: () => Promise.resolve(),
  };
}

test("/exit, /clear, and /delete confirm with a notice only outside the TUI", async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), "choco-pi-alias-rpc-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const extension = await loadFixtureExtension(sessionAliases);
  for (const mode of ["tui", "rpc"] as const) {
    const sessionFile = path.join(directory, `${mode}.jsonl`);
    await writeFile(sessionFile, "session record\n");
    const notices: string[] = [];
    let shutdowns = 0;
    let stale = false;
    const ui = makeExtensionUIContext({
      confirm: () => Promise.resolve(true),
      notify: (message: string) => {
        notices.push(message);
      },
    });
    const ctx: ExtensionCommandContext = {
      ...defaultExtensionCommandContext(),
      mode,
      get ui() {
        if (stale) throw new Error("stale ctx after session replacement");
        return ui;
      },
      sessionManager: makeReadonlySessionManager({ getSessionFile: () => sessionFile }),
      shutdown: () => {
        shutdowns++;
      },
      newSession: async (options) => {
        stale = true;
        await options?.withSession?.(
          replacedSessionContext((message) => {
            notices.push(message);
          }),
        );
        return { cancelled: false };
      },
    };

    await extension.command("exit").handler("", ctx);
    await extension.command("clear").handler("", ctx);
    stale = false;
    await extension.command("delete").handler("", ctx);

    assert.equal(shutdowns, 2);
    await assert.rejects(readFile(sessionFile), { code: "ENOENT" });
    assert.deepEqual(
      notices,
      mode === "tui"
        ? []
        : ["Exiting Pi.", "Started a new session.", "Deleted this session. Exiting Pi."],
    );
  }
});
