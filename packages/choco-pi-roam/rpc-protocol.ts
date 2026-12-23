import {
  arr,
  bool,
  lit,
  nullable,
  num,
  obj,
  oneOf,
  opt,
  type Static,
  str,
  union,
  type Validator,
} from "@earendil-works/pi-roam/v1";
import type { CodingGoal, CodingReport, CodingView, CodingWork } from "./coding-view.ts";
import { decode, validator } from "./validation.ts";

const LOCK_STATUS_KEY = "choco-pi.session-lock";
const PROGRESS_STATUS_KEY = "choco-pi.host-bridge";
const REPORT_STATUS_KEY = "choco-pi.report";
const TRUST_STATUS_KEY = "choco-pi.project-trust";
const GOAL_ENTRY_TYPE = "choco-pi:host-bridge/goal";
const SUBAGENT_ENTRY_TYPE = "choco-pi:host-bridge/subagent";
const SHELL_ENTRY_TYPE = "choco-pi:host-bridge/shell";
const open = { open: true } as const;

const Response = obj(
  { type: lit("response"), id: str(), success: bool(), error: opt(str()) },
  open,
);
const queue = { steering: arr(str()), followUp: arr(str()) };
const request = { type: lit("extension_ui_request"), id: str(), timeout: opt(num()) };
const Inbound = union([
  Response,
  obj({ type: lit("agent_start") }, open),
  obj({ type: lit("entry_appended"), entry: obj({}, open) }, open),
  obj({ type: lit("agent_settled"), aborted: opt(bool()) }, open),
  obj({ type: lit("queue_update"), ...queue }, open),
  obj({ ...request, method: lit("select"), title: str(), options: arr(str()) }, open),
  obj({ ...request, method: lit("confirm"), title: str(), message: str() }, open),
  obj({ ...request, method: lit("input"), title: str(), placeholder: opt(str()) }, open),
  obj({ ...request, method: lit("editor"), title: str(), prefill: opt(str()) }, open),
  obj(
    {
      ...request,
      method: lit("notify"),
      message: str(),
      notifyType: opt(oneOf("info", "warning", "error")),
    },
    open,
  ),
  obj({ ...request, method: lit("setStatus"), statusKey: str(), statusText: opt(str()) }, open),
]);
const Block = obj(
  {
    type: str(),
    text: opt(str()),
    thinking: opt(str()),
    id: opt(str()),
    name: opt(str()),
    arguments: opt(obj({}, open)),
  },
  open,
);
export type RpcBlock = Static<typeof Block>;
const Content = union([str(), arr(Block)]);
const Message = obj(
  {
    role: str(),
    content: opt(Content),
    toolCallId: opt(str()),
    isError: opt(bool()),
    stopReason: opt(str()),
    errorMessage: opt(str()),
    display: opt(bool()),
    customType: opt(str()),
  },
  open,
);
export type RpcMessage = Static<typeof Message>;
const Result = obj({ content: opt(Content) }, open);
const TranscriptInbound = union([
  obj({ type: lit("message_start"), message: Message }, open),
  obj({ type: lit("message_end"), message: Message }, open),
  obj(
    {
      type: lit("message_update"),
      assistantMessageEvent: obj(
        {
          type: str(),
          contentIndex: opt(num()),
          delta: opt(str()),
          id: opt(str()),
          toolName: opt(str()),
        },
        open,
      ),
    },
    open,
  ),
  obj({ type: lit("tool_execution_update"), toolCallId: str(), partialResult: Result }, open),
  obj(
    { type: lit("tool_execution_end"), toolCallId: str(), result: Result, isError: bool() },
    open,
  ),
  obj({ type: lit("compaction_start") }, open),
  obj({ type: lit("compaction_end"), errorMessage: opt(str()) }, open),
]);
export type TranscriptEvent = Static<typeof TranscriptInbound>;

const Entry = validator(
  obj(
    {
      type: str(),
      id: str(),
      parentId: nullable(str()),
      message: opt(Message),
      content: opt(Content),
      display: opt(bool()),
      customType: opt(str()),
      data: opt(obj({}, open)),
    },
    open,
  ),
);
export type RpcEntry = typeof Entry extends Validator<infer T> ? T : never;
const EntryLinkSchema = obj({ id: str(), parentId: nullable(str()) }, open);
const EntryLink = validator(EntryLinkSchema);

