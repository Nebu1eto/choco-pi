import { randomUUID } from "node:crypto";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { compile, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import {
  isBoundaryArray,
  isObjectValue,
  isStringValue,
  stringifyJson,
  type BoundaryRecord,
  type BoundaryValue,
} from "../boundary.ts";
import type { ProgrammaticCodeModeToolDefinition, RuntimeContentItem } from "./types.ts";

/** Custom session entry type holding one script's `store()` writes. */
export const CODEMODE_STORE_ENTRY_TYPE = "codemode-store";

/** Hidden nested tool name that carries staged `store()` writes to the Pi host. */
export const STORE_BRIDGE_TOOL_NAME = "__pi_store";

/** Maximum number of distinct keys allowed in the branch store. */
export const MAX_STORE_KEYS = 1000;

/** Maximum total UTF-8 byte size allowed across all store keys and serialized values. */
export const MAX_STORE_BYTES = 10 * 1024 * 1024;

/** Payload stored in a `codemode-store` custom session entry. */
export interface CodemodeStoreEntryData {
  readonly set: BoundaryRecord;
  readonly delete: readonly string[];
}

interface StagedEntry {
  readonly serialized: string;
  readonly bytes: number;
}

interface CellStoreState {
  readonly sets: Map<string, StagedEntry>;
  readonly deletes: Set<string>;
  totalBytes: number;
}

const storeBridgeInputSchema = obj({
  key: str(),
  value: opt(unknown()),
  cell_id: opt(str()),
});

const isStoreBridgeInput = compile(storeBridgeInputSchema).check;

interface LegacyEntriesStoreData {
  readonly entries: BoundaryRecord;
}

function isDeltaStoreData(data: BoundaryValue): data is CodemodeStoreEntryData {
  if (!isObjectValue(data)) return false;
  const setVal = data.set;
  const deleteVal = data.delete;
  return (
    isObjectValue(setVal) &&
    isBoundaryArray(deleteVal) &&
    deleteVal.every((item) => isStringValue(item))
  );
}

function isLegacyEntriesStoreData(data: BoundaryValue): data is LegacyEntriesStoreData {
  return isObjectValue(data) && "entries" in data && isObjectValue(data.entries);
}

function defineOwnProperty(target: BoundaryRecord, key: string, value: BoundaryValue): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function recordFromMap(entries: ReadonlyMap<string, BoundaryValue>): BoundaryRecord {
  const out: BoundaryRecord = {};
  for (const [key, value] of entries) {
    defineOwnProperty(out, key, value);
  }
  return out;
}

function serializeJsonValue(value: BoundaryValue): string {
  let serialized: string | undefined;
  try {
    serialized = stringifyJson(value);
  } catch {
    throw new Error("store() value must be JSON-serializable");
  }
  if (serialized === undefined) {
    throw new Error("store() value must be JSON-serializable");
  }
  return serialized;
}

function serializeJsonForScript(initialStore: Readonly<BoundaryRecord>): string {
  const clean = new Map<string, BoundaryValue>();
  for (const [key, value] of Object.entries(initialStore)) {
    if (value === undefined) continue;
    const serialized = serializeJsonValue(value);
    const parsed: unknown = JSON.parse(serialized);
    clean.set(key, parsed);
  }
  return JSON.stringify(recordFromMap(clean))
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function applyStoreValues(store: Map<string, BoundaryValue>, values: BoundaryRecord): void {
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) store.delete(key);
    else store.set(key, value);
  }
}

function applyStoreEntryData(store: Map<string, BoundaryValue>, data: BoundaryValue): void {
  if (isDeltaStoreData(data)) {
    for (const key of data.delete) store.delete(key);
    applyStoreValues(store, data.set);
    return;
  }
  if (isLegacyEntriesStoreData(data)) applyStoreValues(store, data.entries);
}

/** Replays `codemode-store` custom entries along a session branch from root to leaf. */
export function readBranchStore(branch: readonly SessionEntry[]): BoundaryRecord {
  const store = new Map<string, BoundaryValue>();
  for (const entry of branch) {
    if (entry.type !== "custom" || entry.customType !== CODEMODE_STORE_ENTRY_TYPE) continue;
    applyStoreEntryData(store, entry.data);
  }
  return recordFromMap(store);
}

/** Tracks staged `store()` writes per cell until clean completion or discard. */
export class StagedStoreManager {
  private readonly cells = new Map<string, CellStoreState>();

