import {
  contribute,
  defineFacet,
  type PiRoamPrincipal,
  type StoreSelf,
  until,
  withTicks,
} from "@earendil-works/pi-roam/v1";
import { conversationKey } from "@earendil-works/pi-roam/v1/harness";
import { WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import { MachineProcesses } from "@earendil-works/pi-roam/v1/worker/environments";
import {
  againWhen,
  SessionHarness,
  switchesTools,
  thingHarness,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { AGENT_RULES } from "./agent-rules.ts";
import { type CallTool, codeTools } from "./code-tools.ts";
import { delegationTools, SKILLS_PROMPT, skillTool } from "./choco-tools.ts";
import { commandGate } from "./command-gate.ts";
import { withOwnNode } from "./launcher.ts";
import { roamPlugin } from "./plugin.ts";
import { ToolHostClient } from "./tool-host-client.ts";
import { ChocoToolsKind, Launcher, TOOL_SWITCHES, type ToolSwitch } from "./tools-contract.ts";
import { webTools } from "./web-tools.ts";

const DESCRIPTION =
  "choco-pi's tools: code navigation, web search, skills and handing work to choco-pi, as far as they are switched on.";

type Group = "code" | "web";

function toolHosts(self: StoreSelf<PiRoamPrincipal>): (group: Group) => CallTool {
  const harness = self.registry(SessionHarness);
  const processes = self.registry(MachineProcesses);
  const launcher = self.get(Launcher, {});
  const clients = new Map<string, ToolHostClient>();
  self.open(
    () => Promise.resolve(clients),
    (opened) => {
      for (const client of opened.values()) client.close();
      return Promise.resolve();
    },
  );
  return (group) => async (tool, input, conversation, context) => {
    const open = harness.value;
    const location = await open?.location(conversationKey(conversation), context);
    if (open === undefined || location === undefined)
      throw new Error("the conversation works in no folder");
    const device = await until(launcher.device, (value) => value != null, context);
    if (location.machine !== device)
      throw new Error("choco-pi's tools work only where the session works on This device");
    const key = JSON.stringify([group, location.machine, location.folder]);
    const client =
      clients.get(key) ??
      new ToolHostClient(async (output) => {
        const env = await open.env(location, context);
        if (env === undefined) throw new Error("the folder cannot be reached");
        const command = await until(launcher.command, (value) => value !== undefined, context);
        if (command === null) throw new Error("choco-pi was not found on this machine");
        const argv = [command, "self", "tool-host", "--group", group];
        const own = { PATH: withOwnNode(process.env.PATH ?? "") };
        return processes.value.start(env, { argv, env: own, ...output }, context);
      });
    clients.set(key, client);
    return client.call(tool, input, context.abortSignal);
  };
}

export default defineFacet((host, self) => {
  switchesTools(self, ChocoToolsKind, {
    description: DESCRIPTION,
    names: TOOL_SWITCHES,
    seed: "choco-pi",
  });
  contribute(host, roamPlugin.id("agent"), (own) => {
    const { session } = own.registry(WorkerRuntime).value;
    const hosts = toolHosts(own);
    const tools = {
      code_tools: codeTools(hosts("code")),
      web_tools: webTools(hosts("web")),
      skills: [skillTool()],
      delegate: delegationTools(session),
    };
    const gate = commandGate();
    thingHarness(own, ChocoToolsKind, (things) => {
      const nearest = things.at(-1);
      const use = nearest === undefined ? undefined : withTicks(nearest.ref, "use");
      if (use === undefined) return {};
      const off = use.disabled.value;
      const isOn = (name: ToolSwitch): boolean => !off.includes(name);
      return {
        description: DESCRIPTION,
        prompt: [
          ...(isOn("rules") ? [{ key: "choco-pi-rules", render: () => AGENT_RULES }] : []),
          ...(isOn("skills") ? [{ key: "choco-pi-skills", render: () => SKILLS_PROMPT }] : []),
        ],
        tools: [
          ...(isOn("code_tools") ? tools.code_tools : []),
          ...(isOn("web_tools") ? tools.web_tools : []),
          ...(isOn("skills") ? tools.skills : []),
          ...(isOn("delegate") ? tools.delegate : []),
        ],
        hooks: isOn("guard") ? [gate] : [],
        again: againWhen([use.disabled], (now) => [...now].sort().join(",")),
      };
    });
  });
});
