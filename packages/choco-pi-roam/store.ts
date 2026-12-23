import {
  bool,
  eq,
  type FacetHost,
  method,
  nullable,
  obj,
  opt,
  type PiRoamPrincipal,
  queries,
  query,
  SessionId,
  type Static,
  str,
} from "@earendil-works/pi-roam/v1";
import { roamPlugin } from "./plugin.ts";

const StoredLink = obj({
  session: SessionId,
  folder: str(),
  sessionFile: nullable(str()),
  hasHistory: bool(),
  running: bool(),
  trusted: bool(),
});
type StoredLink = Static<typeof StoredLink>;

export const CodingStore = roamPlugin.local("store", {
  version: 1,
  params: {},
  members: {
    links: queries(StoredLink, { all: obj({}), ofSession: obj({ session: SessionId }) }),
    write: method(StoredLink),
    remove: method(obj({ session: SessionId })),
  },
});

const Links = roamPlugin.table("links", {
  version: 1,
  columns: {
    session: SessionId,
    folder: str(),
    sessionFile: opt(str()),
    hasHistory: bool(),
    running: bool(),
    trusted: bool(),
  },
  key: ["session"],
});

export function serveStore(host: FacetHost<PiRoamPrincipal>): void {
  host.serve(CodingStore, (_params, self) => {
    const links = self.table(Links);
    return {
      links: self.queries(
        links,
        {
          map: ({ session, folder, sessionFile, hasHistory, running, trusted }): StoredLink => ({
            session,
            folder,
            sessionFile: sessionFile ?? null,
            hasHistory,
            running,
            trusted,
          }),
          reads: ["session", "folder", "sessionFile", "hasHistory", "running", "trusted"],
        },
        {
          all: (_args: Record<string, never>) => query(Links),
          ofSession: ({ session }: { session: SessionId }) =>
            query(Links).where((row) => eq(row.session, session)),
        },
      ),
      write: ({ sessionFile, ...link }, ctx) =>
        self.tx((tx) => {
          tx.put(links, sessionFile === null ? link : { ...link, sessionFile });
          return null;
        }, ctx),
      remove: ({ session }, ctx) =>
        self.tx((tx) => {
          tx.delete(links, { session });
          return null;
        }, ctx),
    };
  });
}
