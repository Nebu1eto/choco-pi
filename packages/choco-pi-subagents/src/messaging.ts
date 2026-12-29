export const ROOT_AGENT_PATH = "/root";

export const AGENT_MESSAGE_TYPES = ["MESSAGE", "TASK", "FINAL", "QUESTION", "REPLY"] as const;
export type AgentMessageType = (typeof AGENT_MESSAGE_TYPES)[number];

export const USER_SIDE_CONVERSATION_ORIGIN = "user_side_conversation";
export type AgentMessageOrigin = typeof USER_SIDE_CONVERSATION_ORIGIN;

export const DEFAULT_REPLY_TIMEOUT_MS = 90_000;
export const MIN_REPLY_TIMEOUT_MS = 1_000;
export const MAX_REPLY_TIMEOUT_MS = 300_000;
export const VALID_REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export function isValidRequestId(value: string): boolean {
  return VALID_REQUEST_ID_PATTERN.test(value);
}

export interface AgentMessageMetadata {
  origin?: AgentMessageOrigin;
  requestId?: string;
  replyTo?: string;
  expectsReply?: boolean;
}

export interface ReplyWaitRequest {
  requesterId: string;
  responderId: string;
  responderAddress: string;
  timeoutMs: number;
}

export type ReplyWaitOutcome =
  | { kind: "replied"; requestId: string; from: string; message: string }
  | { kind: "timeout"; requestId: string }
  | { kind: "cancelled"; requestId: string; cause: string }
  | { kind: "responder_ended"; requestId: string; status: string }
  | { kind: "undeliverable"; requestId: string; error: string };

export type ReplyWaitResult = ReplyWaitOutcome | { kind: "rejected"; error: string };

export interface ReplyResolution {
  requesterId: string;
  responderId: string;
  responderIdentity: string;
  replyTo?: string;
  message: string;
}

export type ParsedAgentMessage = {
  from: string;
  type: AgentMessageType;
  body: string;
} & AgentMessageMetadata;

export interface MessagingRecord {
  id: string;
  handle?: string;
  alias?: string;
  parentAgentId?: string;
  status: string;
  session?: unknown;
  resultGeneration?: number;
  terminalResultGeneration?: number;
  cancellation?: { generation: number };
}

export type RecipientResolution<T extends MessagingRecord = MessagingRecord> =
  | { ok: true; kind: "root"; address: typeof ROOT_AGENT_PATH }
  | { ok: true; kind: "agent"; address: string; record: T }
  | { ok: false; error: string; candidates: string[] };

export function getAgentIdentity(record: MessagingRecord): string {
  const identity = record.alias ?? record.handle;
  if (!identity)
    throw new Error(`Cannot compute agent identity: agent "${record.id}" has no handle.`);
  return identity;
}

function editDistance(left: string, right: string): number {
  const prior = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let leftIndex = 1; leftIndex <= left.length; leftIndex++) {
    let diagonal = prior[0];
    prior[0] = leftIndex;
    for (let rightIndex = 1; rightIndex <= right.length; rightIndex++) {
      const above = prior[rightIndex];
      prior[rightIndex] = Math.min(
        prior[rightIndex] + 1,
        prior[rightIndex - 1] + 1,
        diagonal + (left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1),
      );
      diagonal = above;
    }
  }
  return prior[right.length];
}

function nearMatches(
  target: string,
  candidates: Array<{ address: string; record: MessagingRecord }>,
): string[] {
  const wanted = target.toLowerCase();
  return candidates
    .map(({ address, record }) => {
      const names = [address, record.handle, record.alias, record.id]
        .filter((name): name is string => name !== undefined)
        .map((name) => name.toLowerCase());
      return {
        address,
        score: Math.min(...names.map((name) => editDistance(wanted, name))),
      };
    })
    .sort((left, right) => left.score - right.score || left.address.localeCompare(right.address))
    .slice(0, 5)
    .map(({ address }) => address);
}

