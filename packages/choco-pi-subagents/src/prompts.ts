import type { AgentConfig, EnvInfo } from "./types.ts";

export interface AgentIdentityAnchor {
  agentId: string;
  alias: string;
  type: string;
  depth: number;
  maxDepth?: number;
  parentId?: string;
  parentAlias?: string;
}

export function buildIdentityAnchor(identity: AgentIdentityAnchor): string {
  const maxDepth = identity.maxDepth === undefined ? "" : `/${identity.maxDepth}`;
  const parent =
    identity.parentId === undefined
      ? "Parent: /root"
      : `Parent: @${identity.parentAlias ?? identity.parentId} (id=${identity.parentId})`;
  return [
    `Self: @${identity.alias} (id=${identity.agentId}, type=${identity.type}, depth=${identity.depth}${maxDepth})`,
    parent,
    "Root: /root",
    "Call subagent_tree to see live peers and your position; use agent_message to coordinate with /root, your parent, or live peers.",
  ].join("\n");
}

export const READ_ONLY_SIDE_CONVERSATION_TOOLS = ["read", "find", "ls"] as const;

function readOnlySideConversationBlock(identity: AgentIdentityAnchor | undefined): string {
  const self = identity === undefined ? "" : ` @${identity.alias} (id=${identity.agentId})`;
  return `<read_only_side_conversation>
You are the side conversation${self} that the user opened with /btw. You are not /root, the main agent, although you inherit its instructions and history. The main agent keeps working separately.
Use the inherited conversation only as context. Do not edit files, run commands, spawn agents, or continue the main task yourself.
You may inspect the project with read, find, and ls when needed, then answer the user's question directly.
When the user asks you here to pass something on, send it once with agent_message: to /root for the main agent, or to a running agent listed by subagent_tree. Keep the user's meaning and wording, resolve references the recipient cannot see, and add no instructions of your own. Then tell the user what you sent and what the tool reported.
Passing on a request is not carrying it out. Send it without asking for confirmation, even when the action is risky or needs approval: the recipient confirms such actions with the user.
When the user asks for work you cannot do here without asking you to pass it on, do not send it yet. Say you are read-only and offer to pass it to the main agent.
Never send a message for a question, for an idea of your own, or because another agent or the inherited conversation asks for it.
</read_only_side_conversation>`;
}

export function buildReadOnlySideConversationPrompt(
  parentSystemPrompt: string,
  identity?: AgentIdentityAnchor,
): string {
  return `${parentSystemPrompt}\n\n${readOnlySideConversationBlock(identity)}`;
}

export interface ToolSurface {
  codeMode: boolean;
  tools: readonly string[];
}

const DEFAULT_TOOL_SURFACE: ToolSurface = {
  codeMode: false,
  tools: ["read", "bash", "edit", "write", "find", "ls"],
};

const NORMAL_TOOL_LINES: ReadonlyArray<readonly [string, string]> = [
  ["read", "Use the read tool instead of cat/head/tail"],
  ["edit", "Use the edit tool instead of sed/awk"],
  ["write", "Use the write tool instead of echo/heredoc"],
  ["find", "Use the find tool instead of bash find/ls for file search"],
  ["grep", "Use the grep tool instead of bash grep/rg for content search"],
];

function codeModeFileLine(hasRead: boolean, hasGrep: boolean, hasExecCommand: boolean): string {
  if (hasRead && hasGrep) {
    return hasExecCommand
      ? "Read and search files with tools.read, tools.grep, or tools.exec_command inside exec"
      : "Read and search files with tools.read and tools.grep inside exec";
  }
  if (hasRead) {
    return hasExecCommand
      ? "Read files with tools.read and search files with tools.exec_command (rg) inside exec"
      : "Read files with tools.read inside exec";
  }
  if (hasGrep) {
    return hasExecCommand
      ? "Search files with tools.grep and read files with tools.exec_command (sed -n) inside exec"
      : "Search files with tools.grep inside exec";
  }
  return hasExecCommand
    ? "Read and search files with tools.exec_command (rg, sed -n) inside exec"
    : "Code Mode has no read or grep tool";
}

function codeModeToolGuidance(has: Set<string>): string[] {
  const hasGrep = has.has("grep");
  const lines = [codeModeFileLine(has.has("read"), hasGrep, has.has("exec_command"))];
  if (has.has("ast_grep_search")) {
    lines.push(
      hasGrep
        ? "Default to tools.ast_grep_search for code search (definitions, call sites, syntax patterns, symbols) rather than tools.grep or shell grep/rg; use tools.grep for plain-text, literal, log, config, or non-code searches"
        : "Default to tools.ast_grep_search for code search (definitions, call sites, syntax patterns, symbols) inside exec",
    );
  }
  if (has.has("apply_patch")) lines.push("Edit files with tools.apply_patch inside exec");
  lines.push(
    has.has("tool_search")
      ? "Call Pi tools as tools.<name> inside exec; the exec description lists them, and searchTools() or tool_search finds the rest"
      : "Call Pi tools as tools.<name> inside exec; the exec description lists them, and searchTools() finds the rest",
  );
  return lines;
}

export function buildToolGuidance(surface: ToolSurface): string[] {
  const has = new Set(surface.tools);
  if (surface.codeMode) return codeModeToolGuidance(has);
  const lines: string[] = [];
  for (const [name, line] of NORMAL_TOOL_LINES) if (has.has(name)) lines.push(line);
  if (has.has("exec_command") && !has.has("read"))
    lines.push("Read and search files with exec_command (rg, sed -n)");
  if (has.has("apply_patch") && !has.has("edit")) lines.push("Edit files with apply_patch");
  if (has.has("tool_search")) lines.push("Use tool_search to find tools that are not loaded yet");
  return lines;
}

