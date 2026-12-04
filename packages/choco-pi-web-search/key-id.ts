import type { KeyId } from "@earendil-works/pi-tui";

const MODIFIERS = new Set(["ctrl", "shift", "alt", "super"]);
const SPECIAL_KEYS = new Set([
  "escape",
  "esc",
  "enter",
  "return",
  "tab",
  "space",
  "backspace",
  "delete",
  "insert",
  "clear",
  "home",
  "end",
  "pageUp",
  "pageDown",
  "up",
  "down",
  "left",
  "right",
  "f1",
  "f2",
  "f3",
  "f4",
  "f5",
  "f6",
  "f7",
  "f8",
  "f9",
  "f10",
  "f11",
  "f12",
]);
const CHARACTER_KEY = /^[a-z0-9`\-=[\]\\;',./!@#$%^&*()_+|~{}:<>?]$/;
const MODIFIER_PREFIX = /^(?:(?:ctrl|shift|alt|super)\+)*/;

function isBaseKey(key: string): boolean {
  return CHARACTER_KEY.test(key) || SPECIAL_KEYS.has(key);
}

function hasDistinctModifiers(prefix: string): boolean {
  const modifiers = prefix.split("+").filter((part) => part.length > 0);
  return (
    modifiers.every((modifier) => MODIFIERS.has(modifier)) &&
    new Set(modifiers).size === modifiers.length
  );
}

export function isKeyId(value: string): value is KeyId {
  const prefix = MODIFIER_PREFIX.exec(value)?.[0] ?? "";
  return hasDistinctModifiers(prefix) && isBaseKey(value.slice(prefix.length));
}
