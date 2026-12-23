import { agentTool, obj, oneOf, type SessionId, str } from "@earendil-works/pi-roam/v1";
import { chord } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool } from "@earendil-works/pi-roam/v1/worker/harness";
import {
  ChocoToolsKind,
  Delegation,
  DelegationState,
  Launcher,
  SKILLS,
  TASK_MAX,
} from "./tools-contract.ts";

const toolName = (verb: string): string => agentTool(ChocoToolsKind.name, verb);

export const SKILLS_PROMPT = [
  "choco-pi skills. Read one with " + toolName("skill") + " before work it covers:",
  "- effective-writing: drafting or revising prose a person will read, such as a document.",
  "- commit: making a Git commit a person asked for.",
].join("\n");

export function skillTool() {
  return defineTool({
    name: toolName("skill"),
    description: "Reads one of choco-pi's skills: effective-writing or commit.",
    parameters: obj({ name: oneOf(...SKILLS) }),
    structuredOutputSchema: obj({ text: str() }),
    replay: "safe",
    execute: async (input, _api, context) =>
      answered(
        await chord(async (ctx) => (await ctx.get(Launcher, {})).skill(input, ctx), context),
      ),
  });
}

export function delegationTools(session: SessionId) {
  return [
    defineTool({
      name: toolName("delegate"),
      description:
        "Proposes a coding task for choco-pi, a separate coding agent, in this session's folder. The owner must allow it in the choco-pi pane first, so tell them. Write the task so it stands alone. Do not change the same files meanwhile.",
      parameters: obj({ task: str({ min: 1, max: TASK_MAX }) }),
      structuredOutputSchema: DelegationState,
      execute: async (input, _api, context) =>
        answered(
          await chord(
            async (ctx) => (await ctx.get(Delegation, { session })).propose(input, ctx),
            context,
          ),
        ),
    }),
    defineTool({
      name: toolName("delegation"),
      description:
        "Says how the task you proposed stands, and choco-pi's answer once it is done. Ask again later instead of in a loop.",
      parameters: obj({}),
      structuredOutputSchema: DelegationState,
      replay: "safe",
      execute: async (_input, _api, context) =>
        answered(
          await chord(
            async (ctx) => (await ctx.get(Delegation, { session })).progress({}, ctx),
            context,
          ),
        ),
    }),
  ];
}
