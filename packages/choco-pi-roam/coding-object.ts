import {
  type Context,
  type FacetHost,
  type FollowObserver,
  ordered,
  type PiRoamPrincipal,
  type RegistryValue,
  SessionId,
  sortedSplices,
  until,
} from "@earendil-works/pi-roam/v1";
import { admitOwner } from "@earendil-works/pi-roam/v1/server";
import { type CodingHost, RunningCodingHost, type RunningHost } from "./coding-host.ts";
import { type CodingMenu, type CodingView, TranscriptRow } from "./coding-view.ts";
import { Coding } from "./contract.ts";
import { refusable, refusal } from "./messages.ts";
import { placedSession } from "./placed-session.ts";
import { roamPlugin } from "./plugin.ts";
import { handover } from "./proposals.ts";

const ROWS_PAGE = 60;

async function liveHost(
  running: RegistryValue<RunningHost>,
  context: Context,
): Promise<CodingHost> {
  const current = await until(running, (value) => value.kind === "live", context);
  if (current.kind === "live") return current.host;
  throw refusal("the plugin is starting");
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
      const { linked, placed, start, startNew } = placedSession(session, principal, live);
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
        send: async ({ text, timing }, ctx) => act((await placed(ctx)).send(text, timing)),
        interrupt: () => refusable(linked().interrupt()),
        takeUnsent: () => Promise.resolve([...linked().takeUnsent()]),
        answer: ({ dialog, answer }) => Promise.resolve(linked().answer(dialog, answer)),
        setModel: async ({ provider, id }, ctx) => act((await placed(ctx)).setModel(provider, id)),
        setEffort: async ({ level }, ctx) => act((await placed(ctx)).setEffort(level)),
        stopWork: ({ kind, id }) => act(linked().stopWork(kind, id)),
        trust: async (_args, ctx) => act((await placed(ctx)).trust()),
        decide: async ({ id, allow }, ctx) => {
          if (allow) await start(ctx);
          const task = live().settleProposal(session, id, allow);
          if (!allow) return null;
          const sent = linked().send(handover(id, task), "after");
          await refusable(live().trackHandover(session, id, sent));
          return null;
        },
        startNew: (_args, ctx) => startNew(ctx),
        handOff: async () => ({ command: await refusable(linked().handOff()) }),
        stop: () => act(linked().stop()),
        restart: async (_args, ctx) => act((await placed(ctx)).restart()),
      };
    },
    { admit: admitOwner },
  );
}
