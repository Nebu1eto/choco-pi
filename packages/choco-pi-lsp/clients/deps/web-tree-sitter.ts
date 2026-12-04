import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

import { compile, obj, unsafe } from "@earendil-works/pi-schema";
import { isFunction, isRuntimeRecord, type RuntimeValue } from "@choco-pi/shared/runtime-values";

export type * from "web-tree-sitter";

type WebTreeSitterModule = typeof import("web-tree-sitter");

export type WebTreeSitter = Pick<WebTreeSitterModule, "Parser" | "Language" | "Query">;

const webTreeSitterNamespace = compile(
  obj(
    {
      Parser: unsafe<WebTreeSitterModule["Parser"]>(),
      Language: unsafe<WebTreeSitterModule["Language"]>(),
      Query: unsafe<WebTreeSitterModule["Query"]>(),
    },
    { open: true },
  ),
);

const _require = createRequire(import.meta.url);

function exposesWebTreeSitterCallables(namespace: RuntimeValue): boolean {
  if (!isRuntimeRecord(namespace)) return false;
  const { Parser, Language, Query } = namespace;
  return (
    isFunction(Parser) &&
    "init" in Parser &&
    isFunction(Parser.init) &&
    isFunction(Language) &&
    "load" in Language &&
    isFunction(Language.load) &&
    isFunction(Query)
  );
}

async function importInstalledWebTreeSitter(href: string): Promise<WebTreeSitter> {
  const namespace: unknown = await import(href);
  if (exposesWebTreeSitterCallables(namespace) && webTreeSitterNamespace.check(namespace)) {
    return namespace;
  }
  throw new Error(
    `web-tree-sitter at ${href} does not export Parser.init, Language.load and Query as functions`,
  );
}

export function loadWebTreeSitter(): Promise<WebTreeSitter> {
  try {
    const entry = _require.resolve("web-tree-sitter");
    return importInstalledWebTreeSitter(pathToFileURL(entry).href);
  } catch {
    return import("web-tree-sitter");
  }
}
