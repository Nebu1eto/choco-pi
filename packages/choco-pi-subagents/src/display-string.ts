import { isRuntimeRecord } from "@choco-pi/shared/runtime-values";

type DisplayValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | DisplayValue[]
  | { [key: string]: DisplayValue };

export function displayString(value: DisplayValue): string {
  if (Array.isArray(value))
    return value
      .map((item) => (item === null || item === undefined ? "" : displayString(item)))
      .join(",");
  if (isRuntimeRecord(value)) return Object.prototype.toString.call(value);
  return String(value);
}
