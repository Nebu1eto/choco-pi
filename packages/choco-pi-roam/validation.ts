import { checkValue, type Schema, type Static, Validator } from "@earendil-works/pi-roam/v1";

export function validator<S extends Schema>(schema: S): Validator<Static<S>> {
  return new Validator<Static<S>>(schema, {}, (value) => checkValue(schema, value) === undefined);
}

export function decode<T>(expected: Validator<T>, text: string): T | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return expected.check(value) ? value : undefined;
  } catch {
    return undefined;
  }
}
