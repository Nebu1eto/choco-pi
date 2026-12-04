import assert from "node:assert/strict";
import test from "node:test";
import { HookEngine } from "../src/index.ts";
import type { HookInput, HookSource, RawExecution } from "../src/index.ts";

const input = (event: HookInput["hook_event_name"], extra = {}): HookInput => ({
  session_id: "s",
  transcript_path: "/tmp/t",
  cwd: process.cwd(),
  hook_event_name: event,
  ...extra,
});
const source = (hooks: HookSource["hooks"]): HookSource => ({ id: "test", kind: "project", hooks });
const command = (): Promise<RawExecution> =>
  Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });

test("PreToolUse applies restrictive decision precedence and updated input", async () => {
  const engine = new HookEngine(
    [
      source({
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [
              { type: "command", command: "allow" },
              { type: "command", command: "deny" },
            ],
          },
        ],
      }),
    ],
    {
      command: (hook) =>
        Promise.resolve({
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: hook.command,
              permissionDecisionReason: hook.command,
              updatedInput: { command: "safe" },
            },
          }),
        }),
    },
  );
  const result = await engine.run(
    input("PreToolUse", { tool_name: "Bash", tool_input: { command: "unsafe" } }),
  );
  assert.equal(result.permissionDecision, "deny");
  assert.equal(result.blocked, true);
  assert.deepEqual(result.updatedInput, { command: "safe" });
  assert.equal(result.reason, "deny");
});

test("exit code 2 blocks only events that support blocking", async () => {
  const hooks = {
    PreToolUse: [{ hooks: [{ type: "command" as const, command: "x" }] }],
    Notification: [{ hooks: [{ type: "command" as const, command: "x" }] }],
  };
  const engine = new HookEngine([source(hooks)], {
    command: () => Promise.resolve({ exitCode: 2, stdout: "", stderr: "no" }),
  });
  assert.equal((await engine.run(input("PreToolUse", { tool_name: "Bash" }))).blocked, true);
  assert.equal(
    (await engine.run(input("Notification", { notification_type: "idle_prompt" }))).blocked,
    false,
  );
});

test("additional context from every matching hook is retained", async () => {
  const engine = new HookEngine(
    [
      source({
        PostToolUse: [
          {
            matcher: "Write",
            hooks: [
              { type: "command", command: "a" },
              { type: "command", command: "b" },
            ],
          },
        ],
      }),
    ],
    {
      command: (hook) =>
        Promise.resolve({
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: hook.command },
          }),
        }),
    },
  );
  const result = await engine.run(input("PostToolUse", { tool_name: "Write" }));
  assert.deepEqual(result.additionalContext.sort(), ["a", "b"]);
});

test("same handler is deduplicated per source kind and settings ignore once", async () => {
  let calls = 0;
  const handler = { type: "command" as const, command: "x", once: true };
  const engine = new HookEngine([source({ Stop: [{ hooks: [handler, handler] }] })], {
    command: async (..._args) => {
      calls++;
      return command();
    },
  });
  await engine.run(input("Stop"));
  await engine.run(input("Stop"));
  assert.equal(calls, 2);
});

test("skill-frontmatter once handlers run once per session", async () => {
  let calls = 0;
  const skillSource: HookSource = {
    id: "skill",
    kind: "skill",
    hooks: { Stop: [{ hooks: [{ type: "command", command: "x", once: true }] }] },
  };
  const engine = new HookEngine([skillSource], {
    command: async () => {
      calls++;
      return command();
    },
  });
  await engine.run(input("Stop"));
  await engine.run(input("Stop"));
  assert.equal(calls, 1);
});

test("prompt hooks translate ok false into event blocking", async () => {
  const engine = new HookEngine(
    [source({ Stop: [{ hooks: [{ type: "prompt", prompt: "check $ARGUMENTS" }] }] })],
    {
      model: (hook) =>
        Promise.resolve({
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            ok: false,
            reason: hook.prompt.includes('"session_id":"s"') ? "unfinished" : "bad",
          }),
        }),
    },
  );
  const result = await engine.run(input("Stop"));
  assert.equal(result.blocked, true);
  assert.equal(result.reason, "unfinished");
});

