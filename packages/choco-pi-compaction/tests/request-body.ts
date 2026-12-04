import { isString } from "../src/guards.ts";

export function requestBodyText(init: RequestInit | undefined, fallback = ""): string {
  const body = init?.body;
  return isString(body) ? body : fallback;
}

export function requestUrl(input: string | URL | Request): string {
  if (isString(input)) return input;
  return input instanceof URL ? input.href : input.url;
}
