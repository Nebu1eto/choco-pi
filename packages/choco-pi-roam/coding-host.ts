import {
  BACKGROUND_CONTEXT,
  type Ctx,
  contribute,
  type FacetHost,
  type PiRoamPrincipal,
  type Reference,
  reportError,
  type SessionId,
  until,
  untilAborted,
  withAbortSignal,
  type Writable,
} from "@earendil-works/pi-roam/v1";
import { callerKey, ServerRuntime, SessionAccess, Things } from "@earendil-works/pi-roam/v1/server";
import { controlPluginName } from "./built-ins.ts";
import { NO_MENU, type CodingLink, CodingSession } from "./coding-session.ts";
import type { CodingMenu, CodingView, TranscriptRow } from "./coding-view.ts";
import { codingLaunch, findLauncher } from "./launcher.ts";
import { roamPlugin } from "./plugin.ts";
import { Proposals } from "./proposals.ts";
import type { DelegationState } from "./tools-contract.ts";
import { roamVersionProblem } from "./roam-target.ts";
import { CodingStore } from "./store.ts";

const IDLE_MS = 10 * 60_000;
const LINKS_PAGE = 200;
const CLOSE_MS = 30_000;
const UNLINKED: CodingView = {
  folder: null,
  model: null,
  effort: "",
  compacting: false,
  untrusted: false,
  work: [],
  goal: null,
  context: null,
  report: null,
  proposal: null,
  status: { kind: "stopped" },
  interrupted: false,
  background: 0,
  queue: { steering: [], followUp: [] },
  dialogs: [],
  notices: [],
};

export type RunningHost =
  | { readonly kind: "live"; readonly host: CodingHost }
  | { readonly kind: "restarting" };
type Held = { readonly coding: CodingSession; archiveWatch: AbortController | undefined };

const RESTARTING: RunningHost = { kind: "restarting" };

export const RunningCodingHost = roamPlugin.registry<RunningHost, RunningHost>("running", {
  version: 1,
});
const CodingHostObject = roamPlugin.local("host", { version: 1, params: {}, members: {} });

function usesProcess({ status }: CodingView): boolean {
  return status.kind !== "stopped" && status.kind !== "refused" && status.kind !== "failed";
}

class Watchers {
  readonly #bySession = new Map<SessionId, Set<() => void>>();

  add(session: SessionId, changed: () => void): () => void {
    const watchers = this.#bySession.get(session) ?? new Set();
    this.#bySession.set(session, watchers);
    watchers.add(changed);
    return () => {
      watchers.delete(changed);
      if (watchers.size === 0) this.#bySession.delete(session);
    };
  }

  tell(session: SessionId): void {
    for (const changed of this.#bySession.get(session) ?? []) changed();
  }
}

export class CodingHost {
  readonly published: Writable<RunningHost>;
  readonly #store: Reference<typeof CodingStore>;
  readonly #things: Reference<typeof Things>;
  readonly pluginFolder: string;
  launcher: string | null = null;
  readonly #held = new Map<SessionId, Held>();
  readonly #proposals = new Proposals();
  readonly #watchers = new Watchers();
  readonly #rowWatchers = new Watchers();
  #ctx: Ctx | undefined;
  #ended = false;

  constructor(
    store: Reference<typeof CodingStore>,
    things: Reference<typeof Things>,
    pluginFolder: string,
    published: Writable<RunningHost>,
  ) {
    this.#store = store;
    this.#things = things;
    this.pluginFolder = pluginFolder;
    this.published = published;
  }

  async start(ctx: Ctx): Promise<void> {
    this.#ctx = ctx;
    let after: string | undefined;
    do {
      const page = await this.#store.links.all.page(
        {},
        LINKS_PAGE,
        ctx,
        after === undefined ? {} : { after },
      );
      const lines = await this.#things.archivedOf(
        { workspaces: page.items.map(({ session }) => session) },
        ctx,
      );
      const known = new Set(lines.map(({ workspace }) => workspace));
      for (const { session, ...link } of page.items) {
        if (known.has(session)) this.#hold(session, link);
        else await this.#store.remove({ session }, ctx);
      }
      after = page.next;
    } while (after !== undefined);
    this.launcher = await findLauncher(this.pluginFolder, process.env.PATH ?? "").catch(() => null);
    if (!this.#ended) this.published.set({ kind: "live", host: this });
  }

