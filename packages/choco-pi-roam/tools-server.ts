import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  allow,
  constant,
  deny,
  type FacetHost,
  type FacetSelf,
  type PiRoamPrincipal,
  type RegistryValue,
} from "@earendil-works/pi-roam/v1";
import { switchesValue } from "@earendil-works/pi-roam/v1/harness";
import { serveRequestTypes } from "@earendil-works/pi-roam/v1/server";
import { serveToolSwitches } from "@earendil-works/pi-roam/v1/server/harness";
import { type CodingHost, RunningCodingHost, type RunningHost } from "./coding-host.ts";
import { refusal } from "./messages.ts";
import { roamPlugin } from "./plugin.ts";
import { thisDevice } from "./this-device.ts";
import {
  ALL_OFF,
  ChocoToolsKind,
  CommandApproval,
  Delegation,
  Launcher,
  SKILLS,
  TOOL_SWITCHES,
} from "./tools-contract.ts";

const Switches = roamPlugin.thingValue(ChocoToolsKind, "switches", {
  ...switchesValue(TOOL_SWITCHES),
  empty: ALL_OFF,
});

const AGENTS_ONLY = deny("choco-pi: only a session's agents");
const COMMIT_IN_ROAM =
  "In Pi Roam: you are Pi Roam's own agent. Skip what this says about choco-pi workflows, write pi-roam where it names the agent choco-pi, and commit only when a person asked for it.\n\n";

async function readSkill(pluginFolder: string, name: (typeof SKILLS)[number]): Promise<string> {
  const file = path.resolve(pluginFolder, "..", "..", "profile", "skills", name, "SKILL.md");
  const text = await readFile(file, "utf8");
  return name === "commit" ? COMMIT_IN_ROAM + text : text;
}

export function serveTools(host: FacetHost<PiRoamPrincipal>, self: FacetSelf): void {
  serveToolSwitches(host, ChocoToolsKind, TOOL_SWITCHES, Switches);
  serveRequestTypes(self, [CommandApproval]);
  const live = (running: RegistryValue<RunningHost>): CodingHost => {
    if (running.value.kind === "live") return running.value.host;
    throw refusal("the plugin is starting; try again");
  };
  host.serve(
    Launcher,
    (_params, _principal, _admitted, own) => {
      const running = own.registry(RunningCodingHost);
      return {
        command: own.derive([running], ([now]) => (now.kind === "live" ? now.host.launcher : null)),
        device: thisDevice(own),
        skill: async ({ name }) => ({ text: await readSkill(live(running).pluginFolder, name) }),
      };
    },
    {
      admit: (_params, principal) =>
        constant(principal.kind === "worker" ? allow({}) : AGENTS_ONLY),
    },
  );
  host.serve(
    Delegation,
    ({ session }, _principal, _admitted, own) => {
      const running = own.registry(RunningCodingHost);
      return {
        propose: ({ task }) => {
          const coding = live(running);
          coding.propose(session, task);
          return Promise.resolve(coding.delegation(session));
        },
        progress: () => Promise.resolve(live(running).delegation(session)),
      };
    },
    {
      admit: ({ session }, principal) =>
        constant(
          principal.kind === "worker" && principal.session === session ? allow({}) : AGENTS_ONLY,
        ),
    },
  );
}