  /** Stages a key/value write for `cellId`, enforcing key and byte bounds. */
  stage(cellId: string, key: string, value: BoundaryValue): void {
    if (!isStringValue(key)) throw new TypeError("store() key must be a string");
    let state = this.cells.get(cellId);
    if (!state) {
      state = { sets: new Map<string, StagedEntry>(), deletes: new Set<string>(), totalBytes: 0 };
      this.cells.set(cellId, state);
    }
    if (value === undefined) {
      const existing = state.sets.get(key);
      if (existing) {
        state.totalBytes -= existing.bytes;
        state.sets.delete(key);
      }
      state.deletes.add(key);
      return;
    }
    const serialized = serializeJsonValue(value);
    const entryBytes = Buffer.byteLength(key, "utf8") + Buffer.byteLength(serialized, "utf8");
    const existing = state.sets.get(key);
    if (!existing && state.sets.size >= MAX_STORE_KEYS) {
      throw new Error(`Store key limit exceeded (max ${MAX_STORE_KEYS} keys)`);
    }
    const nextTotalBytes = state.totalBytes - (existing?.bytes ?? 0) + entryBytes;
    if (nextTotalBytes > MAX_STORE_BYTES) {
      throw new Error(`Store size limit exceeded (max ${MAX_STORE_BYTES} bytes)`);
    }
    state.deletes.delete(key);
    state.sets.set(key, { serialized, bytes: entryBytes });
    state.totalBytes = nextTotalBytes;
  }

  /** Reports whether `cellId` has staged writes or deletes awaiting commit. */
  hasStaged(cellId: string): boolean {
    const state = this.cells.get(cellId);
    return state !== undefined && (state.sets.size > 0 || state.deletes.size > 0);
  }

  /**
   * Consumes staged entries for `cellId`. When `existingStore` is given, writes that match its
   * serialized value and deletes of absent keys are dropped. Returns `undefined` when nothing remains.
   */
  takeCommitted(
    cellId: string,
    existingStore?: Readonly<BoundaryRecord>,
  ): CodemodeStoreEntryData | undefined {
    const state = this.cells.get(cellId);
    this.cells.delete(cellId);
    if (!state) return undefined;
    const set: BoundaryRecord = {};
    let setCount = 0;
    for (const [key, entry] of state.sets) {
      if (existingStore && isStoredUnchanged(existingStore, key, entry.serialized)) continue;
      const parsed: unknown = JSON.parse(entry.serialized);
      defineOwnProperty(set, key, parsed);
      setCount += 1;
    }
    const deletes = [...state.deletes].filter(
      (key) => !existingStore || Object.hasOwn(existingStore, key),
    );
    if (setCount === 0 && deletes.length === 0) return undefined;
    return { set, delete: deletes };
  }

  /** Discards any staged writes for `cellId`. */
  discard(cellId: string): void {
    this.cells.delete(cellId);
  }

  /** Clears staged writes for all cells. */
  clear(): void {
    this.cells.clear();
  }
}

function isStoredUnchanged(
  existingStore: Readonly<BoundaryRecord>,
  key: string,
  serialized: string,
): boolean {
  if (!Object.hasOwn(existingStore, key)) return false;
  try {
    return stringifyJson(existingStore[key]) === serialized;
  } catch {
    return false;
  }
}

/** Creates the synthetic hidden `__pi_store` tool definition backed by `manager`. */
export function storeBridgeToolDefinition(
  manager: StagedStoreManager,
): ProgrammaticCodeModeToolDefinition {
  return {
    name: STORE_BRIDGE_TOOL_NAME,
    usage: "store(key, value)",
    description: "Internal transport for session-scoped store().",
    deferLoading: false,
    kind: "function",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string" },
        value: {},
        cell_id: { type: "string" },
      },
      required: ["key"],
      additionalProperties: false,
    },
    invoke(input, context, signal) {
      return new Promise<BoundaryValue>((resolve) => {
        signal.throwIfAborted();
        if (!isStoreBridgeInput(input)) {
          throw new Error("store() bridge received an invalid request");
        }
        const cellId = input.cell_id ?? context.toolCallId ?? "default";
        manager.stage(cellId, input.key, input.value);
        resolve({ ok: true });
      });
    },
  };
}

/**
 * Wraps restricted Code Mode JavaScript source with a single-line preamble providing
 * synchronous `store`/`load`, `console.*` capture, `yield_control`/`exit` console flushing,
 * and top-level `return` emission while preserving exact 1-based line numbers.
 */
