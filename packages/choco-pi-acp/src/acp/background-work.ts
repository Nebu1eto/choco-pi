import {
  type BoundaryRecord,
  type BoundaryValue,
  isBoundaryArray,
  isBoundaryRecord,
  isString,
  parseJsonLine,
} from "../boundary.ts";
import type { PiRpcEvent } from "../pi-rpc/process.ts";

const STATUS_KEY = "choco-pi.host-bridge";
const SUBAGENT_ENTRY = "choco-pi:host-bridge/subagent";
const SHELL_ENTRY = "choco-pi:host-bridge/shell";
const LIVE_STATUSES: ReadonlySet<BoundaryValue> = new Set(["queued", "running"]);

export class BackgroundWork {
  private subagents: ReadonlySet<string> = new Set();
  private shells: ReadonlySet<string> = new Set();

  get active(): boolean {
    return this.subagents.size > 0 || this.shells.size > 0;
  }

  observe(event: PiRpcEvent): void {
    if (event.type === "extension_ui_request" && event.method === "setStatus") {
      this.observeStatus(event.raw);
    } else if (event.type === "unknown_event" && event.eventType === "entry_appended") {
      this.observeEntry(event.raw);
    }
  }

  private observeStatus(raw: BoundaryValue): void {
    if (!isBoundaryRecord(raw) || raw.statusKey !== STATUS_KEY || !isString(raw.statusText)) return;
    const frame = parseJsonLine(raw.statusText);
    if (!isSchemaOne(frame)) return;
    this.subagents = liveRecords(frame.subagents) ?? this.subagents;
    this.shells = liveRecords(frame.shells) ?? this.shells;
  }

  private observeEntry(raw: BoundaryValue): void {
    const entry = isBoundaryRecord(raw) ? raw.entry : undefined;
    if (!isBoundaryRecord(entry) || !isSchemaOne(entry.data)) return;
    const { data } = entry;
    if (!isBoundaryArray(data.live)) return;
    const live = new Set(data.live.filter(isString));
    if (entry.customType === SUBAGENT_ENTRY && isBoundaryRecord(data.agent)) {
      if (isString(data.agent.id) && !LIVE_STATUSES.has(data.agent.status)) {
        live.delete(data.agent.id);
      }
      this.subagents = live;
    } else if (entry.customType === SHELL_ENTRY) {
      this.shells = live;
    }
  }
}

function isSchemaOne(value: BoundaryValue): value is BoundaryRecord {
  return isBoundaryRecord(value) && value.schema === 1;
}

function liveRecords(value: BoundaryValue): ReadonlySet<string> | undefined {
  if (!isBoundaryArray(value)) return undefined;
  const live = new Set<string>();
  for (const item of value) {
    if (isBoundaryRecord(item) && isString(item.id) && LIVE_STATUSES.has(item.status)) {
      live.add(item.id);
    }
  }
  return live;
}
