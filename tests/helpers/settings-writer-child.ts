import { parseJsonValue } from "@choco-pi/shared/json";
import { isFunction } from "@choco-pi/shared/runtime-values";
import { awaitedPromise, importModuleRecord } from "./runtime-load.ts";

const [moduleUrl, exportName, argsText] = process.argv.slice(2);
if (moduleUrl === undefined || exportName === undefined || argsText === undefined) {
  throw new Error("usage: settings-writer-child.ts <module-url> <export-name> <json-arguments>");
}
const args = parseJsonValue(argsText);
if (!Array.isArray(args)) throw new TypeError("the writer arguments must be a JSON array");
const module = await importModuleRecord(moduleUrl);
const writer = module[exportName];
if (!isFunction(writer))
  throw new TypeError(`${moduleUrl} does not export a function ${exportName}`);
const result = await awaitedPromise(writer(...args), exportName);
process.stdout.write(`${JSON.stringify(result ?? null)}\n`);
