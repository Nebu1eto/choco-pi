import { arr, lit, obj, opt, type RequestId, str } from "@earendil-works/pi-roam/v1";
import {
  hook,
  RequestSettled,
  type RequestSettledValue,
  raiseAsAgents,
  ToolTask,
  withRequestInvocation,
} from "@earendil-works/pi-roam/v1/worker";
import { riskOf } from "./guard-rules.ts";
import { roamPlugin } from "./plugin.ts";
import { COMMAND_MAX, CommandApproval } from "./tools-contract.ts";
import { validator } from "./validation.ts";

const SHELL_TOOL = "bash";
const TERMINAL_OPEN_TOOL = "pi__terminals__tools__open";
const TERMINAL_SEND_TOOL = "pi__terminals__tools__send";
const ASKED = roamPlugin.id("asked");

type Asked = { readonly request: RequestId; readonly command: string };

const Shell = validator(obj({ command: str() }, { open: true }));
const Opened = validator(obj({ command: opt(str()) }, { open: true }));
const Terminal = validator(obj({ keys: arr(str()) }, { open: true }));
const Yes = validator(obj({ allow: lit(true) }, { open: true }));

type BeforeTool = NonNullable<Parameters<typeof hook<typeof ToolTask>>[1]["beforeTool"]>;

function commandOf({ name, arguments: input }: Parameters<BeforeTool>[0]): string | undefined {
  if (name === SHELL_TOOL) return Shell.check(input) ? input.command : "";
  if (name === TERMINAL_OPEN_TOOL) return Opened.check(input) ? input.command : "";
  if (name === TERMINAL_SEND_TOOL) return Terminal.check(input) ? input.keys.join(" ") : "";
  return undefined;
}

function isAllowed({ status, result }: RequestSettledValue): boolean {
  return status === "resolved" && Yes.check(result);
}

function refusal(status: RequestSettledValue["status"]): string {
  if (status === "expired") return "Nobody approved this command in time.";
  if (status === "closed") return "The approval request was closed.";
  return "A person declined to run this command.";
}

export function commandGate() {
  return hook(ToolTask, {
    beforeTool: async (call, api, context) => {
      const command = commandOf(call);
      if (command === undefined) return undefined;
      const asked = await api.memo<Asked>(ASKED, context);
      if (asked !== undefined && asked.command !== command)
        return { block: "The command changed after a person was asked about it." };
      const because = riskOf(command);
      if (because === undefined) return undefined;
      if (command.length > COMMAND_MAX)
        return { block: "This command is too long to show a person whole. Split it." };
      const settled =
        asked === undefined
          ? undefined
          : await api.readSignal(RequestSettled, asked.request, context);
      if (settled?.kind === "value")
        return isAllowed(settled.value) ? undefined : { block: refusal(settled.value.status) };
      const gated = { conversationId: api.conversationId, callId: call.id, taskId: api.taskId };
      const receipt = await raiseAsAgents(
        CommandApproval,
        { input: { command, because }, why: `choco-pi's guard asks first: ${because}.` },
        withRequestInvocation(gated, context),
      ).catch((cause: unknown) => {
        if (asked === undefined) throw cause;
        return { request: asked.request, status: "open" as const };
      });
      if (asked === undefined)
        await api.memo<Asked>(ASKED, { request: receipt.request, command }, context);
      if (receipt.status !== "open" && receipt.status !== "resolved")
        return { block: refusal(receipt.status) };
      return { sleep: { signals: [RequestSettled.key(receipt.request)] } };
    },
  });
}
