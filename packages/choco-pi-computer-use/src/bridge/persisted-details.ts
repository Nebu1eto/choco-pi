import {
  arr,
  bool,
  compile,
  num,
  obj,
  oneOf,
  opt,
  recursive,
  str,
} from "@earendil-works/pi-schema";
import type { WindowNote } from "../note.ts";
import type { SerializedOutline, SerializedOutlineNode } from "../outline.ts";
import {
  checkedFields,
  isJsonObject,
  isNumber,
  isString,
  type JsonField,
  type JsonObject,
} from "../json.ts";
import { toFiniteNumber, toOptionalInteger } from "../platform/coerce.ts";
import type { CurrentCapture, CurrentTarget } from "../state.ts";
import type { WindowRefRecord } from "./types.ts";

const outlineRectSchema = obj({ x: num(), y: num(), w: num(), h: num() }, { open: true });

const outlineTextSchema = obj(
  { string: str(), confidence: num(), rect: opt(outlineRectSchema) },
  { open: true },
);

const serializedOutlineNodeSchema = recursive<SerializedOutlineNode>(
  "SerializedOutlineNode",
  (node) =>
    obj(
      {
        ref: str(),
        wireRef: opt(str()),
        role: str(),
        subrole: str(),
        identifier: str(),
        title: str(),
        description: str(),
        value: str(),
        actions: arr(str()),
        canPress: bool(),
        canFocus: bool(),
        canSetValue: bool(),
        canScroll: bool(),
        canIncrement: bool(),
        canDecrement: bool(),
        isTextInput: bool(),
        rect: opt(outlineRectSchema),
        focused: bool(),
        offscreen: bool(),
        pictureOnly: bool(),
        truncated: bool(),
        scrollExtent: opt(obj({ seen: num(), total: num() }, { open: true })),
        text: arr(outlineTextSchema),
        children: arr(node),
      },
      { open: true },
    ),
);

const windowNoteSchema = obj(
  {
    windowRef: str(),
    title: str(),
    pairing: oneOf(["exact", "high", "low"]),
    lastLookId: opt(str()),
    regions: arr(
      obj(
        {
          key: str(),
          label: str(),
          status: oneOf(["seen", "changed", "never-looked"]),
          detail: opt(str()),
        },
        { open: true },
      ),
    ),
  },
  { open: true },
);

const isPersistedOutline = compile(
  obj({ lookId: str(), root: serializedOutlineNodeSchema }, { open: true }),
).check;
const isWindowNote = compile(windowNoteSchema).check;
const isPersistedWindowRow = compile(obj({ windowRef: str(), pid: num() }, { open: true })).check;
const isPersistedTarget = compile(
  obj({ app: str(), pid: num(), windowId: num() }, { open: true }),
).check;
const isPersistedCapture = compile(obj({ stateId: str() }, { open: true })).check;

export interface PersistedDesktopObservation {
  target: CurrentTarget;
  capture: CurrentCapture;
  outline: SerializedOutline;
  note?: WindowNote;
}

export type PersistedToolDetails =
  | { kind: "roots"; windows: WindowRefRecord[] }
  | { kind: "desktop"; observation: PersistedDesktopObservation };

function optionalString(value: JsonField): string | undefined {
  return isString(value) ? value : undefined;
}

function decodeWindowRow(value: JsonField): WindowRefRecord | undefined {
  const fields = checkedFields(value, isPersistedWindowRow);
  if (!fields || !Number.isFinite(fields.required.pid)) return undefined;
  const { record: row, required } = fields;
  const frame = isJsonObject(row.framePoints) ? row.framePoints : {};
  return {
    ref: required.windowRef,
    appName: optionalString(row.app) ?? "Unknown App",
    bundleId: optionalString(row.bundleId),
    pid: Math.trunc(required.pid),
    windowTitle: optionalString(row.windowTitle) ?? "(untitled)",
    windowId: toOptionalInteger(row.windowId),
    nativeWindowRef: optionalString(row.nativeWindowRef),
    framePoints: {
      x: toFiniteNumber(frame.x, 0),
      y: toFiniteNumber(frame.y, 0),
      w: Math.max(1, toFiniteNumber(frame.w, 1)),
      h: Math.max(1, toFiniteNumber(frame.h, 1)),
    },
    scaleFactor: Math.max(1, toFiniteNumber(row.scaleFactor, 1)),
    isMinimized: row.isMinimized === true,
    isOnscreen: row.isOnscreen === true,
    isMain: row.isMain === true,
    isFocused: row.isFocused === true,
  };
}

function decodeTarget(value: JsonField): CurrentTarget | undefined {
  const fields = checkedFields(value, isPersistedTarget);
  if (!fields) return undefined;
  const { record: row, required } = fields;
  if (!Number.isFinite(required.pid) || !Number.isFinite(required.windowId)) return undefined;
  return {
    appName: required.app,
    bundleId: optionalString(row.bundleId),
    pid: Math.trunc(required.pid),
    windowTitle: optionalString(row.windowTitle) ?? "(untitled)",
    windowId: Math.trunc(required.windowId),
    windowRef: optionalString(row.windowRef),
    nativeWindowRef: optionalString(row.nativeWindowRef),
  };
}

function decodeCapture(value: JsonField): CurrentCapture | undefined {
  const fields = checkedFields(value, isPersistedCapture);
  if (!fields) return undefined;
  const { record: row, required } = fields;
  return {
    stateId: required.stateId,
    width: Math.max(1, Math.trunc(toFiniteNumber(row.width, 1))),
    height: Math.max(1, Math.trunc(toFiniteNumber(row.height, 1))),
    scaleFactor: Math.max(1, toFiniteNumber(row.scaleFactor, 1)),
    timestamp: finiteNumber(row.timestamp) ?? Date.now(),
  };
}

function finiteNumber(value: JsonField): number | undefined {
  return isNumber(value) && Number.isFinite(value) ? value : undefined;
}

function decodeDesktopObservation(details: JsonObject): PersistedDesktopObservation | undefined {
  const target = decodeTarget(details.target);
  const capture = decodeCapture(details.capture);
  const outline = details.outline;
  if (!target || !capture || !isJsonObject(outline) || !isPersistedOutline(outline))
    return undefined;
  const note = isWindowNote(details.note) ? details.note : undefined;
  return { target, capture, outline: { lookId: outline.lookId, root: outline.root }, note };
}

export function decodePersistedToolDetails(details: JsonObject): PersistedToolDetails | undefined {
  if (details.tool === "find_roots" && Array.isArray(details.windows)) {
    const windows = details.windows.flatMap((row) => decodeWindowRow(row) ?? []);
    return { kind: "roots", windows };
  }
  const observation = decodeDesktopObservation(details);
  return observation ? { kind: "desktop", observation } : undefined;
}
