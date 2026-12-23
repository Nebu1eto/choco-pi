import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  BACKGROUND_CONTEXT as context,
  type Ctx,
  idOf,
  type PiRoamPrincipal,
  Request,
  RequestInbox,
  type SessionId,
  sessionOf,
  ThingsList,
  until,
  uuidv7,
  withTicks,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { makeThing, makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import {
  AgentConversation,
  AgentKind,
  SessionWorkspace,
} from "@earendil-works/pi-roam/v1/sessions";
import {
  callAnswer,
  ids,
  owner as machineOwner,
  TEST_MODEL_PROVIDER,
  testModelProvider,
  testServer,
  within,
} from "@earendil-works/pi-roam/v1/testing";
import { ALL_OFF, ChocoToolsKind, type ToolSwitch } from "../tools-contract.ts";

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

const PACKAGE = fileURLToPath(new URL("..", import.meta.url));

type Agent = {
  readonly folder: string;
  send(): Promise<string>;
  settle(allow: boolean): Promise<void>;
  questions(): Promise<number>;
};

async function mainOf(session: SessionId, ctx: Ctx<PiRoamPrincipal>) {
  const things = await ctx.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
  const { rows } = await until(things.list, (list) => list.rows.length > 0, within("agent", ctx));
  const [row] = rows;
  assert.ok(row !== undefined);
  const thing = idOf(AgentKind, row);
  assert.ok(thing !== undefined);
  const agent = await ctx.get(AgentKind.contract, { workspace: session, thing });
  const main = await until(agent.main, (key) => key !== null, within("conversation", ctx));
  assert.ok(main !== null);
  return ctx.get(AgentConversation, { session, conversation: main });
}

async function agentCalling(
  t: test.TestContext,
  on: readonly ToolSwitch[],
  tool: string,
  input: { readonly [name: string]: string },
): Promise<Agent> {
  const folder = await realpath(await mkdtemp(path.join(tmpdir(), "choco-pi-roam-agent-")));
  await mkdir(path.join(folder, "build"));
  await writeFile(path.join(folder, "calc.ts"), "export const add = (a: number) => a;\n");
  const server = await testServer({ plugins: [PACKAGE, TEST_MODEL_PROVIDER] }, context);
  t.after(async () => {
    await server.close(context);
    await rm(folder, { recursive: true, force: true });
  });
  const owner = await machineOwner(server, context);
  const by = { kind: "person", person: owner.person } as const;
  const home = await server.host.root(async (ctx) => {
    const things = await ctx.get(Things, {});
    const pi = await things.pi({}, ctx);
    const project = { workspace: pi, name: "Home", input: { folder: ids.folder(folder) }, by };
    const { workspace } = await makeWorkspace(things, Project, project, ctx);
    if (on.length > 0) {
      const disabled = ALL_OFF.filter((name) => !on.some((wanted) => wanted === name));
      const made = { workspace, name: "choco-pi", input: { disabled }, by };
      await makeThing(things, ChocoToolsKind, made, ctx);
    }
    return workspace;
  }, context);
  const provider = await testModelProvider(
    server,
    { workspace: home, by: owner, script: [callAnswer(tool, input), "Done."] },
    context,
  );
  const session = await server.host.root(async (ctx) => {
    const model = { provider, model: ids.model("faux-1"), thinking: "off" } as const;
    const made = { workspace: home, name: "Errands", input: { model }, by };
    const things = await ctx.get(Things, {});
    return sessionOf((await makeWorkspace(things, SessionWorkspace, made, ctx)).workspace);
  }, context);
  const asOwner = <T>(use: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T> =>
    server.host.root(use, context, { principal: owner });
  return {
    folder,
    send: () =>
      asOwner(async (ctx) => {
        const main = await mainOf(session, ctx);
        await withTicks(main, "send")?.submit(
          { parts: ["Go."], whenBusy: "steer", requestId: uuidv7() },
          ctx,
        );
        const read = withTicks(main, "read");
        assert.ok(read !== undefined);
        const view = await until(
          read.view,
          (now) => JSON.stringify(now).includes('"Done."'),
          within("the answer", ctx),
        );
        return JSON.stringify(view);
      }),
    settle: (allow) =>
      asOwner(async (ctx) => {
        const inbox = await ctx.get(RequestInbox, {});
        for (;;) {
          const before = inbox.revision.value;
          const [row] = (await inbox.actionablePage({ limit: 10 }, ctx)).rows;
          if (row !== undefined) {
            const request = await ctx.get(Request, { request: row.request });
            await request.answer?.({ answer: { allow } }, ctx);
            return;
          }
          await until(inbox.revision, (now) => now !== before, within("the question", ctx));
        }
      }),
    questions: () =>
      asOwner(async (ctx) => {
        const inbox = await ctx.get(RequestInbox, {});
        return (await inbox.actionablePage({ limit: 10 }, ctx)).rows.length;
      }),
  };
}

test("nothing changes for Pi Roam's agent until a switch is on", async (t) => {
  const agent = await agentCalling(t, [], "bash", { command: "rm -rf build" });
  await agent.send();
  assert.equal(await exists(path.join(agent.folder, "build")), false);
  assert.equal(await agent.questions(), 0);
});

test("a risky command waits for a person, and runs only after a yes", async (t) => {
  for (const allow of [false, true]) {
    const agent = await agentCalling(t, ["guard"], "bash", { command: "rm -rf build" });
    const answered = agent.send();
    await agent.settle(allow);
    const conversation = await answered;
    assert.equal(await exists(path.join(agent.folder, "build")), !allow);
    assert.equal(conversation.includes("declined to run this command"), !allow);
  }
});

test("the agent's script reads code through choco-pi", async (t) => {
  const code =
    'return (await tools.chocopi__roam__tools__read_symbol({ path: "calc.ts", symbol: "add" })).text;';
  const agent = await agentCalling(t, ["code_tools"], "codemode", { code });
  assert.match(await agent.send(), /export const add/);
});