function entryOf(link: Static<typeof EntryLinkSchema>): RpcEntry {
  if (Entry.check(link)) return link;
  return { type: "unreadable", id: link.id, parentId: link.parentId };
}

const typed = validator(obj({ type: str() }, open));
const inbound = validator(Inbound);
const transcriptInbound = validator(TranscriptInbound);
const TRANSCRIPT_TYPES = /^(message_|tool_execution_|compaction_)/;

export type RpcResponse = Static<typeof Response>;
export type RpcEvent = Exclude<Static<typeof Inbound>, { type: "response" }> | TranscriptEvent;

export function isTranscriptEvent(event: RpcEvent): event is TranscriptEvent {
  return TRANSCRIPT_TYPES.test(event.type);
}

export function parseInbound(line: string): RpcResponse | RpcEvent | undefined {
  const record = decode(typed, line);
  if (record === undefined) return undefined;
  if (!TRANSCRIPT_TYPES.test(record.type)) return inbound.check(record) ? record : undefined;
  return transcriptInbound.check(record) ? record : undefined;
}

export function parseEntries(sessionFile: string): RpcEntry[] {
  return sessionFile.split("\n").flatMap((line) => {
    const link = decode(EntryLink, line);
    return link === undefined ? [] : [entryOf(link)];
  });
}

export function argumentText(input: RpcBlock["arguments"], field: string): string | undefined {
  const named = validator(obj({ [field]: str() }, open));
  return named.check(input) ? input[field] : undefined;
}

export type RpcCommand =
  | { readonly type: "get_state" }
  | { readonly type: "get_entries" }
  | { readonly type: "get_available_models" }
  | { readonly type: "get_available_thinking_levels" }
  | { readonly type: "get_commands" }
  | { readonly type: "set_model"; readonly provider: string; readonly modelId: string }
  | { readonly type: "set_thinking_level"; readonly level: string }
  | { readonly type: "set_session_name"; readonly name: string }
  | { readonly type: "compact"; readonly customInstructions?: string }
  | { readonly type: "clear_queue" }
  | { readonly type: "abort" }
  | {
      readonly type: "prompt";
      readonly message: string;
      readonly streamingBehavior?: "steer" | "followUp";
    };

export type RpcUiResponse = { readonly type: "extension_ui_response"; readonly id: string } & (
  | { readonly value: string }
  | { readonly confirmed: boolean }
  | { readonly cancelled: true }
);

export type RpcAnswer<T> = Validator<{ data: T }>;
const Model = obj({ provider: str(), id: str(), name: opt(str()) }, open);
export type RpcModel = Static<typeof Model>;
export const StateAnswer = validator(
  obj(
    {
      data: obj(
        { sessionFile: opt(str()), model: opt(nullable(Model)), thinkingLevel: opt(str()) },
        open,
      ),
    },
    open,
  ),
);
export const ModelsAnswer = validator(obj({ data: obj({ models: arr(Model) }, open) }, open));
export const EntriesAnswer = validator(
  obj({ data: obj({ entries: arr(obj({}, open)), leafId: nullable(str()) }, open) }, open),
);

export function knownEntries(entries: readonly object[]): RpcEntry[] {
  return entries.filter((entry) => EntryLink.check(entry)).map(entryOf);
}
export const PromptAnswer = validator(
  obj({ data: obj({ disposition: oneOf("started", "queued", "handled") }, open) }, open),
);
export const QueueAnswer = validator(obj({ data: obj(queue, open) }, open));

const ThinkingLevels = arr(str());
export const EffortsAnswer = validator(obj({ data: obj({ levels: ThinkingLevels }, open) }, open));
const Command = obj({ name: str(), description: opt(str()) }, open);
export const CommandsAnswer = validator(obj({ data: obj({ commands: arr(Command) }, open) }, open));

