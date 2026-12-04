import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

import { compile, lit, obj, unsafe } from "@earendil-works/pi-schema";
import { isFunction, isRuntimeRecord } from "@choco-pi/shared/runtime-values";

import type { Kinds, TypesMap } from "@ast-grep/napi/types/staticTypes.js";

export type * from "@ast-grep/napi";

type AstGrepNapiModule = typeof import("@ast-grep/napi");

export type AstGrepNapi = Pick<AstGrepNapiModule, "parse" | "Lang">;

const astGrepNapiNamespace = compile(
  obj(
    {
      parse: unsafe<AstGrepNapiModule["parse"]>(),
      Lang: unsafe<AstGrepNapiModule["Lang"]>(
        obj(
          {
            Html: lit("Html"),
            JavaScript: lit("JavaScript"),
            Tsx: lit("Tsx"),
            Css: lit("Css"),
            TypeScript: lit("TypeScript"),
          },
          { open: true },
        ),
      ),
    },
    { open: true },
  ),
);

const _require = createRequire(import.meta.url);

async function importInstalledAstGrepNapi(href: string): Promise<AstGrepNapi> {
  const namespace: unknown = await import(href);
  const parseIsCallable = isRuntimeRecord(namespace) && isFunction(namespace.parse);
  if (parseIsCallable && astGrepNapiNamespace.check(namespace)) return namespace;
  throw new Error(`@ast-grep/napi at ${href} does not export a parse function and Lang`);
}

export function loadAstGrepNapi(): Promise<AstGrepNapi> {
  try {
    const entry = _require.resolve("@ast-grep/napi");
    return importInstalledAstGrepNapi(pathToFileURL(entry).href);
  } catch {
    return import("@ast-grep/napi");
  }
}

/** Pattern matching strictness accepted by the native ast-grep engine, including "template", which the published `Strictness` type of @ast-grep/napi omits. */
export type AstGrepStrictness = "cst" | "smart" | "ast" | "relaxed" | "signature" | "template";

/** Pattern object form of an ast-grep rule pattern. */
export interface AstGrepPatternObject {
  context: string;
  selector?: string;
  strictness?: AstGrepStrictness;
}

/** Zero-based source position used by an ast-grep `range` rule. */
export interface AstGrepRulePosition {
  line: number;
  column: number;
}

/** Positional sibling constraint of an ast-grep `nthChild` rule. */
export interface AstGrepNthChildObject {
  position: string | number;
  ofRule?: AstGrepRule;
  reverse?: boolean;
}

/** ast-grep rule grammar as accepted by the native engine (https://ast-grep.github.io/reference/rule.html). */
export interface AstGrepRule {
  pattern?: string | AstGrepPatternObject;
  kind?: string;
  range?: { start: AstGrepRulePosition; end: AstGrepRulePosition };
  regex?: string;
  nthChild?: number | string | AstGrepNthChildObject;
  inside?: AstGrepRelation;
  has?: AstGrepRelation;
  precedes?: AstGrepRelation;
  follows?: AstGrepRelation;
  all?: AstGrepRule[];
  any?: AstGrepRule[];
  not?: AstGrepRule;
  matches?: string | Record<string, Record<string, AstGrepRule>>;
}

/** Relational ast-grep sub-rule with its stop condition and tree-sitter field. */
export interface AstGrepRelation extends AstGrepRule {
  stopBy?: "neighbor" | "end" | AstGrepRule;
  field?: string;
}

/**
 * Rule configuration passed to the native engine. It mirrors @ast-grep/napi's `NapiConfig`
 * but uses {@link AstGrepStrictness}, because the upstream `Strictness` type lacks "template"
 * although the native engine accepts it.
 */
export interface AstGrepNapiConfig {
  rule: AstGrepRule;
  constraints?: Record<string, AstGrepRule>;
  utils?: Record<string, AstGrepRule>;
}

declare module "@ast-grep/napi/types/sgnode.js" {
  interface SgNode<M extends TypesMap = TypesMap, out T extends Kinds<M> = Kinds<M>> {
    findAll(matcher: AstGrepNapiConfig): Array<SgNode<M>>;
  }
}
