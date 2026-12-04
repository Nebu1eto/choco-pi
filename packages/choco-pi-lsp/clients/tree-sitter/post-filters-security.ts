import {
  enclosingBindingName,
  isLikelySqlAlchemyReceiver,
  isSafeSqlAlchemyExpressionCall,
  newUrlBaseVarName,
  resolvesToFileLiteralConst,
  resolvesToFixedNewUrlConst,
} from "./post-filter-helpers.ts";
import type { PostFilterContext, PostFilterTable } from "./post-filter-context.ts";
import type { TreeSitterNode } from "./shared.ts";

const SECRET_NAME_PATTERNS = [
  /api[_-]?key/,
  /api[_-]?secret/,
  /password/,
  /passwd/,
  /secret/,
  /token/,
  /auth/,
  /private[_-]?key/,
  /access[_-]?token/,
  /credentials/,
  /aws[_-]?secret/,
  /github[_-]?token/,
  /client[_-]?secret/,
];

const SSRF_REQUEST_FUNCTIONS = new Set([
  "fetch",
  "request",
  "get",
  "post",
  "put",
  "patch",
  "delete",
]);

const HTTP_CLIENT_OBJECTS = new Set([
  "axios",
  "http",
  "https",
  "got",
  "request",
  "superagent",
  "undici",
]);

const EXTERNAL_INPUT_HINT =
  /user|external|remote|input|target|webhook|callback|redirect|untrusted|arbitrary/i;

const SENSITIVE_RANDOM_TARGET =
  /token|secret|password|key|nonce|salt|csrf|auth|session|credential|hash|otp|pin/i;

const SQL_EXECUTION_METHODS = new Set(["execute", "executemany", "query", "raw"]);

function isScreamingCaseConstant(name: string): boolean {
  return name === name.toUpperCase() && /[A-Z]/.test(name);
}

function looksLikeHardcodedSecret({ captures }: PostFilterContext): boolean {
  const varName = captures.VARNAME?.text ?? "";
  if (isScreamingCaseConstant(varName)) return false;
  const varNameLower = varName.toLowerCase();
  return SECRET_NAME_PATTERNS.some((pattern) => pattern.test(varNameLower));
}

function isTsCommandInjectionSink({ captures }: PostFilterContext): boolean {
  return (
    captures.MOD?.text === "child_process" && /^(exec|execSync)$/.test(captures.FN?.text ?? "")
  );
}

function resolvesToFixedUrl(
  urlNode: TreeSitterNode | undefined,
  rootNode: TreeSitterNode | undefined,
): boolean {
  if (!rootNode || !urlNode) return false;
  if (urlNode.type === "identifier" && resolvesToFileLiteralConst(urlNode.text ?? "", rootNode)) {
    return true;
  }
  const urlVar = newUrlBaseVarName(urlNode);
  return !!urlVar && resolvesToFixedNewUrlConst(urlVar, rootNode);
}

function looksLikeExternalInput(urlText: string): boolean {
  return urlText.includes(".") || EXTERNAL_INPUT_HINT.test(urlText);
}

function isTsSsrfSink({ captures, rootNode }: PostFilterContext): boolean {
  const fn = captures.FN?.text ?? "";
  const obj = captures.OBJ?.text ?? "";
  const urlText = captures.URL?.text ?? "";
  if (!SSRF_REQUEST_FUNCTIONS.has(fn)) return false;
  if (resolvesToFixedUrl(captures.URL, rootNode)) return false;
  if (!looksLikeExternalInput(urlText)) return false;
  if (!obj) return fn === "fetch";
  return HTTP_CLIENT_OBJECTS.has(obj);
}

function usesWeakHashAlgorithm({ captures }: PostFilterContext): boolean {
  return captures.FN?.text === "createHash" && /^(md5|sha1)$/i.test(captures.ALG?.text ?? "");
}

function seedsSensitiveValueWithMathRandom({ captures }: PostFilterContext): boolean {
  if (captures.OBJ?.text !== "Math" || captures.FN?.text !== "random") return false;
  const varName = enclosingBindingName(captures.CALL ?? captures.VAR);
  return SENSITIVE_RANDOM_TARGET.test(varName);
}

