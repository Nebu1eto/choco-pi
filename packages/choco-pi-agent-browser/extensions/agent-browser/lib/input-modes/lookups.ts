import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import { readFile, readdir } from "node:fs/promises";
import { extname, join } from "node:path";

import { redactInvocationArgs, redactSensitiveText } from "../runtime.ts";
import {
  type CompilationResult,
  type InputRecord,
  type InputValue,
  getBatchResultItems,
  isInputRecord,
  isNonEmptyString,
  isNumber,
  isString,
  validateLookupMaxWorkspaceFiles,
} from "./shared.ts";
import {
  SOURCE_LOOKUP_DEFAULT_MAX_WORKSPACE_FILES,
  SOURCE_LOOKUP_IGNORED_DIRECTORIES,
  SOURCE_LOOKUP_WORKSPACE_EXTENSIONS,
  type AgentBrowserNetworkSourceLookupAnalysis,
  type AgentBrowserNetworkSourceLookupCandidate,
  type AgentBrowserNetworkSourceLookupRequest,
  type AgentBrowserNetworkSourceLookupStatus,
  type AgentBrowserSourceLookupAnalysis,
  type AgentBrowserSourceLookupAnalysisContext,
  type AgentBrowserSourceLookupCandidate,
  type AgentBrowserSourceLookupStatus,
  type CompiledAgentBrowserNetworkSourceLookup,
  type CompiledAgentBrowserSourceLookup,
  type CompiledAgentBrowserSourceLookupStep,
} from "./types.ts";
import { isRuntimeArray } from "../parsing.ts";

const SOURCE_LOOKUP_TARGET_FIELDS = ["selector", "react_fiber_id", "component_name"] as const;

function getOptionalNonEmptyStringError(
  input: InputRecord,
  prefix: string,
  fields: readonly string[],
): string | undefined {
  const invalidField = fields.find(
    (field) => input[field] !== undefined && !isNonEmptyString(input[field]),
  );
  return invalidField
    ? `${prefix}.${invalidField} must be a non-empty string when provided.`
    : undefined;
}

function getSourceLookupInputError(input: InputRecord): string | undefined {
  const fieldError = getOptionalNonEmptyStringError(
    input,
    "source_lookup",
    SOURCE_LOOKUP_TARGET_FIELDS,
  );
  if (fieldError) return fieldError;
  if (SOURCE_LOOKUP_TARGET_FIELDS.every((field) => input[field] === undefined)) {
    return "source_lookup requires selector, react_fiber_id, or component_name.";
  }
  if (input.include_dom_hints !== undefined && !isBoolean(input.include_dom_hints)) {
    return "source_lookup.include_dom_hints must be a boolean when provided.";
  }
  return undefined;
}

function isBoolean(value: InputValue): boolean {
  return value === true || value === false;
}

function getOptionalString(value: InputValue): string | undefined {
  return isString(value) ? value : undefined;
}

function buildSourceLookupSteps(
  selector: InputValue,
  reactFiberId: InputValue,
  componentName: InputValue,
  includeDomHints: boolean,
): CompiledAgentBrowserSourceLookupStep[] {
  const steps: CompiledAgentBrowserSourceLookupStep[] = [];
  if (isString(selector)) {
    steps.push({ action: "dom", args: ["is", "visible", selector] });
    if (includeDomHints) {
      steps.push({ action: "dom", args: ["get", "html", selector] });
    }
  }
  if (isString(reactFiberId)) {
    steps.push({ action: "react", args: ["react", "inspect", reactFiberId] });
  }
  if (isString(componentName)) {
    steps.push({ action: "react", args: ["react", "tree"] });
  }
  return steps;
}

