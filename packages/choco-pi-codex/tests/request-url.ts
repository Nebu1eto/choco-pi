import { isString } from "@choco-pi/code-mode/value-guards";

export function requestUrl(input: string | URL | Request): string {
  if (isString(input)) return input;
  return input instanceof URL ? input.href : input.url;
}