test("async command hooks do not block and can be awaited for cleanup", async () => {
  let finished = false;
  const engine = new HookEngine(
    [source({ PostToolUse: [{ hooks: [{ type: "command", command: "x", async: true }] }] })],
    {
      command: async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        finished = true;
        return command();
      },
    },
  );
  const result = await engine.run(input("PostToolUse"));
  assert.equal(result.invocations[0]?.status, "background");
  await engine.waitForBackground();
  assert.equal(finished, true);
});

test("asyncRewake delivers the completed hook decision after the foreground continues", async () => {
  let delivered = false;
  let rewake = false;
  const engine = new HookEngine(
    [
      source({
        PostToolUse: [{ hooks: [{ type: "command", command: "x", asyncRewake: true }] }],
      }),
    ],
    {
      command: () => Promise.resolve({ exitCode: 2, stdout: "", stderr: "wake" }),
      onAsyncResult: (_input, result, shouldRewake) => {
        delivered = result.blocked;
        rewake = shouldRewake;
      },
    },
  );
  const foreground = await engine.run(input("PostToolUse"));
  assert.equal(foreground.blocked, false);
  await engine.waitForBackground();
  assert.equal(delivered, false);
  assert.equal(rewake, true);
});

test("ignores permission hooks while supporting elicitation and worktree outputs", async () => {
  const engine = new HookEngine(
    [
      source({
        PermissionRequest: [
          { matcher: "Bash", hooks: [{ type: "command", command: "permission" }] },
        ],
        PermissionDenied: [{ matcher: "Bash", hooks: [{ type: "command", command: "retry" }] }],
        Elicitation: [{ matcher: "server", hooks: [{ type: "command", command: "elicitation" }] }],
        WorktreeCreate: [{ hooks: [{ type: "command", command: "worktree" }] }],
      }),
    ],
    {
      command: (hook) => {
        if (hook.command === "permission")
          return Promise.resolve({
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              hookSpecificOutput: {
                hookEventName: "PermissionRequest",
                decision: { behavior: "deny", message: "policy" },
              },
            }),
          });
        if (hook.command === "retry")
          return Promise.resolve({
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              hookSpecificOutput: { hookEventName: "PermissionDenied", retry: true },
            }),
          });
        if (hook.command === "elicitation")
          return Promise.resolve({
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              hookSpecificOutput: {
                hookEventName: "Elicitation",
                action: "accept",
                content: { answer: "yes" },
              },
            }),
          });
        return Promise.resolve({ exitCode: 0, stderr: "", stdout: "log\n/tmp/worktree\n" });
      },
    },
  );
  const permission = await engine.run(input("PermissionRequest", { tool_name: "Bash" }));
  assert.equal(permission.blocked, false);
  assert.equal(permission.invocations.length, 0);
  const denied = await engine.run(input("PermissionDenied", { tool_name: "Bash" }));
  assert.equal(denied.invocations.length, 0);
  const elicitation = await engine.run(input("Elicitation", { mcp_server_name: "server" }));
  assert.equal(elicitation.elicitationAction, "accept");
  assert.deepEqual(elicitation.elicitationContent, { answer: "yes" });
  assert.equal((await engine.run(input("WorktreeCreate"))).worktreePath, "/tmp/worktree");
});

test("global HTTP URL and environment allowlists constrain every source", async () => {
  let calls = 0;
  const policy: HookSource = {
    id: "policy",
    kind: "managed",
    hooks: {},
    allowedHttpHookUrls: ["https://allowed.example/hooks/"],
    httpHookAllowedEnvVars: ["TOKEN"],
  };
  const project = source({
    Stop: [
      {
        hooks: [
          {
            type: "http",
            url: "https://blocked.example/hook",
            headers: { authorization: "$TOKEN" },
            allowedEnvVars: ["TOKEN", "SECRET"],
          },
          {
            type: "http",
            url: "https://allowed.example/hooks/check",
            allowedEnvVars: ["TOKEN", "SECRET"],
          },
        ],
      },
    ],
  });
  const engine = new HookEngine([policy, project], {
    http: (hook) => {
      calls++;
      assert.deepEqual(hook.allowedEnvVars, ["TOKEN"]);
      return Promise.resolve({ exitCode: 0, stdout: "{}", stderr: "" });
    },
  });
  await engine.run(input("Stop"));
  assert.equal(calls, 1);
});
