import {
  type CallerKey,
  type Ctx,
  type FacetHost,
  type PiRoamPrincipal,
  type SessionId,
  until,
} from "@earendil-works/pi-roam/v1";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { admitOwner, callerKey, SessionAccess, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentKind } from "@earendil-works/pi-roam/v1/sessions";
import { type CodingHost, RunningCodingHost } from "./coding-host.ts";
import type { CodingSession } from "./coding-session.ts";
import { Coding } from "./contract.ts";
import { refusal } from "./messages.ts";

async function sessionFolder(session: SessionId, key: CallerKey, ctx: Ctx): Promise<string> {
  const access = await ctx.get(SessionAccess, { session, callerKey: key });
  const things = await ctx.get(Things, {});
  try {
    const answer = await until(access.answer, (value) => value !== undefined, ctx);
    if (answer === null) throw refusal("this session is archived or gone");
    const agent = await ctx.get(AgentKind.contract, {
      workspace: session,
      thing: answer.agentThing,
    });
    try {
      const location = await until(agent.location, (value) => value !== undefined, ctx);
      if (location === null) throw refusal("this session works in no folder");
      const machine = await things.answerOf(
        { workspace: session, thing: location.machine, callerKey: key },
        ctx,
      );
      if (machine?.kind !== ThisDevice.name)
        throw refusal("this session works on another machine; only This device is supported");
      return location.folder;
    } finally {
      agent.release();
    }
  } finally {
    access.release();
    things.release();
  }
}

async function refusable<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (cause) {
    throw refusal(cause instanceof Error ? cause.message : String(cause));
  }
}

export function serveCoding(host: FacetHost<PiRoamPrincipal>): void {
  host.serve(
    Coding,
    ({ session }, principal, _admitted, self) => {
      const running = self.registry(RunningCodingHost);
      const live = (): CodingHost => {
        if (running.value.kind === "live") return running.value.host;
        throw refusal("the plugin is starting; try again");
      };
      const linked = (): CodingSession => {
        const coding = live().coding(session);
        if (coding === undefined) throw refusal("not started in this session yet");
        return coding;
      };
      const start = async (ctx: Ctx): Promise<null> => {
        const current = live();
        const coding =
          current.coding(session) ??
          current.link(session, await sessionFolder(session, callerKey(principal), ctx));
        await refusable(coding.start());
        return null;
      };
      return {
        view: self.follow(async (observer, ctx) => {
          const current = await until(running, (value) => value.kind === "live", ctx);
          if (current.kind !== "live") throw refusal("the plugin is starting");
          const { host: codingHost } = current;
          const detach = codingHost.watch(session, () => {
            const value = codingHost.view(session);
            observer.advance({ kind: "value", value, ops: [["r", value]], retired: false }, ctx);
          });
          return { value: codingHost.view(session), detach };
        }),
        start: (_args, ctx) => start(ctx),
        send: async ({ text, timing }) => {
          await refusable(linked().send(text, timing));
          return null;
        },
        interrupt: () => refusable(linked().interrupt()),
        answer: ({ dialog, answer }) => Promise.resolve(linked().answer(dialog, answer)),
        stop: async () => {
          await refusable(linked().stop());
          return null;
        },
        restart: async () => {
          await refusable(linked().restart());
          return null;
        },
      };
    },
    { admit: admitOwner },
  );
}
