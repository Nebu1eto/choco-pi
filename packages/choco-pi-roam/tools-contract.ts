import {
  bool,
  method,
  nullable,
  obj,
  oneOf,
  participant,
  Server,
  SessionId,
  type Static,
  str,
} from "@earendil-works/pi-roam/v1";
import { MANAGE, toolSwitches } from "@earendil-works/pi-roam/v1/harness";
import { messages } from "./messages.ts";
import { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { roamPlugin } from "./plugin.ts";

export const TOOL_SWITCHES = [
  "rules",
  "guard",
  "code_tools",
  "web_tools",
  "skills",
  "delegate",
] as const;
export type ToolSwitch = (typeof TOOL_SWITCHES)[number];

const switches = toolSwitches(TOOL_SWITCHES, "choco-pi");
export const ALL_OFF: (ToolSwitch | typeof MANAGE)[] = [...TOOL_SWITCHES, MANAGE];

export const ChocoToolsKind = roamPlugin.thing("tools", {
  ...switches,
  seed: { ...switches.seed, input: { disabled: ALL_OFF } },
});

export const COMMAND_MAX = 20_000;

export const CommandApproval = roamPlugin.request("command", {
  version: 1,
  input: obj({ command: str({ max: COMMAND_MAX }), because: str({ max: 400 }) }),
  answer: obj({ allow: bool() }),
  answeredBy: { atLeast: participant },
  raisedBy: "agents",
  workerRaise: true,
  notice: false,
  title: messages.message("approvalTitle"),
  describe: ({ command }) => `Run: ${command}`,
  waiting: "Waiting for a person to approve the command",
});

export const SKILLS = ["effective-writing", "commit"] as const;

export const Launcher = roamPlugin.remote("launcher", {
  version: 1,
  params: {},
  hostAddress: () => Server(),
  admission: obj({}),
  state: { command: nullable(str()), device: nullable(MachineId) },
  methods: { skill: method(obj({ name: oneOf(...SKILLS) }), obj({ text: str() })) },
});

export const TASK_MAX = 20_000;

export const DelegationState = obj({
  state: oneOf("none", "waiting", "declined", "working", "done", "failed"),
  answer: str(),
});
export type DelegationState = Static<typeof DelegationState>;

export const Delegation = roamPlugin.remote("delegation", {
  version: 1,
  params: { session: SessionId },
  hostAddress: () => Server(),
  admission: obj({}),
  methods: {
    propose: method(obj({ task: str({ min: 1, max: TASK_MAX }) }), DelegationState),
    progress: method(obj({}), DelegationState),
  },
});