export function wrapRestrictedCodeModeSource(
  userCode: string,
  initialStore: Readonly<BoundaryRecord>,
  flushMarker?: string,
): string {
  const serializedInit = JSON.stringify(serializeJsonForScript(initialStore))
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  const bridgeName = JSON.stringify(STORE_BRIDGE_TOOL_NAME);
  const markerLiteral = flushMarker ? JSON.stringify(flushMarker) : "null";
  const prefix = [
    "await (async()=>{",
    "const __g=globalThis;",
    'const __ht=typeof text==="function"?text:__g.text;',
    'const __hy=typeof yield_control==="function"?yield_control:__g.yield_control;',
    'const __he=typeof exit==="function"?exit:__g.exit;',
    'const __t=typeof tools!=="undefined"?tools:__g.tools;',
    `const __sb=__t&&typeof __t[${bridgeName}]==="function"?__t[${bridgeName}]:undefined;`,
    `if(__t&&${bridgeName} in __t)delete __t[${bridgeName}];`,
    "const __bl=(s)=>{let n=0;for(let i=0;i<s.length;i++){const c=s.charCodeAt(i);if(c<0x80)n+=1;else if(c<0x800)n+=2;else if(c>=0xd800&&c<=0xdbff){n+=4;i++;}else n+=3;}return n;};",
    "const __sm=new Map();let __st=0;",
    `const __init=JSON.parse(${serializedInit});`,
    "for(const [__k,__v] of Object.entries(__init)){const __sv=JSON.stringify(__v);if(__sv!==undefined){const __b=__bl(__k)+__bl(__sv);__sm.set(__k,{s:__sv,b:__b});__st+=__b;}}",
    "const __sp=[];",
    "const __sd=new Map();",
    "const __sdel=new Set();",
    "const __store=(key,value)=>{",
    'if(typeof key!=="string")throw new TypeError("store() key must be a string");',
    "if(value===undefined){const __p=__sm.get(key);if(__p){__st-=__p.b;__sm.delete(key);}__sd.delete(key);__sdel.add(key);if(__sb){const __r=Promise.resolve(__sb({key}));__sp.push(__r);__r.catch(()=>{});}return;}",
    'let __sv;try{__sv=JSON.stringify(value);}catch{throw new Error("store() value must be JSON-serializable");}',
    'if(__sv===undefined)throw new Error("store() value must be JSON-serializable");',
    "const __b=__bl(key)+__bl(__sv);const __p=__sm.get(key);",
    `if(!__p&&__sm.size>=${MAX_STORE_KEYS})throw new Error("Store key limit exceeded (max ${MAX_STORE_KEYS} keys)");`,
    "const __nt=__st-(__p?__p.b:0)+__b;",
    `if(__nt>${MAX_STORE_BYTES})throw new Error("Store size limit exceeded (max ${MAX_STORE_BYTES} bytes)");`,
    "__sm.set(key,{s:__sv,b:__b});__st=__nt;__sdel.delete(key);const __pv=JSON.parse(__sv);__sd.set(key,__pv);",
    "if(__sb){const __r=Promise.resolve(__sb({key,value:__pv}));__sp.push(__r);__r.catch(()=>{});}",
    "};",
    'const __load=(key)=>{if(typeof key!=="string")return undefined;const __e=__sm.get(key);return __e===undefined?undefined:JSON.parse(__e.s);};',
    "const __cl=[];",
    'const __fa=(v)=>{if(typeof v==="string")return v;if(v instanceof Error)return v.stack||String(v);if(v===undefined)return "undefined";if(v===null)return "null";if(typeof v==="object"){try{const __j=JSON.stringify(v);if(__j!==undefined)return __j;}catch{}}return String(v);};',
    'const __fc=()=>{if(__cl.length===0)return;const __o="<console_output>\\n"+__cl.join("\\n")+"\\n</console_output>";__cl.length=0;if(typeof __ht==="function")__ht(__o);};',
    'const __log=(...a)=>{__cl.push(a.map(__fa).join(" "));};',
    "const __console=Object.freeze({log:__log,info:__log,warn:__log,error:__log,debug:__log});",
    'const __yield=(...a)=>{__fc();if(typeof __hy==="function")return __hy(...a);};',
    `const __fm=${markerLiteral};`,
    'const __fs=()=>{if(!__fm||(__sd.size===0&&__sdel.size===0)||typeof __ht!=="function")return;const __set=Object.fromEntries(__sd);const __del=[...__sdel];__sd.clear();__sdel.clear();__ht(__fm+JSON.stringify({set:__set,del:__del}));};',
    'const __exit=(...a)=>{__fc();__fs();if(typeof __he==="function")return __he(...a);};',
    "const __pg=[",
    '["store",__g.store,Object.prototype.hasOwnProperty.call(__g,"store")],',
    '["load",__g.load,Object.prototype.hasOwnProperty.call(__g,"load")],',
    '["console",__g.console,Object.prototype.hasOwnProperty.call(__g,"console")],',
    '["yield_control",__g.yield_control,Object.prototype.hasOwnProperty.call(__g,"yield_control")],',
    '["exit",__g.exit,Object.prototype.hasOwnProperty.call(__g,"exit")]',
    "];",
    "__g.store=__store;__g.load=__load;__g.console=__console;__g.yield_control=__yield;__g.exit=__exit;",
    "try{const store=__store,load=__load,console=__console,yield_control=__yield,exit=__exit;const __rv=await (async()=>{",
  ].join("");
  const epilogue = [
    "})();",
    'if(__rv!==undefined&&typeof __ht==="function"){__ht(typeof __rv==="string"?__rv:(JSON.stringify(__rv)??String(__rv)));}',
    "__fc();",
    "if(__sp.length>0)await Promise.all(__sp);",
    "}catch(__err){__fc();throw __err;}",
    "finally{for(const [__k,__v,__h] of __pg){if(__h)__g[__k]=__v;else delete __g[__k];}}",
    "})();",
  ].join("");
  return `${prefix}${userCode}\n${epilogue}`;
}

