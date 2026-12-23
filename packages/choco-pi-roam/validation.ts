import { checkValue, type Schema, type Static, Validator } from "@earendil-works/pi-roam/v1";

export function validator<S extends Schema>(schema: S): Validator<Static<S>> {
  return new Validator<Static<S>>(schema, {}, (value) => checkValue(schema, value) === undefined);
}
