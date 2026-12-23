import {
  BACKGROUND_CONTEXT as context,
  type Ctx,
  idOf,
  type PiRoamPrincipal,
  type Reference,
  type SessionId,
  sessionOf,
  until,
  type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { Machine, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
  ids,
  owner,
  type PagePerson,
  type TestServer,
  testServer,
  thingsStore,
  within,
} from "@earendil-works/pi-roam/v1/testing";
import { Coding } from "../contract.ts";

const BY = { kind: "plugin", plugin: ids.plugin("test.maker") } as const;

export type RoamWorld = {
  server: TestServer;
  readonly project: WorkspaceId;
  readonly session: SessionId;
  readonly owner: PagePerson;
};

export async function roamWorld(plugin: string, folder: string): Promise<RoamWorld> {
  const server = await testServer({ plugins: [plugin] }, context);
  const made = await server.host.root(async (ctx) => {
    const things = await thingsStore(server.host, ctx);
    const one = await ctx.get(OneThing, { kind: ThisDevice.name });
    const thing = await until(one.thing, (id) => id !== "", within("This device", ctx));
    const machine = idOf(Machine, { thing, kind: ThisDevice.name, implements: Machine.name });
    const project = await things.makeWorkspace(
      { kind: Project.name, workspace: things.pi, name: "shop", input: { folder }, by: BY },
      ctx,
    );
    const location = { kind: "folder", location: { machine, folder } };
    const session = await things.makeWorkspace(
      { kind: SessionWorkspace.name, workspace: project, name: "Fix", input: { location }, by: BY },
      ctx,
    );
    return { project, session: sessionOf(session) };
  }, context);
  return { server, ...made, owner: await owner(server, context) };
}

export function asPerson<T>(
  world: RoamWorld,
  principal: PiRoamPrincipal,
  use: (coding: Reference<typeof Coding>, ctx: Ctx) => Promise<T>,
): Promise<T> {
  return world.server.host.root(
    async (ctx) => use(await ctx.get(Coding, { session: world.session }), ctx),
    context,
    { principal },
  );
}
