import {
  failOpen,
  hasAncestorOfType,
  type PostFilterContext,
  type PostFilterTable,
} from "./post-filter-context.ts";
import type { TreeSitterNode } from "./shared.ts";

const ZERO_FILL_VALUE = /^(?:0|0x0+|NULL|nullptr)$/;

const SENSITIVE_BUFFER_NAME =
  /(?:pass(?:word)?|passwd|secret|token|api_?key|private_?key|credential|auth|pin)/i;

const SENSITIVE_ARGUMENT_NAME =
  /password|secret|key|token|credential|auth|private|passwd|pin|salt|nonce|iv|seed/i;

const C_STDLIB_NAMES = new Set([
  "malloc",
  "calloc",
  "realloc",
  "free",
  "alloca",
  "printf",
  "fprintf",
  "sprintf",
  "snprintf",
  "vprintf",
  "vfprintf",
  "vsprintf",
  "vsnprintf",
  "scanf",
  "fscanf",
  "sscanf",
  "vscanf",
  "vfscanf",
  "vsscanf",
  "strcpy",
  "strncpy",
  "strcat",
  "strncat",
  "strcmp",
  "strncmp",
  "strlen",
  "strchr",
  "strrchr",
  "strstr",
  "strerror",
  "memcpy",
  "memmove",
  "memset",
  "memcmp",
  "memchr",
  "fopen",
  "fclose",
  "fread",
  "fwrite",
  "fgets",
  "fputs",
  "getc",
  "putc",
  "getchar",
  "putchar",
  "exit",
  "abort",
  "assert",
  "errno",
  "abs",
  "labs",
  "llabs",
  "div",
  "ldiv",
  "lldiv",
  "atoi",
  "atol",
  "atoll",
  "strtol",
  "strtoll",
  "strtoul",
  "strtoull",
  "strtod",
  "strtof",
  "strtold",
  "qsort",
  "bsearch",
  "time",
  "clock",
  "difftime",
  "mktime",
  "strftime",
  "getenv",
  "setenv",
  "putenv",
  "system",
  "isalpha",
  "isdigit",
  "isalnum",
  "isspace",
  "isupper",
  "islower",
  "toupper",
  "tolower",
  "sizeof",
  "offsetof",
  "NULL",
  "EXIT_SUCCESS",
  "EXIT_FAILURE",
]);

function zeroFillsSensitiveBuffer({ captures }: PostFilterContext): boolean {
  const destination = captures.DEST?.text ?? "";
  const value = captures.VALUE?.text?.trim() ?? "";
  if (!ZERO_FILL_VALUE.test(value)) return false;
  return SENSITIVE_BUFFER_NAME.test(destination);
}

function constructsLockWithoutArguments({ captures }: PostFilterContext): boolean {
  const decl = captures.DECL;
  if (!decl) return false;
  return !(decl.parent?.children ?? []).some((sibling) => sibling.type === "argument_list");
}

function isSingleValueCaseRange({ captures }: PostFilterContext): boolean {
  const start = captures.START?.text ?? "";
  const end = captures.END?.text ?? "";
  return start === end;
}

function jumpsBackward({ captures }: PostFilterContext): boolean {
  const label = captures.LABEL;
  const gotoNode = captures.GOTO;
  if (!label || !gotoNode) return false;
  return label.startIndex < gotoNode.startIndex;
}

function compoundStatementDepth(node: TreeSitterNode): number {
  let depth = 0;
  let ancestor = node.parent;
  while (ancestor) {
    if (ancestor.type === "compound_statement") depth++;
    ancestor = ancestor.parent;
  }
  return depth;
}

function targetsInnerBlock({ captures }: PostFilterContext): boolean {
  const target = captures.TARGET;
  if (!target) return false;
  return compoundStatementDepth(target) >= 2;
}

function firstCallArgument(callNode: TreeSitterNode): TreeSitterNode | undefined {
  const argList = callNode.children?.find(
    (child: TreeSitterNode) => child.type === "argument_list",
  );
  return argList?.children?.find((child: TreeSitterNode) => child.isNamed);
}

function passesSensitiveFirstArgument({ captures }: PostFilterContext): boolean {
  const callNode = captures.CALL;
  if (callNode?.type !== "call_expression") return false;
  const firstArg = firstCallArgument(callNode);
  if (!firstArg) return false;
  return SENSITIVE_ARGUMENT_NAME.test(firstArg.text ?? "");
}

function isStdlibName({ captures }: PostFilterContext): boolean {
  return C_STDLIB_NAMES.has(captures.NAME?.text ?? "");
}

function isOctalLiteral({ captures }: PostFilterContext): boolean {
  return /^0[0-7]+$/.test(captures.NUM?.text ?? "");
}

function isNoreturnAttribute({ captures }: PostFilterContext): boolean {
  return (captures.ATTR?.text ?? "") === "noreturn";
}

function isLabelInSwitch({ captures }: PostFilterContext): boolean {
  const stmt = captures.STMT;
  if (!stmt) return false;
  return hasAncestorOfType(stmt, "switch_statement");
}

export const C_POST_FILTERS: PostFilterTable = {
  memset_for_sensitive_data: failOpen(zeroFillsSensitiveBuffer),
  scoped_lock_empty_args: constructsLockWithoutArguments,
  case_range_single_value: isSingleValueCaseRange,
  goto_jumps_backward: jumpsBackward,
  goto_targets_inner_block: targetsInnerBlock,
  c_memset_sensitive_arg: passesSensitiveFirstArgument,
  c_stdlib_name: isStdlibName,
  c_octal_literal: isOctalLiteral,
  c_noreturn_attr: isNoreturnAttribute,
  c_label_in_switch: isLabelInSwitch,
};