export function compileAgentBrowserSourceLookup(
  input: RuntimeValue,
): CompilationResult<CompiledAgentBrowserSourceLookup> {
  if (!isInputRecord(input)) {
    return { error: "source_lookup must be an object." };
  }
  const inputError = getSourceLookupInputError(input);
  if (inputError) return { error: inputError };
  const maxWorkspaceFiles = validateLookupMaxWorkspaceFiles(
    input.max_workspace_files,
    "source_lookup.max_workspace_files",
  );
  if (maxWorkspaceFiles.error) return { error: maxWorkspaceFiles.error };
  const { component_name: componentName, react_fiber_id: reactFiberId, selector } = input;
  const includeDomHints = input.include_dom_hints !== false;
  const steps = buildSourceLookupSteps(selector, reactFiberId, componentName, includeDomHints);
  return {
    compiled: {
      args: ["batch"],
      query: {
        componentName: getOptionalString(componentName),
        includeDomHints,
        maxWorkspaceFiles: maxWorkspaceFiles.value ?? SOURCE_LOOKUP_DEFAULT_MAX_WORKSPACE_FILES,
        reactFiberId: getOptionalString(reactFiberId),
        selector: getOptionalString(selector),
      },
      stdin: JSON.stringify(steps.map((step) => step.args)),
      steps,
    },
  };
}

function extractStringField(value: InputRecord, names: string[]): string | undefined {
  for (const name of names) {
    const field = value[name];
    if (isNonEmptyString(field)) return field;
  }
  return undefined;
}

function extractNumberField(value: InputRecord, names: string[]): number | undefined {
  for (const name of names) {
    const field = value[name];
    if (isNumber(field) && Number.isFinite(field)) return field;
    if (isString(field) && /^\d+$/.test(field)) return Number(field);
  }
  return undefined;
}

function candidateKey(candidate: AgentBrowserSourceLookupCandidate): string {
  return [
    candidate.source,
    candidate.file ?? "",
    candidate.line ?? "",
    candidate.column ?? "",
    candidate.componentName ?? "",
  ].join(":");
}

function addSourceLookupCandidate(
  candidates: AgentBrowserSourceLookupCandidate[],
  candidate: AgentBrowserSourceLookupCandidate,
): void {
  if (!candidates.some((existing) => candidateKey(existing) === candidateKey(candidate))) {
    candidates.push(candidate);
  }
}

type SourceCandidateOrigin = "react-inspect" | "dom-attribute";