const LockStatus = validator(obj({ message: str() }, open));
const TrustStatus = validator(obj({ trusted: bool() }, open));
const Work = obj({ id: str(), status: str(), activity: opt(nullable(str())) }, open);
const Progress = validator(obj({ subagents: arr(Work), shells: arr(Work) }, open));
const ReportSchema = obj(
  {
    kind: str(),
    at: str(),
    title: str(),
    sections: arr(
      obj(
        {
          title: str(),
          rows: arr(obj({ label: str(), value: str(), hint: opt(str()) }, open)),
        },
        open,
      ),
    ),
    context: opt(
      obj({ contextWindow: num(), measuredTokens: nullable(num()), estimatedTokens: num() }, open),
    ),
  },
  open,
);
const Report = validator(ReportSchema);
const GoalEntry = validator(
  obj(
    {
      goal: nullable(
        obj({ objective: str(), status: oneOf("active", "paused", "complete") }, open),
      ),
    },
    open,
  ),
);
const SubagentEntry = validator(
  obj({ agent: obj({ id: str(), role: str(), description: str() }, open) }, open),
);
const ShellEntry = validator(
  obj({ shell: obj({ id: str(), name: nullable(str()), command: str() }, open) }, open),
);

export type ExtensionStatus =
  | { readonly kind: "locked"; readonly why: string }
  | { readonly kind: "trust"; readonly trusted: boolean }
  | { readonly kind: "work"; readonly work: readonly Omit<CodingWork, "label">[] }
  | {
      readonly kind: "report";
      readonly report: CodingReport;
      readonly context: CodingView["context"];
    }
  | { readonly kind: "other" };

export type WorkEntry =
  | { readonly kind: "goal"; readonly goal: CodingGoal | null }
  | { readonly kind: "label"; readonly id: string; readonly label: string };

function busy(kind: CodingWork["kind"], items: readonly Static<typeof Work>[]) {
  return items
    .filter(({ status }) => status === "running" || status === "queued")
    .map(({ id, activity }) => ({ kind, id, activity: activity ?? null }));
}

function reportStatus({ at, title, sections, context }: Static<typeof ReportSchema>) {
  const shown = sections.map((section) => ({
    title: section.title,
    rows: section.rows.map(({ label, value, hint }) => ({ label, value, hint: hint ?? null })),
  }));
  return {
    kind: "report",
    report: { at, title, sections: shown },
    context:
      context === undefined
        ? null
        : {
            tokens: context.measuredTokens ?? context.estimatedTokens,
            window: context.contextWindow,
          },
  } as const;
}

export function extensionStatus(key: string, text = ""): ExtensionStatus {
  if (key === LOCK_STATUS_KEY) {
    const lock = decode(LockStatus, text);
    if (lock !== undefined) return { kind: "locked", why: lock.message };
  } else if (key === TRUST_STATUS_KEY) {
    const trust = decode(TrustStatus, text);
    if (trust !== undefined) return { kind: "trust", trusted: trust.trusted };
  } else if (key === REPORT_STATUS_KEY) {
    const report = decode(Report, text);
    if (report !== undefined) return reportStatus(report);
  } else if (key === PROGRESS_STATUS_KEY) {
    const progress = decode(Progress, text);
    const { subagents, shells } = progress ?? { subagents: [], shells: [] };
    return { kind: "work", work: [...busy("subagent", subagents), ...busy("shell", shells)] };
  }
  return { kind: "other" };
}

export function workEntry({ customType, data }: RpcEntry): WorkEntry | undefined {
  if (customType === GOAL_ENTRY_TYPE && GoalEntry.check(data)) {
    const { goal } = data;
    return {
      kind: "goal",
      goal: goal === null ? null : { objective: goal.objective, status: goal.status },
    };
  }
  if (customType === SUBAGENT_ENTRY_TYPE && SubagentEntry.check(data)) {
    const { id, role, description } = data.agent;
    return { kind: "label", id, label: `${role}: ${description}` };
  }
  if (customType === SHELL_ENTRY_TYPE && ShellEntry.check(data))
    return { kind: "label", id: data.shell.id, label: data.shell.name ?? data.shell.command };
  return undefined;
}
