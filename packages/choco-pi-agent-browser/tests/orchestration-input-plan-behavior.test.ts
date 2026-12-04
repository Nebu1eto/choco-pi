import assert from "node:assert/strict";
import test from "node:test";

import {
  resolveAgentBrowserInput,
  type AgentBrowserExecuteParams,
  type ResolvedAgentBrowserInput,
} from "../extensions/agent-browser/lib/orchestration/input-plan.ts";

const EXAMPLE_URL = "https://example.com/";
const JOB = { steps: [{ action: "open", url: EXAMPLE_URL }] };
const INPUT_MODE_ERROR =
  "Provide exactly one of script, args, semantic_action, job, qa, source_lookup, network_source_lookup, or electron.";

interface ResolutionView {
  attemptedKind: string | undefined;
  kind: ResolvedAgentBrowserInput["kind"];
  status: ResolvedAgentBrowserInput["status"];
  toolArgs: string[];
  validationError: string | undefined;
}

interface ResolutionCase {
  expected: Partial<ResolutionView>;
  managedSessionActive?: boolean;
  name: string;
  params: AgentBrowserExecuteParams;
}

function resolve(params: AgentBrowserExecuteParams, managedSessionActive = false) {
  return resolveAgentBrowserInput({
    getBatchPreflightValidationError: (args, stdin) =>
      Promise.resolve(args[0] === "batch" && stdin === "[]" ? "empty batch rejected" : undefined),
    managedSessionActive,
    params,
  });
}

function viewResolution(resolved: ResolvedAgentBrowserInput): ResolutionView {
  return {
    attemptedKind: resolved.kind === "invalid" ? resolved.attemptedKind : undefined,
    kind: resolved.kind,
    status: resolved.status,
    toolArgs: resolved.toolArgs,
    validationError: resolved.validationError,
  };
}

function expectedFieldsOf(view: ResolutionView, expected: Partial<ResolutionView>) {
  return Object.fromEntries(Object.entries(view).filter(([key]) => key in expected));
}

