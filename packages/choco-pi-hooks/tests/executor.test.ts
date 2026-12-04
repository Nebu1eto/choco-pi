import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { compile, obj, str } from "@earendil-works/pi-schema";
import { executeHandler, parseOutput, substitute } from "../src/index.ts";
import type { HookInput } from "../src/index.ts";
import { toJsonObject, toJsonValue } from "../src/json-boundary.ts";

const isEchoedHookInput = compile(
  obj({ session_id: str(), hook_event_name: str() }, { open: true }),
).check;

const input: HookInput = {
  session_id: "s",
  transcript_path: "/t",
  cwd: process.cwd(),
  hook_event_name: "PreToolUse",
  tool_input: { file_path: "/a.ts" },
};

test("parses JSON only when first non-whitespace character is an object", () => {
  assert.deepEqual(parseOutput(' {"decision":"block"}').output, { decision: "block" });
  assert.equal(parseOutput("[1]").plainText, "[1]");
  assert.equal(parseOutput('banner\n{"decision":"block"}').plainText?.startsWith("banner"), true);
});

test("substitutes nested MCP input placeholders", () => {
  assert.deepEqual(substitute({ path: "${tool_input.file_path}" }, input), { path: "/a.ts" });
});

test("field errors in hook output keep their field-specific wording", () => {
  assert.equal(parseOutput('{"continue":1}').validationError, "continue must be boolean");
  assert.equal(parseOutput('{"decision":"allow"}').validationError, 'decision must be "block"');
  assert.equal(
    parseOutput('{"hookSpecificOutput":[],"reason":2}').validationError,
    "reason must be string",
  );
  assert.equal(
    parseOutput('{"hookSpecificOutput":[]}').validationError,
    "hookSpecificOutput must be an object",
  );
});

test("deeply nested hookSpecificOutput parses without exhausting the stack", () => {
  const depth = 20_000;
  const stdout = `{"hookSpecificOutput":{"nested":${"[".repeat(depth)}${"]".repeat(depth)}}}`;
  const parsed = parseOutput(stdout);
  assert.equal(parsed.validationError, undefined);
  assert.ok(parsed.output?.hookSpecificOutput);
});

test("host values cross the hook boundary as their JSON serialization", () => {
  const date = new Date(0);
  assert.deepEqual(toJsonObject(date), {});
  assert.equal(toJsonValue(date), "1970-01-01T00:00:00.000Z");
  assert.equal(toJsonValue(Number.POSITIVE_INFINITY), null);
  assert.deepEqual(toJsonObject({ at: date, limit: Number.NaN, skip: undefined }), {
    at: "1970-01-01T00:00:00.000Z",
    limit: null,
  });
});

test("exec and shell command forms receive hook JSON on stdin", async () => {
  const execResult = await executeHandler(
    {
      type: "command",
      command: process.execPath,
      args: ["-e", "process.stdin.pipe(process.stdout)"],
    },
    input,
  );
  const execEcho: unknown = JSON.parse(execResult.stdout);
  assert.ok(isEchoedHookInput(execEcho));
  assert.equal(execEcho.session_id, "s");
  const shellResult = await executeHandler({ type: "command", command: "cat" }, input);
  const shellEcho: unknown = JSON.parse(shellResult.stdout);
  assert.ok(isEchoedHookInput(shellEcho));
  assert.equal(shellEcho.hook_event_name, "PreToolUse");
});

test("command hooks receive CLAUDE_ENV_FILE when the adapter supplies it", async () => {
  const result = await executeHandler(
    {
      type: "command",
      command: process.execPath,
      args: ["-e", "process.stdout.write(process.env.CLAUDE_ENV_FILE || '')"],
    },
    { ...input, _claude_env_file: "/tmp/session.env" },
  );
  assert.equal(result.stdout, "/tmp/session.env");
});

test("timed-out command hooks are cancelled and reported as timeouts", async () => {
  const result = await executeHandler(
    {
      type: "command",
      command: process.execPath,
      args: ["-e", "setTimeout(() => {}, 1000)"],
      timeout: 0.01,
    },
    input,
  );
  assert.equal(result.timedOut, true);
});

test("HTTP hooks POST JSON and interpolate only allowlisted header variables", async (t) => {
  process.env.CHOCO_HOOK_TEST_TOKEN = "secret";
  const server = http.createServer((request, response) => {
    assert.equal(request.headers.authorization, "Bearer secret");
    response.setHeader("content-type", "application/json");
    response.end('{"systemMessage":"ok"}');
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
    delete process.env.CHOCO_HOOK_TEST_TOKEN;
  });
  const address = server.address();
  if (!(address instanceof Object)) throw new Error("missing address");
  const result = await executeHandler(
    {
      type: "http",
      url: `http://127.0.0.1:${address.port}`,
      headers: { authorization: "Bearer $CHOCO_HOOK_TEST_TOKEN", ignored: "$HOME" },
      allowedEnvVars: ["CHOCO_HOOK_TEST_TOKEN"],
    },
    input,
  );
  assert.equal(result.exitCode, 0);
  assert.equal(parseOutput(result.stdout).output?.systemMessage, "ok");
});