const SOURCE_FILE_TEXT_PATTERN =
  /([A-Za-z0-9_./@-]+\.(?:tsx|jsx|ts|js))(?:[:#](\d+))?(?:[:#](\d+))?/g;
const SOURCE_FILE_FIELD_NAMES = [
  "file",
  "fileName",
  "filename",
  "filePath",
  "path",
  "source",
  "url",
];

function getSourceCandidateConfidence(
  source: SourceCandidateOrigin,
): AgentBrowserSourceLookupCandidate["confidence"] {
  return source === "react-inspect" ? "high" : "medium";
}

function collectSourceCandidatesFromText(
  text: string,
  source: SourceCandidateOrigin,
  candidates: AgentBrowserSourceLookupCandidate[],
  evidence: string[],
): void {
  for (const match of text.matchAll(SOURCE_FILE_TEXT_PATTERN)) {
    addSourceLookupCandidate(candidates, {
      column: match[3] ? Number(match[3]) : undefined,
      confidence: getSourceCandidateConfidence(source),
      evidence,
      file: match[1],
      line: match[2] ? Number(match[2]) : undefined,
      source,
    });
  }
}

function collectSourceCandidateFromRecord(
  value: InputRecord,
  source: SourceCandidateOrigin,
  candidates: AgentBrowserSourceLookupCandidate[],
  evidence: string[],
): void {
  const file = extractStringField(value, SOURCE_FILE_FIELD_NAMES);
  if (!file || !/\.(?:tsx|jsx|ts|js)(?:$|[:?#])/.test(file)) return;
  addSourceLookupCandidate(candidates, {
    column: extractNumberField(value, ["column", "columnNumber", "col"]),
    confidence: getSourceCandidateConfidence(source),
    evidence,
    file,
    line: extractNumberField(value, ["line", "lineNumber"]),
    source,
  });
}

function collectSourceCandidatesFromValue(
  value: RuntimeValue,
  source: SourceCandidateOrigin,
  candidates: AgentBrowserSourceLookupCandidate[],
  evidence: string[],
  depth = 0,
): void {
  if (depth > 6 || value === undefined || value === null) return;
  if (isString(value)) {
    collectSourceCandidatesFromText(value, source, candidates, evidence);
    return;
  }
  const nestedValues = isRuntimeArray(value) ? value : undefined;
  if (nestedValues) {
    for (const item of nestedValues)
      collectSourceCandidatesFromValue(item, source, candidates, evidence, depth + 1);
    return;
  }
  if (!isInputRecord(value)) return;
  collectSourceCandidateFromRecord(value, source, candidates, evidence);
  for (const nested of Object.values(value)) {
    collectSourceCandidatesFromValue(nested, source, candidates, evidence, depth + 1);
  }
}

function getHtmlAttributeValue(html: string, name: string): string | undefined {
  const pattern = new RegExp(`${name}=["']([^"']+)["']`, "i");
  return pattern.exec(html)?.[1];
}

function collectDomSourceCandidates(
  html: RuntimeValue,
  candidates: AgentBrowserSourceLookupCandidate[],
): void {
  if (!isString(html)) return;
  const file = getHtmlAttributeValue(
    html,
    "(?:data-source-file|data-file|data-component-file|data-source)",
  );
  if (file && /\.(?:tsx|jsx|ts|js)$/.test(file)) {
    const line = getHtmlAttributeValue(html, "(?:data-source-line|data-line)");
    const column = getHtmlAttributeValue(html, "(?:data-source-column|data-column)");
    addSourceLookupCandidate(candidates, {
      column: column && /^\d+$/.test(column) ? Number(column) : undefined,
      confidence: "medium",
      evidence: ["selector HTML contained source-like data attributes"],
      file,
      line: line && /^\d+$/.test(line) ? Number(line) : undefined,
      source: "dom-attribute",
    });
  }
  collectSourceCandidatesFromValue(html, "dom-attribute", candidates, [
    "selector HTML contained source-like text",
  ]);
}

async function walkWorkspaceSourceFiles(root: string, maxFiles: number): Promise<string[]> {
  const files: string[] = [];
  async function visit(directory: string): Promise<void> {
    if (files.length >= maxFiles) return;
    let entries: Array<{ isDirectory: () => boolean; isFile: () => boolean; name: string }>;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (files.length >= maxFiles) return;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!SOURCE_LOOKUP_IGNORED_DIRECTORIES.has(entry.name)) await visit(path);
      } else if (entry.isFile() && SOURCE_LOOKUP_WORKSPACE_EXTENSIONS.has(extname(entry.name))) {
        files.push(path);
      }
    }
  }
  await visit(root);
  return files;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function collectWorkspaceComponentCandidates(
  query: CompiledAgentBrowserSourceLookup["query"],
  cwd: string,
  candidates: AgentBrowserSourceLookupCandidate[],
  limitations: string[],
): Promise<void> {
  if (!query.componentName) return;
  const files = await walkWorkspaceSourceFiles(cwd, query.maxWorkspaceFiles);
  if (files.length >= query.maxWorkspaceFiles) {
    limitations.push(`Workspace source scan stopped at ${query.maxWorkspaceFiles} files.`);
  }
  const componentPattern = new RegExp(
    `(?:function|class)\\s+${escapeRegExp(query.componentName)}\\b|(?:const|let|var)\\s+${escapeRegExp(query.componentName)}\\s*=|export\\s+default\\s+function\\s+${escapeRegExp(query.componentName)}\\b`,
  );
  for (const file of files) {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch {
      continue;
    }
    const match = componentPattern.exec(text);
    if (!match) continue;
    const line = text.slice(0, match.index).split("\n").length;
    addSourceLookupCandidate(candidates, {
      componentName: query.componentName,
      confidence: "low",
      evidence: [`local workspace contains a matching ${query.componentName} declaration`],
      file,
      line,
      source: "workspace-search",
    });
    if (candidates.filter((candidate) => candidate.source === "workspace-search").length >= 10)
      break;
  }
}

function collectBatchSourceCandidates(
  items: InputRecord[],
  candidates: AgentBrowserSourceLookupCandidate[],
): boolean {
  let unsupported = false;
  for (const item of items) {
    const command = Array.isArray(item.command) ? item.command : [];
    const result = getResultPayload(item);
    if (item.success === false && command[0] === "react") unsupported = true;
    if (command[0] === "react" && command[1] === "inspect") {
      collectSourceCandidatesFromValue(result, "react-inspect", candidates, [
        "react inspect returned source-like metadata",
      ]);
    }
    if (command[0] === "get" && command[1] === "html") {
      collectDomSourceCandidates(result, candidates);
    }
  }
  return unsupported;
}

function getSourceLookupStatus(
  candidateCount: number,
  unsupported: boolean,
): AgentBrowserSourceLookupStatus {
  if (candidateCount > 0) return "candidates-found";
  return unsupported ? "unsupported" : "no-candidates";
}

function formatSourceLookupSummary(
  status: AgentBrowserSourceLookupStatus,
  candidateCount: number,
  electronWorkspaceRoot: string | undefined,
): string {
  if (status === "candidates-found")
    return `Source lookup found ${candidateCount} candidate location(s).`;
  if (status === "unsupported")
    return "Source lookup could not inspect React metadata in this session.";
  if (electronWorkspaceRoot !== undefined)
    return `Source lookup found no candidate locations. The workspace scan was limited to ${electronWorkspaceRoot}; packaged Electron app code may live outside that cwd in app resources or app.asar.`;
  return "Source lookup found no candidate locations.";
}

export async function analyzeSourceLookupResults(
  data: RuntimeValue,
  compiled: CompiledAgentBrowserSourceLookup,
  cwd: string,
  context?: AgentBrowserSourceLookupAnalysisContext,
): Promise<AgentBrowserSourceLookupAnalysis> {
  const candidates: AgentBrowserSourceLookupCandidate[] = [];
  const limitations = [
    "Experimental lookup only reports candidates with evidence; it cannot guarantee a DOM node maps to one source file.",
    "React source hints require the page to be opened with --enable react-devtools and source information from the app build.",
  ];
  const unsupported = collectBatchSourceCandidates(getBatchResultItems(data), candidates);
  await collectWorkspaceComponentCandidates(compiled.query, cwd, candidates, limitations);
  const status = getSourceLookupStatus(candidates.length, unsupported);
  const electronContext = status === "no-candidates" ? context?.electronContext : undefined;
  const workspaceRoot = context?.workspaceRoot ?? cwd;
  if (electronContext) {
    limitations.push(
      `Workspace source scan is limited to the Pi tool session cwd: ${workspaceRoot}.`,
      "Packaged Electron app code may live inside installed app resources or app.asar outside the workspace; the wrapper does not unpack asar files or scan app bundle resources.",
    );
  }
  return {
    candidates,
    electronContext,
    limitations,
    status,
    summary: formatSourceLookupSummary(
      status,
      candidates.length,
      electronContext ? workspaceRoot : undefined,
    ),
    workspaceRoot: electronContext ? workspaceRoot : undefined,
  };
}

function isValidNamespaceInput(namespace: InputValue): boolean {
  if (namespace === undefined) return true;
  return isString(namespace) && (namespace === "" || namespace.trim().length > 0);
}

function getNetworkSourceLookupInputError(input: InputRecord): string | undefined {
  const targetError = getOptionalNonEmptyStringError(input, "network_source_lookup", [
    "filter",
    "request_id",
  ]);
  if (targetError) return targetError;
  if (!isValidNamespaceInput(input.namespace))
    return "network_source_lookup.namespace must be a non-empty string or the empty default namespace when provided.";
  const scopeError = getOptionalNonEmptyStringError(input, "network_source_lookup", [
    "session",
    "url",
  ]);
  if (scopeError) return scopeError;
  if (input.filter === undefined && input.request_id === undefined && input.url === undefined)
    return "network_source_lookup requires request_id, filter, or url.";
  return undefined;
}

function buildNetworkSourceLookupSteps(
  requestId: string | undefined,
  effectiveFilter: string | undefined,
): Array<{ action: "network"; args: string[] }> {
  const steps: Array<{ action: "network"; args: string[] }> = [];
  if (requestId !== undefined) {
    steps.push({ action: "network", args: ["network", "request", requestId] });
  }
  if (effectiveFilter) {
    steps.push({ action: "network", args: ["network", "requests", "--filter", effectiveFilter] });
  }
  return steps;
}

function buildNetworkSourceLookupArgs(
  namespace: string | undefined,
  session: string | undefined,
): string[] {
  const args: string[] = [];
  if (namespace !== undefined) args.push("--namespace", namespace);
  if (session !== undefined) args.push("--session", session);
  args.push("batch");
  return args;
}

export function compileAgentBrowserNetworkSourceLookup(
  input: RuntimeValue,
): CompilationResult<CompiledAgentBrowserNetworkSourceLookup> {
  if (!isInputRecord(input)) return { error: "network_source_lookup must be an object." };
  const inputError = getNetworkSourceLookupInputError(input);
  if (inputError) return { error: inputError };
  const maxWorkspaceFiles = validateLookupMaxWorkspaceFiles(
    input.max_workspace_files,
    "network_source_lookup.max_workspace_files",
  );
  if (maxWorkspaceFiles.error) return { error: maxWorkspaceFiles.error };
  const filter = getOptionalString(input.filter);
  const requestId = getOptionalString(input.request_id);
  const namespace = getOptionalString(input.namespace);
  const session = getOptionalString(input.session);
  const url = getOptionalString(input.url);
  const steps = buildNetworkSourceLookupSteps(requestId, filter ?? url);
  return {
    compiled: {
      args: buildNetworkSourceLookupArgs(namespace, session),
      query: {
        filter,
        maxWorkspaceFiles: maxWorkspaceFiles.value ?? SOURCE_LOOKUP_DEFAULT_MAX_WORKSPACE_FILES,
        namespace,
        requestId,
        session,
        url,
      },
      stdin: JSON.stringify(steps.map((step) => step.args)),
      steps,
    },
  };
}

function getResultPayload(item: InputRecord): InputValue {
  return isInputRecord(item.result) && "data" in item.result ? item.result.data : item.result;
}

function networkRequestMatchesQuery(
  url: string | undefined,
  queryText: string | undefined,
): boolean {
  return (
    queryText === undefined ||
    url === undefined ||
    url.includes(queryText) ||
    queryText.includes(url)
  );
}

function isFailedNetworkRecord(request: InputRecord): boolean {
  const status = isNumber(request.status) ? request.status : undefined;
  const error = isString(request.error) ? request.error : undefined;
  return request.failed === true || error !== undefined || (status !== undefined && status >= 400);
}

function getNetworkRequestRecords(payload: InputValue): InputValue[] {
  if (isInputRecord(payload) && Array.isArray(payload.requests)) return payload.requests;
  if (Array.isArray(payload)) return payload;
  return isInputRecord(payload) ? [payload] : [];
}

function getNetworkRecordRequestId(request: InputRecord): string | undefined {
  if (isString(request.id)) return request.id;
  return isString(request.requestId) ? request.requestId : undefined;
}

function toFailedNetworkRequest(
  request: InputRecord,
  url: string | undefined,
): AgentBrowserNetworkSourceLookupRequest {
  return {
    error: isString(request.error) ? request.error : undefined,
    method: isString(request.method) ? request.method : undefined,
    requestId: getNetworkRecordRequestId(request),
    status: isNumber(request.status) ? request.status : undefined,
    url,
  };
}

function getFailedNetworkRequests(
  data: RuntimeValue,
  queryText?: string,
): AgentBrowserNetworkSourceLookupRequest[] {
  const failed: AgentBrowserNetworkSourceLookupRequest[] = [];
  for (const item of getBatchResultItems(data)) {
    for (const request of getNetworkRequestRecords(getResultPayload(item))) {
      if (!isInputRecord(request)) continue;
      const url = isString(request.url) ? request.url : undefined;
      if (!networkRequestMatchesQuery(url, queryText) || !isFailedNetworkRecord(request)) continue;
      failed.push(toFailedNetworkRequest(request, url));
    }
  }
  return failed;
}

function addNetworkCandidate(
  candidates: AgentBrowserNetworkSourceLookupCandidate[],
  candidate: AgentBrowserNetworkSourceLookupCandidate,
): void {
  const key = [
    candidate.source,
    candidate.file ?? "",
    candidate.line ?? "",
    candidate.requestUrl ?? "",
  ].join(":");
  if (
    !candidates.some(
      (existing) =>
        [existing.source, existing.file ?? "", existing.line ?? "", existing.requestUrl ?? ""].join(
          ":",
        ) === key,
    )
  )
    candidates.push(candidate);
}

interface FailedRequestIdentity {
  ids: Set<string>;
  urls: Set<string>;
}

function getFailedRequestIdentity(
  failedRequests: AgentBrowserNetworkSourceLookupRequest[],
): FailedRequestIdentity {
  return {
    ids: new Set(
      failedRequests
        .map((request) => request.requestId)
        .filter((value): value is string => value !== undefined),
    ),
    urls: new Set(
      failedRequests
        .map((request) => request.url)
        .filter((value): value is string => value !== undefined),
    ),
  };
}

function correlatesWithFailedRequest(
  value: InputRecord,
  requestUrl: string | undefined,
  failedIdentity: FailedRequestIdentity,
): boolean {
  const requestId = getNetworkRecordRequestId(value);
  return (
    (requestId !== undefined && failedIdentity.ids.has(requestId)) ||
    (requestUrl !== undefined && failedIdentity.urls.has(requestUrl))
  );
}

function collectRequestInitiatorCandidates(
  value: InputRecord,
  requestUrl: string | undefined,
  candidates: AgentBrowserNetworkSourceLookupCandidate[],
): void {
  for (const field of [value.initiator, value.stack, value.source, value.trace]) {
    const localCandidates: AgentBrowserSourceLookupCandidate[] = [];
    collectSourceCandidatesFromValue(field, "dom-attribute", localCandidates, [
      "failed network request included source-like initiator metadata",
    ]);
    for (const candidate of localCandidates) {
      addNetworkCandidate(candidates, {
        confidence: "medium",
        evidence: candidate.evidence,
        file: candidate.file,
        line: candidate.line,
        requestUrl,
        source: "initiator",
      });
    }
  }
}

function collectInitiatorCandidates(
  data: RuntimeValue,
  failedRequests: AgentBrowserNetworkSourceLookupRequest[],
  candidates: AgentBrowserNetworkSourceLookupCandidate[],
): void {
  const failedIdentity = getFailedRequestIdentity(failedRequests);
  for (const item of getBatchResultItems(data)) {
    const payload = getResultPayload(item);
    const requestValues =
      isInputRecord(payload) && Array.isArray(payload.requests) ? payload.requests : [payload];
    for (const value of requestValues) {
      if (!isInputRecord(value)) continue;
      const requestUrl = isString(value.url) ? value.url : undefined;
      if (
        !correlatesWithFailedRequest(value, requestUrl, failedIdentity) &&
        !isFailedNetworkRecord(value)
      )
        continue;
      collectRequestInitiatorCandidates(value, requestUrl, candidates);
    }
  }
}

async function collectWorkspaceRequestCandidates(
  query: CompiledAgentBrowserNetworkSourceLookup["query"],
  failedRequests: AgentBrowserNetworkSourceLookupRequest[],
  cwd: string,
  candidates: AgentBrowserNetworkSourceLookupCandidate[],
  limitations: string[],
): Promise<void> {
  const needles = [
    ...new Set(
      [query.url, query.filter, ...failedRequests.map((request) => request.url)]
        .filter((value): value is string => isString(value) && value.length > 0)
        .flatMap((value) => {
          try {
            const parsed = new URL(value);
            return [value, parsed.pathname].filter((item) => item && item !== "/");
          } catch {
            return [value];
          }
        }),
    ),
  ].slice(0, 8);
  if (needles.length === 0) return;
  const files = await walkWorkspaceSourceFiles(cwd, query.maxWorkspaceFiles);
  if (files.length >= query.maxWorkspaceFiles)
    limitations.push(`Workspace source scan stopped at ${query.maxWorkspaceFiles} files.`);
  for (const file of files) {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch {
      continue;
    }
    for (const needle of needles) {
      const index = text.indexOf(needle);
      if (index === -1) continue;
      addNetworkCandidate(candidates, {
        confidence: "low",
        evidence: [`local workspace contains request URL literal ${needle}`],
        file,
        line: text.slice(0, index).split("\n").length,
        requestUrl: needle,
        source: "workspace-search",
      });
      if (candidates.filter((candidate) => candidate.source === "workspace-search").length >= 10)
        return;
    }
  }
}

export function redactNetworkSourceLookupUrl(value: string | undefined): string | undefined {
  if (!value) return value;
  try {
    const isRelative = value.startsWith("/");
    const url = new URL(value, isRelative ? "https://redacted.invalid" : undefined);
    url.username = url.username ? "[REDACTED]" : "";
    url.password = url.password ? "[REDACTED]" : "";
    for (const key of Array.from(url.searchParams.keys())) {
      url.searchParams.set(key, "[REDACTED]");
    }
    if (/(?:token|secret|password|passwd|pwd|key|auth|session|jwt|credential)/i.test(url.hash)) {
      url.hash = "#[REDACTED]";
    }
    return isRelative ? `${url.pathname}${url.search}${url.hash}` : url.toString();
  } catch {
    return redactSensitiveText(
      value
        .replace(/([a-z][a-z0-9+.-]*:\/\/)\S+:\S+@/gi, "$1[REDACTED]@")
        .replace(/([?&][^=]+)=([^&#\s"'\]]+)/g, "$1=[REDACTED]"),
    );
  }
}

export function redactNetworkSourceLookupArgs(args: string[]): string[] {
  return redactInvocationArgs(args).map((arg) => redactNetworkSourceLookupUrl(arg) ?? arg);
}

export function redactNetworkSourceLookupSurface<Value>(
  value: Value,
): Value | InputValue | RuntimeValue[] {
  if (isString(value)) return redactNetworkSourceLookupUrl(value) ?? value;
  if (isRuntimeArray(value)) return value.map((item) => redactNetworkSourceLookupSurface(item));
  if (!isInputRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, redactNetworkSourceLookupSurface(item)]),
  );
}

export function redactNetworkSourceLookupAnalysis(
  analysis: AgentBrowserNetworkSourceLookupAnalysis,
): AgentBrowserNetworkSourceLookupAnalysis {
  return {
    ...analysis,
    candidates: analysis.candidates.map((candidate) => ({
      ...candidate,
      evidence: candidate.evidence.map(
        (item) => redactNetworkSourceLookupUrl(item) ?? redactSensitiveText(item),
      ),
      file: redactNetworkSourceLookupUrl(candidate.file),
      requestUrl: redactNetworkSourceLookupUrl(candidate.requestUrl),
    })),
    failedRequests: analysis.failedRequests.map((request) => ({
      ...request,
      error: redactNetworkSourceLookupUrl(request.error),
      url: redactNetworkSourceLookupUrl(request.url),
    })),
  };
}

export async function analyzeNetworkSourceLookupResults(
  data: RuntimeValue,
  compiled: CompiledAgentBrowserNetworkSourceLookup,
  cwd: string,
): Promise<AgentBrowserNetworkSourceLookupAnalysis> {
  const limitations = [
    "Experimental network source hints report candidates only; failed requests can be triggered indirectly by frameworks, caches, service workers, or third-party scripts.",
    "Initiator/source-map metadata is upstream/browser-build dependent and may be absent.",
  ];
  const failedRequests = getFailedNetworkRequests(
    data,
    compiled.query.url ?? compiled.query.filter,
  );
  const candidates: AgentBrowserNetworkSourceLookupCandidate[] = [];
  collectInitiatorCandidates(data, failedRequests, candidates);
  await collectWorkspaceRequestCandidates(
    compiled.query,
    failedRequests,
    cwd,
    candidates,
    limitations,
  );
  const status = getNetworkSourceLookupStatus(failedRequests.length, candidates.length);
  return {
    candidates,
    failedRequests,
    limitations,
    status,
    summary: NETWORK_SOURCE_LOOKUP_SUMMARIES[status](failedRequests.length, candidates.length),
  };
}

function getNetworkSourceLookupStatus(
  failedRequestCount: number,
  candidateCount: number,
): AgentBrowserNetworkSourceLookupStatus {
  if (failedRequestCount === 0) return "no-failed-requests";
  return candidateCount > 0 ? "failed-requests-found" : "no-candidates";
}

const NETWORK_SOURCE_LOOKUP_SUMMARIES = {
  "failed-requests-found": (failedRequestCount: number, candidateCount: number) =>
    `Network source lookup found ${failedRequestCount} failed request(s) and ${candidateCount} candidate source hint(s).`,
  "no-candidates": (failedRequestCount: number) =>
    `Network source lookup found ${failedRequestCount} failed request(s) but no source candidates.`,
  "no-failed-requests": () => "Network source lookup found no failed requests.",
} satisfies {
  [Status in AgentBrowserNetworkSourceLookupStatus]: (
    failedRequestCount: number,
    candidateCount: number,
  ) => string;
};
