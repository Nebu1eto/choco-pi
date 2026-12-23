import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, readlink, realpath, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  BACKGROUND_CONTEXT as context,
  checkValue,
  type JsonValue,
  obj,
  Validator,
} from "@earendil-works/pi-roam/v1";
import type { CodingView, MessageTiming } from "../../coding-view.ts";
import { withOwnNode } from "../../launcher.ts";
import { asPerson, type RoamWorld, roamWorld } from "../roam-world.ts";
import { scriptedModel } from "./scripted-model.ts";

const runFile = promisify(execFile);
const PLUGIN = await realpath(fileURLToPath(new URL("../..", import.meta.url)));
const LAUNCHER = path.resolve(PLUGIN, "../../bin/choco-pi");
const ROOT = await realpath(
  process.env.CHOCO_PI_ROAM_E2E_ROOT ?? path.join(homedir(), ".choco-pi-roam-e2e"),
);
const AGENT = path.join(ROOT, "choco", "agent");
const WORK = path.join(ROOT, "work", "bridge");
const [provider = "scripted", model = "scripted"] = process.argv.slice(2);
const TURN_MS = provider === "scripted" ? 30_000 : 300_000;

type Fields = { [field: string]: JsonValue };
const isFields = new Validator<Fields>(obj({}, { open: true }), {}, (value) => {
  return checkValue(obj({}, { open: true }), value) === undefined;
}).check;

async function fieldsOf(file: string): Promise<Fields> {
  const value: unknown = JSON.parse(await readFile(file, "utf8"));
  assert.ok(isFields(value), file);
  return value;
}

async function change(file: string, edit: (fields: Fields) => Fields): Promise<void> {
  const fields = await fieldsOf(file);
  await writeFile(file, `${JSON.stringify(edit(fields), null, 2)}\n`, { mode: 0o600 });
}

async function start(world: RoamWorld): Promise<void> {
  await asPerson(world, world.owner, (coding, ctx) => coding.start({}, ctx));
}

async function send(world: RoamWorld, text: string, timing: MessageTiming = "now"): Promise<void> {
  await asPerson(world, world.owner, (coding, ctx) => coding.send({ text, timing }, ctx));
}

async function view(world: RoamWorld): Promise<CodingView> {
  return asPerson(world, world.owner, async (coding) => {
    for (;;) {
      const value = coding.view.value;
      if (value !== undefined) return value;
      await delay(20);
    }
  });
}

async function when(
  world: RoamWorld,
  what: string,
  done: (view: CodingView) => boolean,
): Promise<CodingView> {
  const end = Date.now() + TURN_MS;
  let now = await view(world);
  while (!done(now)) {
    if (Date.now() > end) assert.fail(`${what} did not happen: ${JSON.stringify(now)}`);
    await delay(100);
    now = await view(world);
  }
  return now;
}

async function settled(world: RoamWorld): Promise<void> {
  const { status } = await when(
    world,
    "the run's end",
    ({ status: { kind } }) => kind === "ready" || kind === "failed",
  );
  assert.deepEqual(status, { kind: "ready" });
}

async function folderOf(pid: number): Promise<string | undefined> {
  if (process.platform === "linux") return readlink(`/proc/${pid}/cwd`).catch(() => undefined);
  const { stdout } = await runFile("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"]).catch(
    () => ({ stdout: "" }),
  );
  return stdout
    .split("\n")
    .find((line) => line.startsWith("n"))
    ?.slice(1);
}

async function processes(): Promise<number[]> {
  const { stdout } = await runFile("ps", ["-A", "-o", "pid=,command="]);
  const lines = stdout.split("\n").filter((line) => /\bpi(\s*$|\s.*--mode rpc)/.test(line));
  const pids: number[] = [];
  for (const line of lines) {
    const pid = Number(line.trim().split(/\s+/)[0]);
    if ((await folderOf(pid)) === WORK) pids.push(pid);
  }
  return pids;
}

async function sessionFile(): Promise<string> {
  const { stdout } = await runFile("find", [
    path.join(AGENT, "sessions"),
    "-name",
    "*.jsonl",
    "-newer",
    path.join(WORK, "started"),
  ]);
  const files = stdout.split("\n").filter(Boolean);
  assert.equal(files.length, 1, `one session file, not ${files.length}`);
  return files[0] ?? "";
}

async function saved(text: string): Promise<void> {
  const end = Date.now() + TURN_MS;
  while (!(await readFile(await sessionFile(), "utf8")).includes(text)) {
    if (Date.now() > end) assert.fail(`choco-pi did not save: ${text}`);
    await delay(20);
  }
}

const count = (text: string, part: string): number => text.split(part).length - 1;

async function lastAnswer(): Promise<string> {
  const lines = (await readFile(await sessionFile(), "utf8")).split("\n").filter(Boolean);
  return lines.findLast((line) => line.includes('"role":"assistant"')) ?? "";
}

const passed = (what: string): void => {
  process.stdout.write(`ok  ${what}\n`);
};

async function expiry(): Promise<number> {
  const login = (await fieldsOf(path.join(AGENT, "auth.json")))[provider];
  return isFields(login) ? Number(login.expires) : Number.NaN;
}