function isPyCommandInjectionSink({ captures }: PostFilterContext): boolean {
  const mod = captures.MOD?.text ?? "";
  const fn = captures.FN?.text ?? "";
  const kw = captures.KW?.text ?? "";
  if (mod === "os") return /^(system|popen)$/.test(fn);
  return (
    mod === "subprocess" && /^(run|Popen|call|check_output|check_call)$/.test(fn) && kw === "shell"
  );
}

function isGoCommandInjectionSink({ captures }: PostFilterContext): boolean {
  return (
    captures.PKG?.text === "exec" &&
    /^(Command|CommandContext)$/.test(captures.FN?.text ?? "") &&
    /^"(sh|bash|zsh|cmd|powershell|pwsh)"$/.test(captures.SHELL?.text ?? "") &&
    /^"(-c|\/c)"$/.test(captures.FLAG?.text ?? "")
  );
}

function isRubyCommandInjectionSink({ captures }: PostFilterContext): boolean {
  return /^(system|exec|spawn|popen|capture3|capture2|capture2e)$/.test(captures.FN?.text ?? "");
}

function isPySsrfSink({ captures }: PostFilterContext): boolean {
  return (
    captures.MOD?.text === "requests" &&
    /^(get|post|put|patch|delete|request|head|options)$/.test(captures.FN?.text ?? "")
  );
}

function isPyPathTraversalSink({ captures }: PostFilterContext): boolean {
  return /^(open|read_text|read_bytes|write_text|write_bytes|remove|unlink|rmdir)$/.test(
    captures.FN?.text ?? "",
  );
}

function isGoPathTraversalSink({ captures }: PostFilterContext): boolean {
  return (
    /^(os|ioutil)$/.test(captures.PKG?.text ?? "") &&
    /^(Open|OpenFile|ReadFile|WriteFile|Create|Remove|RemoveAll)$/.test(captures.FN?.text ?? "")
  );
}

function isPySqlInjectionSink({ captures }: PostFilterContext): boolean {
  const fn = captures.FN?.text ?? "";
  if (!SQL_EXECUTION_METHODS.has(fn)) return false;
  const sqlNode = captures.SQL;
  const receiver = captures.OBJ?.text ?? "";
  if (fn === "execute" && isLikelySqlAlchemyReceiver(receiver)) return false;
  return !(sqlNode && isSafeSqlAlchemyExpressionCall(sqlNode));
}

function isGoSqlInjectionSink({ captures }: PostFilterContext): boolean {
  return (
    /^(Query|QueryContext|QueryRow|QueryRowContext|Exec|ExecContext)$/.test(
      captures.DBFN?.text ?? "",
    ) &&
    captures.FMTPKG?.text === "fmt" &&
    captures.FMTFN?.text === "Sprintf"
  );
}

function isPyInsecureDeserializationSink({ captures }: PostFilterContext): boolean {
  return (
    /^(pickle|yaml)$/.test(captures.MOD?.text ?? "") &&
    /^(load|loads|unsafe_load)$/.test(captures.FN?.text ?? "")
  );
}

function isRubyInsecureDeserializationSink({ captures }: PostFilterContext): boolean {
  return (
    /^(Marshal|YAML|Psych)$/.test(captures.MOD?.text ?? "") &&
    /^(load|unsafe_load)$/.test(captures.FN?.text ?? "")
  );
}

export const SECURITY_POST_FILTERS: PostFilterTable = {
  check_secret_pattern: looksLikeHardcodedSecret,
  ts_command_injection_sink: isTsCommandInjectionSink,
  ts_ssrf_sink: isTsSsrfSink,
  ts_weak_hash_algorithm: usesWeakHashAlgorithm,
  ts_insecure_random_source: seedsSensitiveValueWithMathRandom,
  py_command_injection_sink: isPyCommandInjectionSink,
  go_command_injection_sink: isGoCommandInjectionSink,
  ruby_command_injection_sink: isRubyCommandInjectionSink,
  py_ssrf_sink: isPySsrfSink,
  py_path_traversal_sink: isPyPathTraversalSink,
  go_path_traversal_sink: isGoPathTraversalSink,
  py_sql_injection_sink: isPySqlInjectionSink,
  go_sql_injection_sink: isGoSqlInjectionSink,
  py_insecure_deserialization_sink: isPyInsecureDeserializationSink,
  ruby_insecure_deserialization_sink: isRubyInsecureDeserializationSink,
};
