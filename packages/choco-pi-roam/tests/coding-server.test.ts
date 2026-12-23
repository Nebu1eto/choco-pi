import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  BACKGROUND_CONTEXT as context,
  type Ctx,
  type Reference,
  type SessionId,
  until,
} from "@earendil-works/pi-roam/v1";
import { ids, person, thingsStore, within } from "@earendil-works/pi-roam/v1/testing";
import type { CodingView } from "../coding-view.ts";
import { CodingStarts } from "../contract.ts";
import { Delegation } from "../tools-contract.ts";
import { asPerson, type RoamWorld, roamWorld } from "./roam-world.ts";

const PACKAGE = fileURLToPath(new URL("..", import.meta.url));
const FAKE = fileURLToPath(new URL("fake-choco-pi.ts", import.meta.url));

type World = RoamWorld & { readonly plugin: string; lines(): Promise<string[]> };

async function installedPlugin(root: string): Promise<string> {
  const plugin = path.join(root, "packages", "choco-pi-roam");
  await cp(PACKAGE, plugin, {
    recursive: true,
    filter: (source) => !/\/(node_modules|tests)(\/|$)/.test(source.slice(PACKAGE.length - 1)),
  });
  await mkdir(path.join(root, "bin"));
  const run = [process.execPath, FAKE, path.join(root, "log"), path.join(root, "session.jsonl")];
  await writeFile(
    path.join(root, "bin", "choco-pi"),
    `#!/bin/sh\nexec ${run.map((part) => `'${part}'`).join(" ")} "$@"\n`,
    { mode: 0o755 },
  );
  await writeFile(path.join(root, "log"), "");
  return plugin;
}

async function world(t: test.TestContext): Promise<World> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "choco-pi-roam-server-")));
  const plugin = await installedPlugin(root);
  const roam = await roamWorld(plugin, root);
  const w: World = {
    ...roam,
    plugin,
    lines: async () => (await readFile(path.join(root, "log"), "utf8")).split("\n").filter(Boolean),
  };
  t.after(async () => {
    await w.server.close(context);
    await rm(root, { recursive: true, force: true });
  });
  return w;
}

function viewWhen(w: World, done: (view: CodingView) => boolean): Promise<CodingView> {
  return asPerson(w, w.owner, async (coding, ctx) => {
    const view = await until(
      coding.view,
      (value) => value !== undefined && done(value),
      within("the coding view", ctx),
    );
    assert.ok(view !== undefined);
    return view;
  });
}

test("an owner runs choco-pi in the session's folder, and nobody else can", async (t) => {
  const w = await world(t);
  const ann = await person(w.server, { name: "Ann", in: [w.project] }, context);
  await assert.rejects(asPerson(w, ann, (coding, ctx) => coding.start({}, ctx)));
  assert.deepEqual(await w.lines(), []);
  await asPerson(w, w.owner, async (coding, ctx) => {
    await coding.start({}, ctx);
    await coding.send({ text: "hello", timing: "now" }, ctx);
  });
  const view = await viewWhen(w, ({ status }) => status.kind === "ready");
  assert.equal(view.folder, path.dirname(path.dirname(w.plugin)));
  assert.deepEqual(await w.lines(), ["start --mode rpc", "prompt hello"]);
});

test("a server restart in the middle of a run resumes the session as interrupted", async (t) => {
  const w = await world(t);
  await asPerson(w, w.owner, async (coding, ctx) => {
    await coding.start({}, ctx);
    await coding.send({ text: "work forever", timing: "now" }, ctx);
  });
  await viewWhen(w, ({ status }) => status.kind === "running");
  w.server = await w.server.restart(context);
  const view = await viewWhen(w, ({ folder }) => folder !== null);
  assert.equal(view.status.kind, "stopped");
  assert.equal(view.interrupted, true);
  await asPerson(w, w.owner, (coding, ctx) => coding.start({}, ctx));
  const lines = await w.lines();
  assert.deepEqual(lines.slice(0, 3), ["start --mode rpc", "prompt work forever", "exit"]);
  assert.match(lines[3] ?? "", /^start --mode rpc --session .*session\.jsonl$/);
  assert.equal(lines.length, 4);
});