async function realModelChecks(): Promise<void> {
  await writeFile(path.join(WORK, "calc.mjs"), "export const add = (a, b) => a - b;\n");
  await writeFile(
    path.join(WORK, "calc.test.mjs"),
    'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { add } from "./calc.mjs";\ntest("adds", () => assert.equal(add(2, 3), 5));\n',
  );
  await send(world, "Run node --test here, fix the bug it shows in calc.mjs, and run it again.");
  await when(world, "the run", ({ status }) => status.kind === "running");
  await send(world, "Also write a file NOTES.md that says what was wrong.", "steer");
  await settled(world);
  await runFile(process.execPath, ["--test"], { cwd: WORK });
  assert.ok((await readFile(path.join(WORK, "NOTES.md"), "utf8")).length > 0);
  passed("the model fixes a failing test and follows a message sent meanwhile");

  await send(world, "Start the command sleep 20 as a managed background shell, then stop talking.");
  await when(world, "the background shell", ({ background }) => background === 1);
  await when(
    world,
    "its end",
    ({ background, status }) => background === 0 && status.kind === "ready",
  );
  passed("background work is shown until it ends");

  await change(path.join(AGENT, "auth.json"), (fields) => {
    const login = fields[provider];
    assert.ok(isFields(login) && login.type === "oauth", "a subscription sign-in");
    return { ...fields, [provider]: { ...login, expires: Date.now() - 1 } };
  });
  await asPerson(world, world.owner, (coding, ctx) => coding.restart({}, ctx));
  await send(world, "Answer only with ok.");
  await settled(world);
  assert.ok((await expiry()) > Date.now(), "the login was refreshed");
  passed("an expired login is refreshed without signing in again");
}

const scripted = provider === "scripted" ? await scriptedModel() : undefined;
if (scripted !== undefined) {
  const own = {
    baseUrl: `http://127.0.0.1:${scripted.port}/v1`,
    api: "openai-completions",
    apiKey: "none",
    models: [{ id: "scripted" }],
  } satisfies Fields;
  await change(path.join(AGENT, "models.json"), (fields) => {
    const { providers } = fields;
    const others: Fields = isFields(providers) ? providers : {};
    return { ...fields, providers: { ...others, scripted: own } };
  });
}
await change(path.join(AGENT, "settings.json"), (fields) => ({
  ...fields,
  defaultProvider: provider,
  defaultModel: model,
}));
await rm(WORK, { recursive: true, force: true });
await mkdir(WORK, { recursive: true });
await writeFile(path.join(WORK, "started"), "");
await delay(1_100);
process.env.HOME = path.join(ROOT, "home");
process.env.CHOCO_PI_HOME = path.join(ROOT, "choco");
process.env.PI_CU_SOCKET_PATH = path.join(ROOT, "no-helper.sock");

const world = await roamWorld(PLUGIN, WORK);
try {
  await start(world);
  await send(world, "Remember this: the codeword is marmalade. Answer only with ok.");
  await settled(world);
  assert.equal((await processes()).length, 1);
  passed("a message runs in one choco-pi process");

  const file = await sessionFile();
  const refusal = async (): Promise<string> => {
    try {
      const opening = runFile(LAUNCHER, ["-p", "--session", file, "hello"], {
        cwd: WORK,
        env: { ...process.env, PATH: withOwnNode(process.env.PATH ?? "") },
      });
      opening.child.stdin?.end();
      await opening;
      return "accepted";
    } catch (error) {
      return String(error);
    }
  };
  assert.match(await refusal(), /open in Pi Roam/);
  passed("a terminal cannot open the session meanwhile");

  await send(world, "SLOW: count from 1 to 400 in words, one per line, without any tools.");
  await when(world, "the run", ({ status }) => status.kind === "running");
  await send(world, "Stop at ten.", "after");
  await when(world, "the queue", ({ queue }) => queue.followUp.length === 1);
  const queue = await asPerson(world, world.owner, (coding, ctx) => coding.interrupt({}, ctx));
  assert.deepEqual(queue.followUp, ["Stop at ten."]);
  await settled(world);
  passed("interrupting stops the run and returns the queued message");

  await send(world, "SLOW: count from 1 to 400 in words again, one per line, without any tools.");
  await when(world, "the run", ({ status }) => status.kind === "running");
  await saved("in words again");
  for (const pid of await processes()) process.kill(pid, "SIGKILL");
  const crashed = await when(world, "the crash", ({ status }) => status.kind === "failed");
  assert.equal(crashed.interrupted, true);
  await start(world);
  assert.equal((await processes()).length, 1);
  assert.equal(count(await readFile(await sessionFile(), "utf8"), "in words again"), 1);
  passed("a crash is shown, and starting again resends nothing");

  await send(world, "SLOW: count from 1 to 400 in words a third time, without any tools.");
  await when(world, "the run", ({ status }) => status.kind === "running");
  world.server = await world.server.restart(context);
  assert.equal((await processes()).length, 0);
  assert.equal((await when(world, "the link", ({ folder }) => folder !== null)).interrupted, true);
  await send(world, "RECALL: what is the codeword? Answer with that one word.");
  await settled(world);
  assert.equal((await processes()).length, 1);
  assert.match(await lastAnswer(), /marmalade/i);
  passed("after a server restart the same session continues with its history");

  if (provider !== "scripted") await realModelChecks();
} finally {
  await world.server.close(context);
  scripted?.close();
}
assert.deepEqual(await processes(), []);
passed("no choco-pi process is left");
