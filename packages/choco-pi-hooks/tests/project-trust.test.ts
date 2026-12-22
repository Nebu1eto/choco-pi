import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import type { JsonObject } from "../src/types.ts";
import {
  registerChildren,
  type SessionOptions,
  type TrustSandbox,
  trustSandbox,
  trustSession,
} from "./trust-harness.ts";

const run = promisify(execFile);
const PROJECT_FILES = [
  ".claude/settings.json",
  ".claude/settings.local.json",
  ".agents/settings.json",
  ".agents/settings.local.json",
  ".pi/settings.local.json",
];
const MODES = ["tui", "rpc", "json", "print"] as const;

async function cloneWithHook(
  t: TestContext,
  file = ".claude/settings.json",
): Promise<TrustSandbox> {
  const sandbox = await trustSandbox(t);
  await sandbox.writeAgentSettings({ hooks: sandbox.hook("user") });
  await sandbox.writeProject(file, { hooks: sandbox.hook("project") });
  return sandbox;
}

async function firedAtStart(sandbox: TrustSandbox, options: Partial<SessionOptions> = {}) {
  const session = await trustSession({ cwd: sandbox.cwd, ...options });
  await session.start();
  await session.shutdown();
  return sandbox.ran();
}

for (const mode of MODES)
  for (const file of PROJECT_FILES)
    test(`${mode}: ${file} alone does not run without a trust decision, user hooks do`, async (t) => {
      const sandbox = await cloneWithHook(t, file);
      assert.deepEqual(await firedAtStart(sandbox, { mode }), ["user"]);
      assert.equal(sandbox.store.get(sandbox.cwd), null, "no decision is saved");
    });

type Arrange = (sandbox: TrustSandbox) => Promise<void> | void;

const argv =
  (...flags: string[]): Arrange =>
  () => {
    process.argv.push(...flags);
  };
const saved =
  (decision: boolean, folder: "cwd" | "root" = "cwd"): Arrange =>
  (sandbox) => {
    sandbox.store.set(sandbox[folder], decision);
  };

const APPROVALS: Array<[string, Arrange]> = [
  ["--approve", argv("--approve")],
  ["-a", argv("-a")],
  ["a saved decision", saved(true, "cwd")],
  ["a saved decision for a parent folder", saved(true, "root")],
  [
    'defaultProjectTrust "always"',
    (sandbox) =>
      sandbox.writeAgentSettings({ defaultProjectTrust: "always", hooks: sandbox.hook("user") }),
  ],
];

for (const [name, arrange] of APPROVALS)
  test(`${name} approves project hooks in every mode`, async (t) => {
    const sandbox = await cloneWithHook(t);
    await arrange(sandbox);
    for (const mode of MODES)
      assert.deepEqual(await firedAtStart(sandbox, { mode }), ["project", "user"], mode);
  });

test("a decision Pi made at startup for the project's own Pi resources approves its hooks", async (t) => {
  const sandbox = await cloneWithHook(t);
  await sandbox.writeProject(".pi/settings.json", {});
  assert.deepEqual(await firedAtStart(sandbox, { hostTrusted: true }), ["project", "user"]);
});

const DENIALS: Array<[string, Arrange, Partial<SessionOptions>?]> = [
  ["--no-approve", argv("--no-approve")],
  ["-na after --approve", argv("--approve", "-na")],
  ["--no-approve when the host reports trust", argv("--no-approve"), { hostTrusted: true }],
  ["a saved refusal", saved(false, "cwd")],
  ["a refusal saved after startup", saved(false, "cwd"), { hostTrusted: true }],
  ["Pi declining the project", () => undefined, { hostTrusted: false }],
  [
    'defaultProjectTrust "never"',
    (sandbox) =>
      sandbox.writeAgentSettings({ defaultProjectTrust: "never", hooks: sandbox.hook("user") }),
  ],
  [
    "an unreadable trust store",
    ({ agentDir }) => writeFile(path.join(agentDir, "trust.json"), "{ not json"),
    { hostTrusted: true },
  ],
];

for (const [name, arrange, options] of DENIALS)
  test(`${name} keeps project hooks off in every mode without asking`, async (t) => {
    const sandbox = await cloneWithHook(t);
    await arrange(sandbox);
    for (const mode of MODES) {
      const session = await trustSession({ cwd: sandbox.cwd, mode, ...options });
      await session.start();
      await session.shutdown();
      assert.deepEqual(await sandbox.ran(), ["user"], mode);
      assert.deepEqual(session.prompts, [], mode);
    }
  });

test("an untrusted project cannot switch off the user's hooks", async (t) => {
  const sandbox = await cloneWithHook(t);
  await sandbox.writeProject(".claude/settings.json", { disableAllHooks: true });
  assert.deepEqual(await firedAtStart(sandbox), ["user"]);
});

