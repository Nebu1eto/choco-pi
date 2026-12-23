import {
  type CallerKey,
  type Ctx,
  type PiRoamPrincipal,
  type SessionId,
  until,
} from "@earendil-works/pi-roam/v1";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { callerKey, SessionAccess, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentKind } from "@earendil-works/pi-roam/v1/sessions";
import type { CodingHost } from "./coding-host.ts";
import type { CodingSession } from "./coding-session.ts";
import { refusable, refusal } from "./messages.ts";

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

function inFolder(coding: CodingSession, folder: string): CodingSession {
  const { folder: linkedTo } = coding.view;
  if (linkedTo === folder) return coding;
  throw refusal(
    `this session moved to ${folder}, but this conversation works in ${linkedTo}. Start a new conversation here, or move the session back.`,
  );
}

export function placedSession(
  session: SessionId,
  principal: PiRoamPrincipal,
  live: () => CodingHost,
) {
  const folderNow = (ctx: Ctx): Promise<string> =>
    sessionFolder(session, callerKey(principal), ctx);
  const linked = (): CodingSession => {
    const coding = live().coding(session);
    if (coding === undefined) throw refusal("not started in this session yet");
    return coding;
  };
  return {
    linked,
    placed: async (ctx: Ctx): Promise<CodingSession> => {
      linked();
      const folder = await folderNow(ctx);
      return inFolder(linked(), folder);
    },
    start: async (ctx: Ctx): Promise<null> => {
      const folder = await folderNow(ctx);
      await refusable(inFolder(live().link(session, folder), folder).start());
      return null;
    },
    startNew: async (ctx: Ctx): Promise<null> => {
      linked();
      const folder = await folderNow(ctx);
      await refusable(linked().startNew(folder));
      return null;
    },
  };
}
