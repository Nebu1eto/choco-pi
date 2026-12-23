import path from "node:path";
import { type FacetHost, idOf, type PiRoamPrincipal, sessionOf } from "@earendil-works/pi-roam/v1";
import { Machine, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { admitOwner, makeWorkspace, OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { CodingStarts } from "./contract.ts";
import { refusal } from "./messages.ts";

export function serveCodingStarts(host: FacetHost<PiRoamPrincipal>): void {
  host.serve(
    CodingStarts,
    (_params, principal, _admitted, self) => {
      const things = self.get(Things, {});
      const one = self.get(OneThing, { kind: ThisDevice.name });
      const device = self.derive(
        [one.thing],
        ([thing]) =>
          idOf(Machine, { thing, kind: ThisDevice.name, implements: Machine.name }) ?? null,
      );
      return {
        device,
        make: async ({ place, folder }, ctx) => {
          if (principal.kind !== "person") throw refusal("only a person starts a session");
          const machine = device.value;
          if (machine === null) throw refusal("This device is not ready yet; try again");
          const { workspace } = await makeWorkspace(
            things,
            SessionWorkspace,
            {
              workspace: place,
              name: path.basename(folder),
              input: { location: { kind: "folder", location: { machine, folder } } },
              by: { kind: "person", person: principal.person },
            },
            ctx,
          );
          return { session: sessionOf(workspace) };
        },
      };
    },
    { admit: admitOwner },
  );
}