test("a plugin reload ends the old process before anything starts again", async (t) => {
  const w = await world(t);
  await asPerson(w, w.owner, (coding, ctx) => coding.start({}, ctx));
  const file = path.join(w.plugin, "server.ts");
  await writeFile(file, `${await readFile(file, "utf8")}\nexport const RELOADED = 1;\n`);
  await until(
    w.server.plugins,
    (marks) => marks.dirty.includes(ids.pluginPath(path.basename(w.plugin))),
    within("the edit", context),
  );
  await w.server.apply(context);
  await viewWhen(w, ({ status, folder }) => status.kind === "stopped" && folder !== null);
  await asPerson(w, w.owner, (coding, ctx) => coding.start({}, ctx));
  const lines = await w.lines();
  assert.deepEqual(lines.slice(0, 2), ["start --mode rpc", "exit"]);
  assert.match(lines[2] ?? "", /^start --mode rpc --session/);
});

test("archiving the session ends its process", async (t) => {
  const w = await world(t);
  await asPerson(w, w.owner, (coding, ctx) => coding.start({}, ctx));
  await w.server.host.root(async (ctx) => {
    const things = await thingsStore(w.server.host, ctx);
    await things.setArchived({ parent: w.project, workspace: w.session, archived: true }, ctx);
  }, context);
  for (let tries = 0; tries < 200 && (await w.lines()).length < 2; tries += 1) await delay(50);
  assert.deepEqual(await w.lines(), ["start --mode rpc", "exit"]);
  assert.deepEqual(w.server.errors, []);
});

test("an owner's page follows the conversation, newest message first", async (t) => {
  const w = await world(t);
  const rows = await asPerson(w, w.owner, async (coding, ctx) => {
    await coding.start({}, ctx);
    await coding.send({ text: "talk", timing: "now" }, ctx);
    const list = await until(
      coding.rows,
      (value) => value !== undefined && value.rows.length > 1,
      within("the transcript", ctx),
    );
    return list?.rows.map(({ kind, text }) => [kind, text]);
  });
  assert.deepEqual(rows, [
    ["answer", "Hi."],
    ["user", "talk"],
  ]);
});

test("only an owner makes a session that works in a chosen folder", async (t) => {
  const w = await world(t);
  const ann = await person(w.server, { name: "Ann", in: [w.project] }, context);
  const folder = path.dirname(path.dirname(w.plugin));
  const make = (principal: typeof ann) =>
    w.server.host.root(
      async (ctx) => {
        const starts = await ctx.get(CodingStarts, {});
        await until(starts.device, (machine) => machine !== null, within("This device", ctx));
        return starts.make({ place: w.project, folder }, ctx);
      },
      context,
      { principal },
    );
  await assert.rejects(make(ann));
  const { session } = await make(w.owner);
  const own = { ...w, session };
  await asPerson(own, w.owner, (coding, ctx) => coding.start({}, ctx));
  assert.equal((await viewWhen(own, ({ status }) => status.kind === "ready")).folder, folder);
});

test("a task from Pi Roam's agent reaches choco-pi only after an owner allows it", async (t) => {
  const w = await world(t);
  const asAgents = <T>(
    session: SessionId,
    use: (tasks: Reference<typeof Delegation>, ctx: Ctx) => Promise<T>,
  ) =>
    w.server.host.root(
      async (ctx) => use(await ctx.get(Delegation, { session: w.session }), ctx),
      context,
      { principal: { kind: "worker", session } },
    );
  const other = ids.session("other");
  await assert.rejects(asAgents(other, (tasks, ctx) => tasks.propose({ task: "talk" }, ctx)));
  for (const allow of [false, true]) {
    await asAgents(w.session, (tasks, ctx) => tasks.propose({ task: "talk" }, ctx));
    const { proposal } = await viewWhen(w, (view) => view.proposal !== null);
    assert.equal(proposal?.task, "talk");
    assert.ok(!(await w.lines()).some((line) => line.startsWith("prompt")));
    await asPerson(w, w.owner, (coding, ctx) => coding.decide({ id: proposal.id, allow }, ctx));
    const { state } = await asAgents(w.session, (tasks, ctx) => tasks.progress({}, ctx));
    assert.ok(allow ? state === "working" || state === "done" : state === "declined");
  }
  const outcome = async () => {
    await viewWhen(w, ({ status }) => status.kind === "ready");
    return asAgents(w.session, (tasks, ctx) => tasks.progress({}, ctx));
  };
  assert.deepEqual(await outcome(), { state: "done", answer: "Task done." });
  await asPerson(w, w.owner, (coding, ctx) => coding.send({ text: "talk", timing: "now" }, ctx));
  assert.deepEqual(await outcome(), { state: "done", answer: "Task done." });
  assert.ok((await w.lines()).some((line) => line.includes("the owner allowed it")));
});
