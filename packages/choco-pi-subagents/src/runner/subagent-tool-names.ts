import { AGENT_MESSAGE_TOOL_NAME } from "../agent-message.ts";
import { SUBAGENT_STATUS_TOOL_NAME, SUBAGENT_TREE_TOOL_NAME } from "../subagent-tree.ts";

export const SUBAGENT_TOOL_NAMES = {
  AGENT: "Agent",
  GET_RESULT: "get_subagent_result",
  STOP: "stop_subagent",
  SET_FAST: "set_subagent_fast_mode",
  SET_DAYBREAK: "set_subagent_daybreak",
  MESSAGE: AGENT_MESSAGE_TOOL_NAME,
  LIMITS: "subagent_limits",
  TREE: SUBAGENT_TREE_TOOL_NAME,
  STATUS: SUBAGENT_STATUS_TOOL_NAME,
} as const;