  async end(): Promise<void> {
    this.#ended = true;
    for (const { archiveWatch } of this.#held.values()) archiveWatch?.abort();
    await Promise.all([...this.#held.values()].map(({ coding }) => coding.end()));
  }

  view(session: SessionId): CodingView {
    const view = this.#held.get(session)?.coding.view ?? UNLINKED;
    return { ...view, proposal: this.#proposals.waiting(session) };
  }

  propose(session: SessionId, task: string): void {
    this.#proposals.propose(session, task);
    this.#watchers.tell(session);
  }

  settleProposal(session: SessionId, id: string, allow: boolean): string {
    const rows = this.rows(session).length;
    const task = this.#proposals.settle(session, id, allow ? rows : null);
    this.#watchers.tell(session);
    return task;
  }

  async trackHandover<T>(session: SessionId, id: string, sent: Promise<T>): Promise<T> {
    let arrived = false;
    try {
      const receipt = await sent;
      arrived = true;
      return receipt;
    } finally {
      this.#proposals.delivered(session, id, arrived);
    }
  }

  delegation(session: SessionId): DelegationState {
    return this.#proposals.state(session, this.coding(session));
  }

  menu(session: SessionId): CodingMenu {
    return this.#held.get(session)?.coding.menu ?? NO_MENU;
  }

  watch(session: SessionId, changed: () => void): () => void {
    return this.#watchers.add(session, changed);
  }

  rows(session: SessionId): readonly TranscriptRow[] {
    return this.#held.get(session)?.coding.rows ?? [];
  }

  watchRows(session: SessionId, changed: () => void): () => void {
    const stop = this.#rowWatchers.add(session, changed);
    this.coding(session)
      ?.readHistory()
      .catch((cause: unknown) => {
        this.#report(cause instanceof Error ? cause : new Error(String(cause)));
      });
    return stop;
  }

  coding(session: SessionId): CodingSession | undefined {
    return this.#held.get(session)?.coding;
  }

  link(session: SessionId, folder: string): CodingSession {
    const link = { folder, sessionFile: null, hasHistory: false, running: false, trusted: false };
    return this.coding(session) ?? this.#hold(session, link);
  }

  #hold(session: SessionId, link: CodingLink): CodingSession {
    const coding = new CodingSession({
      link,
      idleMs: IDLE_MS,
      launch: (current) => codingLaunch(this.pluginFolder, current, process.env),
      save: (current) => this.#save(session, current),
      changed: () => {
        this.#changed(session);
      },
      transcribed: () => {
        this.#rowWatchers.tell(session);
      },
      failed: (error) => {
        this.#report(error);
      },
    });
    this.#held.set(session, { coding, archiveWatch: undefined });
    return coding;
  }

  async #save(session: SessionId, link: CodingLink): Promise<void> {
    if (this.#ctx === undefined || this.#ended) return;
    await this.#store.write({ session, ...link }, this.#ctx);
  }

  #changed(session: SessionId): void {
    const held = this.#held.get(session);
    if (held === undefined) return;
    const running = usesProcess(held.coding.view);
    if (running && held.archiveWatch === undefined && !this.#ended) {
      const watch = new AbortController();
      held.archiveWatch = watch;
      this.#endWithSession(session, held.coding, watch.signal).catch((cause: unknown) => {
        if (!watch.signal.aborted)
          this.#report(cause instanceof Error ? cause : new Error(String(cause)));
      });
    } else if (!running) {
      held.archiveWatch?.abort();
      held.archiveWatch = undefined;
    }
    this.#watchers.tell(session);
  }

  async #endWithSession(
    session: SessionId,
    coding: CodingSession,
    signal: AbortSignal,
  ): Promise<void> {
    if (this.#ctx === undefined) return;
    const ctx = this.#ctx;
    const following = withAbortSignal(signal, ctx);
    const access = await ctx.get(SessionAccess, {
      session,
      callerKey: callerKey({ kind: "server" }),
    });
    try {
      for (;;) {
        await until(access.answer, (answer) => answer === null, following);
        await until(access.state, (state) => state.kind === "live", following);
        if (access.answer.value === null && (await this.#isGone(session, ctx))) break;
        await until(access.answer, (answer) => answer !== null, following);
      }
    } finally {
      access.release();
    }
    await coding.stop();
  }

  async #isGone(session: SessionId, ctx: Ctx): Promise<boolean> {
    const [line] = await this.#things.archivedOf({ workspaces: [session] }, ctx);
    return line?.archived ?? true;
  }

  #report(error: Error): void {
    if (!this.#ended && this.#ctx?.abortSignal?.aborted !== true)
      reportError("choco-pi", error, BACKGROUND_CONTEXT);
  }
}

export function serveCodingHost(host: FacetHost<PiRoamPrincipal>): void {
  host.serve(RunningCodingHost, { compose: (table) => table[0]?.value ?? RESTARTING });
  host.serve(CodingHostObject, (_params, self) => {
    const rows = self.registry(ServerRuntime).value.plugins.rows();
    const problem = roamVersionProblem(rows.byName(controlPluginName)?.manifest?.version);
    if (problem !== undefined) throw new Error(problem);
    const own = rows.byName(roamPlugin.name);
    const folder = own === undefined ? undefined : rows.location(own.plugin)?.dir;
    if (folder === undefined) throw new Error("Pi Roam does not say where the choco-pi plugin is");
    const coding = new CodingHost(
      self.get(CodingStore, {}),
      self.get(Things, {}),
      folder,
      self.writable<RunningHost>(RESTARTING),
    );
    self.contribute(RunningCodingHost, coding.published);
    self.onLive(async (ctx) => {
      await coding.start(ctx);
      await untilAborted(ctx);
    });
    self.open(
      () => Promise.resolve(coding),
      (opened) => opened.end(),
      { closeTimeout: CLOSE_MS },
    );
    return {};
  });
  contribute(host, roamPlugin.id("host-held"), (self) => void self.get(CodingHostObject, {}));
}
