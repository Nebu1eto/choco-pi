import {
  arr,
  bool,
  checkValue,
  lit,
  num,
  obj,
  oneOf,
  opt,
  type Schema,
  type Static,
  str,
  union,
  Validator,
} from "@earendil-works/pi-roam/v1";

const LOCK_STATUS_KEY = "choco-pi.session-lock";
const PROGRESS_STATUS_KEY = "choco-pi.host-bridge";
const open = { open: true } as const;

function validator<S extends Schema>(schema: S): Validator<Static<S>> {
  return new Validator<Static<S>>(schema, {}, (value) => checkValue(schema, value) === undefined);
}

function decode<T>(expected: Validator<T>, text: string): T | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return expected.check(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

const Response = obj(
  { type: lit("response"), id: str(), success: bool(), error: opt(str()) },
  open,
);
const queue = { steering: arr(str()), followUp: arr(str()) };
const request = { type: lit("extension_ui_request"), id: str(), timeout: opt(num()) };
const Inbound = union([
  Response,
  obj({ type: lit("agent_start") }, open),
  obj({ type: lit("agent_settled") }, open),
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
const inbound = validator(Inbound);

export type RpcResponse = Static<typeof Response>;
export type RpcEvent = Exclude<Static<typeof Inbound>, { type: "response" }>;

export function parseInbound(line: string): RpcResponse | RpcEvent | undefined {
  return decode(inbound, line);
}

export type RpcCommand =
  | { readonly type: "get_state" }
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
export const StateAnswer = validator(obj({ data: obj({ sessionFile: opt(str()) }, open) }, open));
export const PromptAnswer = validator(
  obj({ data: obj({ disposition: oneOf("started", "queued", "handled") }, open) }, open),
);
export const QueueAnswer = validator(obj({ data: obj(queue, open) }, open));

const LockStatus = validator(obj({ message: str() }, open));
const Work = obj({ status: str() }, open);
const Progress = validator(obj({ subagents: arr(Work), shells: arr(Work) }, open));

export type ExtensionStatus =
  | { readonly kind: "locked"; readonly why: string }
  | { readonly kind: "background"; readonly count: number }
  | { readonly kind: "other" };

function isBusy({ status }: Static<typeof Work>): boolean {
  return status === "running" || status === "queued";
}

export function extensionStatus(key: string, text = ""): ExtensionStatus {
  if (key === LOCK_STATUS_KEY) {
    const lock = decode(LockStatus, text);
    return lock === undefined ? { kind: "other" } : { kind: "locked", why: lock.message };
  }
  if (key !== PROGRESS_STATUS_KEY) return { kind: "other" };
  const progress = decode(Progress, text);
  const work = progress === undefined ? [] : [...progress.subagents, ...progress.shells];
  return { kind: "background", count: work.filter(isBusy).length };
}
