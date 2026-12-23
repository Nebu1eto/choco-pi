import {
  arr,
  bool,
  int,
  lit,
  nullable,
  obj,
  oneOf,
  type Static,
  str,
  union,
  num,
} from "@earendil-works/pi-roam/v1";

export const CodingDialog = union([
  obj({ kind: lit("select"), id: str(), title: str(), options: arr(str()) }),
  obj({ kind: lit("confirm"), id: str(), title: str(), message: str() }),
  obj({ kind: lit("input"), id: str(), title: str(), placeholder: str() }),
  obj({ kind: lit("editor"), id: str(), title: str(), prefill: str() }),
]);
export type CodingDialog = Static<typeof CodingDialog>;

export const DialogAnswer = union([
  obj({ kind: lit("value"), value: str() }),
  obj({ kind: lit("confirmed"), confirmed: bool() }),
  obj({ kind: lit("cancelled") }),
]);
export type DialogAnswer = Static<typeof DialogAnswer>;

export const CodingStatus = union([
  obj({ kind: lit("stopped") }),
  obj({ kind: lit("starting") }),
  obj({ kind: lit("ready") }),
  obj({ kind: lit("running") }),
  obj({ kind: lit("stopping") }),
  obj({ kind: lit("refused"), why: str() }),
  obj({ kind: lit("failed"), why: str() }),
]);
export type CodingStatus = Static<typeof CodingStatus>;

export const CodingNotice = obj({
  id: int(),
  level: oneOf("info", "warning", "error"),
  text: str(),
});
export type CodingNotice = Static<typeof CodingNotice>;

export const CodingQueue = obj({ steering: arr(str()), followUp: arr(str()) });
export type CodingQueue = Static<typeof CodingQueue>;

export const ToolCall = obj({
  name: str(),
  summary: str(),
  input: str(),
  output: str(),
  state: oneOf("running", "done", "failed"),
});
export type ToolCall = Static<typeof ToolCall>;

export const TranscriptRow = obj({
  at: int(),
  kind: oneOf("user", "answer", "thinking", "tool", "note", "problem"),
  text: str(),
  tool: nullable(ToolCall),
  live: bool(),
});
export type TranscriptRow = Static<typeof TranscriptRow>;

export const CodingModel = obj({ provider: str(), id: str(), name: str() });
export type CodingModel = Static<typeof CodingModel>;

export const CodingWork = obj({
  kind: oneOf("subagent", "shell"),
  id: str(),
  label: str(),
  activity: nullable(str()),
});
export type CodingWork = Static<typeof CodingWork>;

export const CodingGoal = obj({ objective: str(), status: oneOf("active", "paused", "complete") });
export type CodingGoal = Static<typeof CodingGoal>;

export const CodingReport = obj({
  at: str(),
  title: str(),
  sections: arr(
    obj({
      title: str(),
      rows: arr(obj({ label: str(), value: str(), hint: nullable(str()) })),
    }),
  ),
});
export type CodingReport = Static<typeof CodingReport>;

export const CodingMenu = obj({
  models: arr(CodingModel),
  efforts: arr(str()),
  commands: arr(obj({ name: str(), description: str() })),
});
export type CodingMenu = Static<typeof CodingMenu>;

export const CodingView = obj({
  folder: nullable(str()),
  conversation: nullable(str()),
  model: nullable(CodingModel),
  effort: str(),
  compacting: bool(),
  untrusted: bool(),
  work: arr(CodingWork),
  goal: nullable(CodingGoal),
  context: nullable(obj({ tokens: num(), window: num() })),
  report: nullable(CodingReport),
  proposal: nullable(obj({ id: str(), task: str() })),
  status: CodingStatus,
  interrupted: bool(),
  background: int(),
  queue: CodingQueue,
  unsent: arr(str()),
  dialogs: arr(CodingDialog),
  notices: arr(CodingNotice),
});
export type CodingView = Static<typeof CodingView>;

export const MessageTiming = oneOf("now", "steer", "after");
export type MessageTiming = Static<typeof MessageTiming>;
