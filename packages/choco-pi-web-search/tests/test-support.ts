import { compile, obj, type Properties, type Schema } from "@earendil-works/pi-schema";
import { parseJsonValue } from "@choco-pi/shared/json";

export function decodeJson<Value>(schema: Schema<Value>, text: string): Value {
  const parsed = parseJsonValue(text);
  const validator = compile(schema);
  if (!validator.check(parsed)) {
    throw new Error(`Unexpected JSON shape: ${text.slice(0, 2_000)}`);
  }
  return parsed;
}

export function openObject<const Fields extends Properties>(properties: Fields) {
  return obj(properties, { open: true });
}

export function rejectWith(cause: unknown): Promise<never> {
  return new Promise<never>(() => {
    throw cause;
  });
}

export function requestUrl(input: string | URL | Request): string {
  if (input instanceof Request) return input.url;
  return input instanceof URL ? input.href : input;
}

export function settle<Value>(run: () => Value | PromiseLike<Value>): Promise<Value> {
  return new Promise<Value>((resolve) => {
    resolve(run());
  });
}
