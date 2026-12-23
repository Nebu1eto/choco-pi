import {
  type CallerKey,
  type Context,
  type Ctx,
  type FacetHost,
  type FollowObserver,
  ordered,
  type PiRoamPrincipal,
  type RegistryValue,
  SessionId,
  sortedSplices,
  until,
} from "@earendil-works/pi-roam/v1";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { admitOwner, callerKey, SessionAccess, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentKind } from "@earendil-works/pi-roam/v1/sessions";
import { type CodingHost, RunningCodingHost, type RunningHost } from "./coding-host.ts";
import type { CodingSession } from "./coding-session.ts";
import { type CodingMenu, type CodingView, TranscriptRow } from "./coding-view.ts";
import { Coding } from "./contract.ts";
import { refusal } from "./messages.ts";
import { roamPlugin } from "./plugin.ts";
import { HANDED_OVER } from "./proposals.ts";

const ROWS_PAGE = 60;
const DOCS_REFERENCE = /\s+See:\s+\/.*$/s;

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

async function liveHost(
  running: RegistryValue<RunningHost>,
  context: Context,
): Promise<CodingHost> {
  const current = await until(running, (value) => value.kind === "live", context);
  if (current.kind === "live") return current.host;
  throw refusal("the plugin is starting");
}

async function refusable<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (cause) {
    const why = cause instanceof Error ? cause.message : String(cause);
    throw refusal(why.replace(DOCS_REFERENCE, ""));
  }
}

const NewestFirst = ordered(TranscriptRow, { key: ["at"], direction: "desc" });
const CodingRows = roamPlugin.local("rows", {
  version: 1,
  params: { session: SessionId },
  members: { newestFirst: NewestFirst },
});

function serveRows(host: FacetHost<PiRoamPrincipal>): void {
  host.serve(CodingRows, ({ session }, self) => {
    const running = self.registry(RunningCodingHost);
    return {
      newestFirst: self.ordered(async (observer, ctx) => {
        const coding = await liveHost(running, ctx);
        const read = (): TranscriptRow[] => [...coding.rows(session)].reverse();
        let shown = read();
        const detach = coding.watchRows(session, () => {
          const next = read();
          const ops = sortedSplices(shown, next, NewestFirst);
          shown = next;
          if (ops.length > 0)
            observer.advance({ kind: "value", value: next, ops, retired: false }, ctx);
        });
        return { value: shown, detach };
      }),
    };
  });
}

export function serveCoding(host: FacetHost<PiRoamPrincipal>): void {
  serveRows(host);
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
      const rows = self.list("rows", self.get(CodingRows, { session }).newestFirst, {
        first: ROWS_PAGE,
      });
      const followed = <T extends CodingView | CodingMenu>(read: (codingHost: CodingHost) => T) =>
        self.follow(async (observer: FollowObserver<T>, ctx) => {
          const codingHost = await liveHost(running, ctx);
          let shown = read(codingHost);
          const detach = codingHost.watch(session, () => {
            const value = read(codingHost);
            if (value === shown) return;
            shown = value;
            observer.advance({ kind: "value", value, ops: [["r", value]], retired: false }, ctx);
          });
          return { value: shown, detach };
        });
      const act = async (work: Promise<void>): Promise<null> => {
        await refusable(work);
        return null;
      };
      return {
        rows: rows.value,
        more: async (_args, ctx) => {
          await rows.more(ctx);
          return null;
        },
        view: followed((codingHost) => codingHost.view(session)),
        menu: followed((codingHost) => codingHost.menu(session)),
        start: (_args, ctx) => start(ctx),
        send: ({ text, timing }) => act(linked().send(text, timing)),
        interrupt: () => refusable(linked().interrupt()),
        answer: ({ dialog, answer }) => Promise.resolve(linked().answer(dialog, answer)),
        setModel: ({ provider, id }) => act(linked().setModel(provider, id)),
        setEffort: ({ level }) => act(linked().setEffort(level)),
        stopWork: ({ kind, id }) => act(linked().stopWork(kind, id)),
        trust: () => act(linked().trust()),
        decide: async ({ id, allow }, ctx) => {
          if (allow) await start(ctx);
          const task = live().settleProposal(session, id, allow);
          if (!allow) return null;
          const sent = linked().send(HANDED_OVER + task, "after");
          await refusable(live().trackHandover(session, id, sent));
          return null;
        },
        startNew: () => act(linked().startNew()),
        handOff: async () => ({ command: await refusable(linked().handOff()) }),
        stop: () => act(linked().stop()),
        restart: () => act(linked().restart()),
      };
    },
    { admit: admitOwner },
  );
}