const resolutionCases: ResolutionCase[] = [
  {
    expected: { kind: "invalid", validationError: INPUT_MODE_ERROR },
    name: "no input mode",
    params: {},
  },
  {
    expected: { attemptedKind: "job", validationError: INPUT_MODE_ERROR },
    name: "two input modes",
    params: { args: ["open", EXAMPLE_URL], job: JOB },
  },
  {
    expected: {
      attemptedKind: "job",
      validationError:
        "Do not provide stdin with job, qa, source_lookup, or network_source_lookup; those modes generate their own batch stdin.",
    },
    name: "stdin with a generated batch",
    params: { job: JOB, stdin: "x" },
  },
  {
    expected: {
      attemptedKind: "electron",
      validationError:
        "Do not provide stdin with electron; electron mode is host-only or manages its own input.",
    },
    name: "stdin with electron",
    params: { electron: { action: "list" }, stdin: "x" },
  },
  {
    expected: {
      attemptedKind: "script",
      validationError:
        "Do not provide stdin with script; browser call stdin belongs inside browser({ args, stdin }).",
    },
    name: "stdin with script",
    params: { script: "emit(1)", stdin: "x" },
  },
  {
    expected: {
      attemptedKind: "args",
      validationError: "output_path must be a non-empty string when provided.",
    },
    name: "blank output path",
    params: { args: ["open", EXAMPLE_URL], output_path: " " },
  },
  {
    expected: {
      attemptedKind: "args",
      validationError: "timeout_ms must be a positive integer when provided.",
    },
    name: "non-positive timeout",
    params: { args: ["open", EXAMPLE_URL], timeout_ms: 0 },
  },
  {
    expected: {
      attemptedKind: "electron",
      validationError:
        "Use electron.timeout_ms for electron actions; top-level timeout_ms applies only to browser CLI subprocess calls.",
    },
    name: "top-level timeout with electron",
    params: { electron: { action: "list" }, timeout_ms: 1_000 },
  },
  {
    expected: {
      attemptedKind: "script",
      validationError: "script timeout_ms must be 300000 or less.",
    },
    name: "script timeout above the ceiling",
    params: { script: "emit(1)", timeout_ms: 300_001 },
  },
  {
    expected: {
      attemptedKind: "script",
      validationError:
        "Do not provide session_mode with script; script always uses its own isolated session.",
    },
    name: "session mode with script",
    params: { script: "emit(1)", session_mode: "auto" },
  },
  {
    expected: {
      attemptedKind: "qa",
      validationError:
        "qa.attached cannot be used with session_mode=fresh; attach or launch a session first, then run qa.attached with the current session.",
    },
    name: "attached qa in a fresh session",
    params: { qa: { attached: true }, session_mode: "fresh" },
  },
  {
    expected: {
      attemptedKind: "qa",
      validationError:
        "qa.attached requires an active attached session. Run electron.launch or connect to an Electron debug port first.",
    },
    name: "attached qa without an active session",
    params: { qa: { attached: true } },
  },
  {
    expected: { kind: "qa", status: "valid" },
    managedSessionActive: true,
    name: "attached qa with an active session",
    params: { qa: { attached: true } },
  },
  {
    expected: { attemptedKind: "args", validationError: "empty batch rejected" },
    name: "batch preflight rejection",
    params: { args: ["batch"], stdin: "[]" },
  },
  {
    expected: {
      attemptedKind: "args",
      validationError: "\u0060args\u0060 must contain at least one agent-browser command token.",
    },
    name: "empty args",
    params: { args: [] },
  },
  {
    expected: { kind: "args", status: "valid" },
    name: "plain args",
    params: { args: ["open", EXAMPLE_URL] },
  },
  {
    expected: { kind: "script", status: "valid", toolArgs: [] },
    name: "script",
    params: { script: "emit(1)" },
  },
  {
    expected: { kind: "semanticAction", toolArgs: ["find", "text", "Go", "click"] },
    name: "semantic action",
    params: { semantic_action: { action: "click", locator: "text", value: "Go" } },
  },
  {
    expected: { kind: "sourceLookup", toolArgs: ["batch"] },
    name: "source lookup",
    params: { source_lookup: { selector: "#go" } },
  },
  {
    expected: { kind: "networkSourceLookup", toolArgs: ["batch"] },
    name: "network source lookup",
    params: { network_source_lookup: { filter: "api" } },
  },
  { expected: { kind: "job", toolArgs: ["batch", "--bail"] }, name: "job", params: { job: JOB } },
  {
    expected: { kind: "electron", status: "valid", toolArgs: [] },
    name: "electron",
    params: { electron: { action: "list" } },
  },
];

for (const resolutionCase of resolutionCases) {
  test("input resolution: " + resolutionCase.name, async () => {
    const view = viewResolution(
      await resolve(resolutionCase.params, resolutionCase.managedSessionActive),
    );
    assert.deepEqual(expectedFieldsOf(view, resolutionCase.expected), resolutionCase.expected);
  });
}

test("inline eval --stdin text moves into tool stdin", async () => {
  const resolved = await resolve({ args: ["eval", "--stdin", "document", ".title"] });
  assert.equal(resolved.status, "valid");
  assert.deepEqual(resolved.toolArgs, ["eval", "--stdin"]);
  assert.equal(resolved.toolStdin, "document .title");
});

test("generated batches carry their own stdin and redacted compiled copies", async () => {
  const resolved = await resolve({ qa: { check_console: true, url: EXAMPLE_URL } }, true);
  assert.equal(resolved.kind, "qa");
  assert.ok(resolved.kind === "qa");
  assert.match(resolved.toolStdin ?? "", /\["open","https:\/\/example\.com\/"\]/u);
  assert.deepEqual(resolved.redactedCompiledQaPreset.checks, resolved.compiledQaPreset.checks);
});