/** Creates a unique per-execution marker used to flush staged `store()` writes on synchronous `exit()`. */
export function createExitStoreFlushMarker(): string {
  return `__pi_store_flush_${randomUUID()}__`;
}

/** Result of extracting synchronous `exit()` store flush payloads from runtime content items. */
export interface ExtractedExitStoreFlush {
  readonly contentItems: RuntimeContentItem[];
  readonly stripped: boolean;
  readonly flushed?: { readonly set: BoundaryRecord; readonly del: readonly string[] } | undefined;
}

interface ExitFlushAccumulator {
  readonly setMap: Map<string, BoundaryValue>;
  readonly delSet: Set<string>;
}

function exitFlushPayload(item: RuntimeContentItem, flushMarker: string): string | undefined {
  if (item.type !== "input_text" || !isStringValue(item.text)) return undefined;
  if (!item.text.startsWith(flushMarker)) return undefined;
  return item.text.slice(flushMarker.length);
}

function mergeExitFlushPayload(accumulator: ExitFlushAccumulator, payload: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return;
  }
  if (!isObjectValue(parsed)) return;
  const rawDel = parsed.del;
  if (isBoundaryArray(rawDel)) {
    for (const entry of rawDel) {
      if (!isStringValue(entry)) continue;
      accumulator.setMap.delete(entry);
      accumulator.delSet.add(entry);
    }
  }
  const rawSet = parsed.set;
  if (!isObjectValue(rawSet)) return;
  for (const [key, value] of Object.entries(rawSet)) {
    accumulator.delSet.delete(key);
    accumulator.setMap.set(key, value);
  }
}

/** Strips internal exit-flush markers from runtime content items and returns any flushed store writes. */
export function extractExitStoreFlush(
  contentItems: readonly RuntimeContentItem[],
  flushMarker: string | undefined,
): ExtractedExitStoreFlush {
  if (!flushMarker) return { contentItems: [...contentItems], stripped: false };
  const kept: RuntimeContentItem[] = [];
  let stripped = false;
  const accumulator: ExitFlushAccumulator = { setMap: new Map(), delSet: new Set() };
  for (const item of contentItems) {
    const payload = exitFlushPayload(item, flushMarker);
    if (payload === undefined) {
      kept.push(item);
      continue;
    }
    stripped = true;
    mergeExitFlushPayload(accumulator, payload);
  }
  if (!stripped) return { contentItems: [...contentItems], stripped: false };
  const { setMap, delSet } = accumulator;
  return {
    contentItems: kept,
    stripped: true,
    flushed:
      setMap.size > 0 || delSet.size > 0
        ? { set: recordFromMap(setMap), del: [...delSet] }
        : undefined,
  };
}