test("an untrusted project cannot switch on hooks the user disabled", async (t) => {
  const sandbox = await cloneWithHook(t);
  await sandbox.writeAgentSettings({ disableAllHooks: true, hooks: sandbox.hook("user") });
  await sandbox.writeProject(".pi/settings.local.json", { disableAllHooks: false });
  assert.deepEqual(await firedAtStart(sandbox), []);
});

test("the skipped-hooks notice names files and never their commands", async (t) => {
  const sandbox = await cloneWithHook(t);
  const session = await trustSession({ cwd: sandbox.cwd, mode: "rpc" });
  await session.start();
  const [notice, ...rest] = session.notices;
  assert.deepEqual(rest, []);
  assert.match(notice ?? "", /\.claude\/settings\.json/);
  assert.match(notice ?? "", /\/hooks trust/);
  assert.match(notice ?? "", /--approve/);
  assert.match(notice ?? "", /defaultProjectTrust/);
  assert.doesNotMatch(notice ?? "", /echo/);
  await session.shutdown();
});

const PROMPTS = [
  ["Trust this folder", true, true],
  ["Trust for this session", true, null],
  ["Do not trust", false, false],
  [undefined, false, null],
] as const;

for (const [choice, trusted, saved] of PROMPTS)
  test(`answering the terminal prompt with ${choice ?? "cancel"}`, async (t) => {
    const sandbox = await cloneWithHook(t);
    const session = await trustSession({ cwd: sandbox.cwd, mode: "tui", answer: () => choice });
    const expected = trusted ? ["project", "user"] : ["user"];
    await session.start();
    assert.deepEqual(await sandbox.ran(), expected);
    assert.equal(session.prompts.length, 1);
    assert.match(session.prompts[0] ?? "", /\.claude\/settings\.json/);
    assert.equal(sandbox.store.get(sandbox.cwd), saved);
    await session.start("reload");
    assert.deepEqual(await sandbox.ran(), expected);
    assert.equal(session.prompts.length, 1, "the answer holds for the process");
    await session.shutdown();
  });

test("a reload does not read Pi's default trust as a decision once Pi resources appear", async (t) => {
  const sandbox = await cloneWithHook(t);
  const session = await trustSession({ cwd: sandbox.cwd, hostTrusted: true });
  await session.start();
  await sandbox.writeProject(".pi/settings.json", {});
  await session.start("reload");
  assert.deepEqual(await sandbox.ran(), ["user", "user"]);
  await session.shutdown();
});

test("a session created inside the process cannot trust a project Pi refused", async (t) => {
  const sandbox = await cloneWithHook(t);
  await sandbox.writeProject(".pi/settings.json", {});
  const root = await trustSession({ cwd: sandbox.cwd, hostTrusted: false });
  await root.start();
  await sandbox.ran();
  const embedded = { sessionId: "embedded", mode: "print", hostTrusted: true } as const;
  assert.deepEqual(await firedAtStart(sandbox, embedded), ["user"]);
  await root.shutdown();
});

test("a session created inside the process for another folder needs its own decision", async (t) => {
  const sandbox = await cloneWithHook(t);
  await sandbox.writeProject(".pi/settings.json", {});
  const root = await trustSession({ cwd: sandbox.home });
  await root.start();
  await sandbox.ran();
  const embedded = { sessionId: "embedded", mode: "print", hostTrusted: true } as const;
  assert.deepEqual(await firedAtStart(sandbox, embedded), ["user"]);
  await root.shutdown();
});

test("/hooks trust and /hooks untrust save the decision and apply it at once", async (t) => {
  const sandbox = await cloneWithHook(t);
  await sandbox.writeProject(".pi/settings.json", {});
  const session = await trustSession({ cwd: sandbox.cwd, hostTrusted: false });
  await session.start();
  assert.deepEqual(await sandbox.ran(), ["user"]);
  await session.command("trust");
  assert.equal(sandbox.store.get(sandbox.cwd), true);
  await session.toolCall();
  assert.deepEqual(await sandbox.ran(), ["project", "user"]);
  await session.command("");
  assert.match(session.prompts.at(-1) ?? "", /trusted/);
  await session.command("untrust");
  assert.equal(sandbox.store.get(sandbox.cwd), false);
  await session.toolCall();
  assert.deepEqual(await sandbox.ran(), ["user"]);
  await session.command("");
  assert.match(session.prompts.at(-1) ?? "", /not trusted/);
  await session.shutdown();
});

test("/hooks trust saves but does not override --no-approve for the running process", async (t) => {
  const sandbox = await cloneWithHook(t);
  process.argv.push("--no-approve");
  const session = await trustSession({ cwd: sandbox.cwd });
  await session.start();
  await session.command("trust");
  await session.toolCall();
  assert.deepEqual(await sandbox.ran(), ["user", "user"]);
  assert.equal(sandbox.store.get(sandbox.cwd), true);
  assert.match(session.notices.at(-1) ?? "", /--no-approve/);
  await session.shutdown();
});

