import type { RuntimeValue } from "@choco-pi/shared/runtime-values";

import {
  containsManagedSessionRestoreKey,
  isWrapperManagedSessionName,
} from "../../managed-session-capabilities.ts";
import { hasRuntimeType, isRecord, isRuntimeArray } from "../../parsing.ts";

function isWrapperManagedSessionListItem(item: RuntimeValue): boolean {
  if (hasRuntimeType(item, "string")) return isWrapperManagedSessionName(item);
  if (!isRecord(item)) return false;
  return ["name", "session", "id"].some((key) =>
    isWrapperManagedSessionName(hasRuntimeType(item[key], "string") ? item[key] : undefined),
  );
}

function containsManagedStateCapability(value: RuntimeValue): boolean {
  if (hasRuntimeType(value, "string")) return containsManagedSessionRestoreKey(value);
  if (isRuntimeArray(value)) return value.some(containsManagedStateCapability);
  return isRecord(value) && Object.values(value).some(containsManagedStateCapability);
}

export function filterCallerOwnedSessionListItems<Value>(items: Value[]): Value[] {
  return items.filter((item) => !isWrapperManagedSessionListItem(item));
}

export function filterCallerOwnedStateListItems<Value>(items: Value[]): Value[] {
  return items.filter((item) => !containsManagedStateCapability(item));
}

export function filterManagedSessionListRows<Value>(data: Value) {
  if (!isRecord(data) || !isRuntimeArray(data.sessions)) return data;
  return { ...data, sessions: filterCallerOwnedSessionListItems(data.sessions) };
}

export function filterManagedStateListRows<Value>(data: Value) {
  if (!isRecord(data)) return data;
  return Object.fromEntries(
    Object.entries(data).map(([key, value]) => [
      key,
      (key === "states" || key === "files") && Array.isArray(value)
        ? filterCallerOwnedStateListItems(value)
        : value,
    ]),
  );
}
