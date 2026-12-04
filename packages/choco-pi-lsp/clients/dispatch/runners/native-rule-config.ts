import {
  arr,
  compile,
  map,
  num,
  obj,
  oneOf,
  opt,
  recursive,
  str,
  union,
  bool,
} from "@earendil-works/pi-schema";
import type {
  AstGrepNapiConfig,
  AstGrepRule,
  AstGrepStrictness,
} from "../../deps/ast-grep-napi.ts";
import type { RuntimeGuard } from "../../../tools/runtime-values.ts";
import type { LspBoundaryValue } from "../../runtime-guards.ts";
import type { YamlRule } from "./yaml-rule-parser.ts";

const STRICTNESS_VALUES = [
  "cst",
  "smart",
  "ast",
  "relaxed",
  "signature",
  "template",
] as const satisfies readonly AstGrepStrictness[];

const PatternObjectSchema = obj(
  { context: str(), selector: opt(str()), strictness: opt(oneOf(STRICTNESS_VALUES)) },
  { open: true },
);

const PositionSchema = obj({ line: num(), column: num() }, { open: true });

const AstGrepRuleSchema = recursive<AstGrepRule>("AstGrepRule", (self) => {
  const relation = obj(
    {
      ...ruleProperties(),
      stopBy: opt(union([oneOf(["neighbor", "end"]), self])),
      field: opt(str()),
    },
    { open: true },
  );
  function ruleProperties() {
    return {
      pattern: opt(union([str(), PatternObjectSchema])),
      kind: opt(str()),
      range: opt(obj({ start: PositionSchema, end: PositionSchema }, { open: true })),
      regex: opt(str()),
      nthChild: opt(
        union([
          num(),
          str(),
          obj(
            { position: union([str(), num()]), ofRule: opt(self), reverse: opt(bool()) },
            { open: true },
          ),
        ]),
      ),
      all: opt(arr(self)),
      any: opt(arr(self)),
      not: opt(self),
      matches: opt(union([str(), map(map(self))])),
    };
  }
  return obj(
    {
      ...ruleProperties(),
      inside: opt(relation),
      has: opt(relation),
      precedes: opt(relation),
      follows: opt(relation),
    },
    { open: true },
  );
});

const nativeRuleConfigCheck = compile(
  obj(
    {
      rule: AstGrepRuleSchema,
      constraints: opt(map(AstGrepRuleSchema)),
      utils: opt(map(AstGrepRuleSchema)),
    },
    { open: true },
  ),
);

const isAstGrepNapiConfig: RuntimeGuard<AstGrepNapiConfig> = nativeRuleConfigCheck.check;

interface NativeRuleConfigCandidate {
  rule: LspBoundaryValue;
  constraints?: LspBoundaryValue;
  utils?: LspBoundaryValue;
}

export type NativeRuleConfigResult =
  | { kind: "valid"; config: AstGrepNapiConfig }
  | { kind: "invalid"; reason: string };

export function nativeRuleConfig(rule: YamlRule): NativeRuleConfigResult {
  const candidate: NativeRuleConfigCandidate = { rule: rule.rule };
  if (rule.constraints) candidate.constraints = rule.constraints;
  if (rule.utils) candidate.utils = rule.utils;
  if (isAstGrepNapiConfig(candidate)) return { kind: "valid", config: candidate };
  const [firstError] = nativeRuleConfigCheck.errors(candidate);
  const reason = firstError
    ? `invalid rule grammar at ${firstError.path || "/"}: ${firstError.message}`
    : "invalid rule grammar";
  return { kind: "invalid", reason };
}