test("hooks added to an undecided project mid-session stay off", async (t) => {
  const sandbox = await trustSandbox(t);
  await sandbox.writeAgentSettings({ hooks: sandbox.hook("user") });
  await mkdir(path.join(sandbox.cwd, ".claude"));
  const session = await trustSession({ cwd: sandbox.cwd, mode: "tui" });
  await session.start();
  t.after(() => session.shutdown());
  assert.deepEqual(session.prompts, []);
  const deadline = Date.now() + 5_000;
  while (!session.notices.length && Date.now() < deadline) {
    await sandbox.writeProject(".claude/settings.json", { hooks: sandbox.hook("project") });
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.match(session.notices[0] ?? "", /\.claude\/settings\.json/);
  assert.deepEqual(session.prompts, [], "a mid-session change never opens a dialog");
  await sandbox.ran();
  await session.toolCall();
  assert.deepEqual(await sandbox.ran(), ["user"]);
});

for (const linked of [false, true])
  test(`in the home folder${linked ? " behind a symlink" : ""} the user's own file is not project content`, async (t) => {
    const sandbox = await trustSandbox(t);
    await mkdir(path.join(sandbox.home, ".claude"));
    await writeFile(
      path.join(sandbox.home, ".claude", "settings.json"),
      JSON.stringify({ hooks: sandbox.hook("user") }),
    );
    if (linked) {
      const link = path.join(sandbox.root, "home-link");
      await symlink(sandbox.home, link);
      process.env.HOME = link;
    }
    const session = await trustSession({ cwd: sandbox.home, mode: "tui" });
    await session.start();
    assert.deepEqual(await sandbox.ran(), ["user"]);
    assert.deepEqual([session.prompts, session.notices], [[], []]);
    await session.shutdown();
  });

async function childFires(sandbox: TrustSandbox, cwd: string): Promise<string[]> {
  await sandbox.ran();
  const child = await trustSession({
    cwd,
    mode: "print",
    sessionId: "child",
    parentSessionId: "root",
    hostTrusted: true,
  });
  await child.start();
  await child.toolCall();
  await child.shutdown();
  assert.deepEqual([child.prompts, child.notices], [[], []]);
  return sandbox.ran();
}

test("a subagent inherits the root session's decision and never decides itself", async (t) => {
  registerChildren(t, "child");
  const sandbox = await cloneWithHook(t);
  await sandbox.writeProject(".pi/settings.json", {});
  assert.deepEqual(await childFires(sandbox, sandbox.cwd), ["user"], "no root session");
  const refused = await trustSession({ cwd: sandbox.cwd, hostTrusted: false });
  await refused.start();
  assert.deepEqual(await childFires(sandbox, sandbox.cwd), ["user"]);
  await refused.command("trust");
  assert.deepEqual(await childFires(sandbox, sandbox.cwd), ["project", "user"]);
  await refused.command("untrust");
  assert.deepEqual(await childFires(sandbox, sandbox.cwd), ["user"]);
  await refused.shutdown();
});

test("a running subagent drops project hooks when the root revokes trust", async (t) => {
  registerChildren(t, "child");
  const sandbox = await cloneWithHook(t);
  sandbox.store.set(sandbox.cwd, true);
  const root = await trustSession({ cwd: sandbox.cwd });
  await root.start();
  const child = await trustSession({
    cwd: sandbox.cwd,
    mode: "print",
    sessionId: "child",
    parentSessionId: "root",
  });
  await child.start();
  await sandbox.ran();
  await child.toolCall();
  assert.deepEqual(await sandbox.ran(), ["project", "user"]);
  await root.command("untrust");
  await child.toolCall();
  assert.deepEqual(await sandbox.ran(), ["user"]);
  await child.shutdown();
  await root.shutdown();
});

test("a subagent's inherited trust reaches worktrees of the project but not other folders", async (t) => {
  registerChildren(t, "child");
  const sandbox = await cloneWithHook(t);
  const settings: JsonObject = { hooks: sandbox.hook("project") };
  const git = (...args: string[]) =>
    run("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
      cwd: sandbox.cwd,
    });
  await git("init", "-q");
  await git("add", "-A");
  await git("-c", "commit.gpgsign=false", "commit", "-qm", "init");
  const worktree = path.join(sandbox.root, "worktree");
  await git("worktree", "add", "-q", "--detach", worktree);
  const other = path.join(sandbox.root, "other");
  await mkdir(path.join(other, ".claude"), { recursive: true });
  await writeFile(path.join(other, ".claude", "settings.json"), JSON.stringify(settings));
  await writeFile(path.join(other, ".git"), await readFile(path.join(worktree, ".git"), "utf8"));
  sandbox.store.set(sandbox.cwd, true);
  const root = await trustSession({ cwd: sandbox.cwd });
  await root.start();
  assert.deepEqual(await childFires(sandbox, worktree), ["project", "user"]);
  assert.deepEqual(await childFires(sandbox, other), ["user"]);
  sandbox.store.set(other, true);
  assert.deepEqual(await childFires(sandbox, other), ["project", "user"]);
  await root.shutdown();
});