export function resolveMessageRecipient<T extends MessagingRecord>(
  to: string,
  records: readonly T[],
): RecipientResolution<T> {
  if (to === ROOT_AGENT_PATH) return { ok: true, kind: "root", address: ROOT_AGENT_PATH };

  const candidates: Array<{ record: T; address: string }> = [];
  for (const record of records) {
    const address = record.alias ?? record.handle;
    if (address) candidates.push({ record, address });
  }
  const target = to.split("/").filter(Boolean).at(-1) ?? to;
  const byId = candidates.find(({ record }) => record.id === target);
  if (byId) return { ok: true, kind: "agent", ...byId };

  const wanted = target.toLowerCase();
  const byIdentity = candidates.filter(
    ({ record }) =>
      record.handle?.toLowerCase() === wanted || record.alias?.toLowerCase() === wanted,
  );
  if (byIdentity.length === 1) return { ok: true, kind: "agent", ...byIdentity[0] };
  if (byIdentity.length > 1) {
    const addresses = byIdentity.map(({ address }) => address).sort();
    return {
      ok: false,
      candidates: addresses,
      error: `Ambiguous agent identity "${to}". Candidates: ${addresses.join(", ")}.`,
    };
  }

  const nearby = nearMatches(target, candidates);
  return {
    ok: false,
    candidates: nearby,
    error:
      nearby.length > 0
        ? `Unknown agent recipient "${to}". Near matches: ${nearby.join(", ")}.`
        : `Unknown agent recipient "${to}". No agents are currently available.`,
  };
}

function sanitizeAttributeValue(value: string): string {
  return value.replace(/["\r\n]/g, "");
}

export function formatAgentMessage(
  senderIdentity: string,
  text: string,
  type: AgentMessageType = "MESSAGE",
  metadata: AgentMessageMetadata = {},
): string {
  const neutralizedText = text.replace(/<(\/?agent-message)/gi, "<\u200B$1");
  const attributes = [
    metadata.origin === undefined ? "" : ` origin="${metadata.origin}"`,
    metadata.requestId === undefined
      ? ""
      : ` request_id="${sanitizeAttributeValue(metadata.requestId)}"`,
    metadata.replyTo === undefined ? "" : ` reply_to="${sanitizeAttributeValue(metadata.replyTo)}"`,
    metadata.expectsReply === true ? ' expects_reply="true"' : "",
  ].join("");
  return `<agent-message from="${senderIdentity}" type="${type}"${attributes}>\n${neutralizedText}\n</agent-message>`;
}

function isAgentMessageType(value: string): value is AgentMessageType {
  return AGENT_MESSAGE_TYPES.some((type) => type === value);
}

export function parseAgentMessage(text: string): ParsedAgentMessage | undefined {
  const match =
    /^<agent-message from="([^"\r\n]+)" type="([A-Z]+)"((?: [a-z_]+="[^"\r\n]*")*)>\r?\n([\s\S]*)\r?\n<\/agent-message>$/.exec(
      text,
    );
  if (!match) return undefined;
  const type = match[2];
  if (!isAgentMessageType(type)) return undefined;
  const parsed: ParsedAgentMessage = { from: match[1], type, body: match[4] };
  for (const attribute of match[3].matchAll(/ ([a-z_]+)="([^"\r\n]*)"/g)) {
    if (attribute[1] === "request_id") parsed.requestId = attribute[2];
    else if (attribute[1] === "reply_to") parsed.replyTo = attribute[2];
    else if (attribute[1] === "expects_reply") parsed.expectsReply = attribute[2] === "true";
  }
  return parsed;
}

export type MessageDeliveryClass = "running" | "queued" | "closing" | "finished";

export function classifyMessageDelivery(record: MessagingRecord): MessageDeliveryClass {
  const generation = record.resultGeneration ?? 1;
  const running = record.status === "running" || record.status === "waiting_for_reply";
  const active = running || record.status === "queued" || record.status === "waiting_for_reset";
  if (
    active &&
    record.cancellation?.generation === generation &&
    record.terminalResultGeneration !== generation
  ) {
    return "closing";
  }
  if (running && record.session !== undefined) return "running";
  if (active) return "queued";
  return "finished";
}