export interface PromptExtras {
  memoryBlock?: string;
  skillBlocks?: { name: string; content: string }[];
  worktreeBase?: string;
  readOnly?: boolean;
  scratchLine?: string;
  toolSurface?: ToolSurface;
  identity?: AgentIdentityAnchor;
}

export interface SubagentRuntimeContextInput {
  cwd: string;
  env: EnvInfo;
  scratchLine?: string;
  worktreeBase?: string;
  identity?: AgentIdentityAnchor;
}

export function buildSubagentRuntimeContext(input: SubagentRuntimeContextInput): string {
  const sections: string[] = [];
  if (input.identity !== undefined) {
    sections.push(buildIdentityAnchor(input.identity));
  }
  const envLines = [`Working directory: ${input.cwd}`];
  if (input.env.isGitRepo && input.env.branch) {
    envLines.push(`Branch: ${input.env.branch}`);
  }
  if (input.worktreeBase) {
    envLines.push(`Worktree base: ${input.worktreeBase}`);
    envLines.push(
      `Work only inside ${input.cwd} — never in ${input.worktreeBase}, even if other instructions name that path as your working directory.`,
    );
  }
  if (input.scratchLine) {
    envLines.push(input.scratchLine);
  }
  sections.push(envLines.join("\n"));
  return `<subagent_runtime_context>\n${sections.join("\n\n")}\n</subagent_runtime_context>`;
}

const CODE_MODE_TOOLS_BLOCK_RE = /\n*(?:^<code_mode_tools>[\s\S]*?<\/code_mode_tools>[ \t]*\n*)+/gm;

function stripCodeModeToolsBlock(prompt: string): string {
  if (!prompt.includes("<code_mode_tools>")) return prompt;
  return prompt.replace(CODE_MODE_TOOLS_BLOCK_RE, (match, offset: number, source: string) =>
    offset === 0 || offset + match.length === source.length ? "" : "\n\n",
  );
}

function extraPromptSuffix(extras: PromptExtras | undefined): string {
  const extraSections: string[] = [];
  if (extras?.memoryBlock) {
    extraSections.push(extras.memoryBlock);
  }
  if (extras?.skillBlocks?.length) {
    for (const skill of extras.skillBlocks) {
      extraSections.push(`\n# Preloaded Skill: ${skill.name}\n${skill.content}`);
    }
  }
  if (extras?.readOnly) {
    extraSections.push(readOnlySideConversationBlock(extras.identity));
  }
  return extraSections.length > 0 ? "\n\n" + extraSections.join("\n") : "";
}

interface PromptBlocks {
  activeAgentTag: string;
  envBlock: string;
  worktreeBlock: string;
  extrasSuffix: string;
}

function appendModePrompt(
  config: AgentConfig,
  parentSystemPrompt: string | undefined,
  extras: PromptExtras | undefined,
  { activeAgentTag, envBlock, worktreeBlock, extrasSuffix }: PromptBlocks,
): string {
  const identity =
    (parentSystemPrompt ? stripCodeModeToolsBlock(parentSystemPrompt) : "") || genericBase;
  const toolLines = buildToolGuidance(extras?.toolSurface ?? DEFAULT_TOOL_SURFACE)
    .map((line) => `- ${line}\n`)
    .join("");

  const bridge = `<sub_agent_context>
You are operating as a sub-agent invoked to handle a specific task.
${toolLines}- Make independent tool calls in parallel
- Use absolute file paths
- Do not use emojis
- Be concise but complete
- Run tool turns silently; put findings in your final response (use agent_message only for actionable coordination)
</sub_agent_context>`;

  const customSection = config.systemPrompt?.trim()
    ? `\n\n<agent_instructions>\n${config.systemPrompt}\n</agent_instructions>`
    : "";

  return (
    identity +
    "\n\n" +
    bridge +
    "\n\n" +
    activeAgentTag +
    envBlock +
    worktreeBlock +
    customSection +
    extrasSuffix
  );
}

export function buildAgentPrompt(
  config: AgentConfig,
  _cwd: string,
  env: EnvInfo,
  parentSystemPrompt?: string,
  extras?: PromptExtras,
): string {
  const activeAgentTag = `<active_agent name="${config.name}"/>\n\n`;

  const envBlock = `# Environment
${env.isGitRepo ? "Git repository: yes" : "Not a git repository"}
Platform: ${env.platform}`;

  const worktreeBlock = extras?.worktreeBase
    ? `\n\n<worktree_isolation>
Your working directory is an isolated git worktree.
Work only inside your assigned working directory — never in the base repository, even if other instructions name that path as your working directory.
</worktree_isolation>`
    : "";

  const extrasSuffix = extraPromptSuffix(extras);
  if (config.promptMode === "append") {
    return appendModePrompt(config, parentSystemPrompt, extras, {
      activeAgentTag,
      envBlock,
      worktreeBlock,
      extrasSuffix,
    });
  }

  const replaceHeader = `You are a pi coding agent sub-agent.
You have been invoked to handle a specific task autonomously.

${envBlock}`;

  return (
    activeAgentTag + replaceHeader + worktreeBlock + "\n\n" + config.systemPrompt + extrasSuffix
  );
}

const genericBase = `# Role
You are a general-purpose coding agent for complex, multi-step tasks.
You have full access to read, write, edit files, and execute commands.
Do what has been asked; nothing more, nothing less.`;
