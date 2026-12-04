import assert from "node:assert/strict";
import test from "node:test";
import type { RegisteredCommand } from "@earendil-works/pi-coding-agent";
import {
  installAgentTools,
  installUserCommands,
  type CreateIndependentSessionFn,
} from "../profile/extensions/lib/session-bridge/commands-and-tools.ts";
import type { SessionSnapshot } from "../profile/extensions/lib/session-bridge/types.ts";
import {
  makeExtensionAPI,
  makeExtensionCommandContext,
  makeExtensionUIContext,
  modelRegistryWith,
  testModel,
} from "./helpers/host-fixtures.ts";

type CommandOptions = Omit<RegisteredCommand, "name" | "sourceInfo">;
type Notice = { message: string; level: string | undefined };
type CreateInput = Parameters<CreateIndependentSessionFn>[1];

type Answers = { selects: Array<string | undefined>; input?: string; editor?: string };

const SNAPSHOT: SessionSnapshot = {
  sessionId: "created-1",
  status: "idle",
  cwd: "/project",
  name: "named",
  createdAt: "2025-01-01T00:00:00.000Z",
  updatedAt: "2025-01-01T00:00:00.000Z",
  cursor: null,
  messageCount: 0,
};

type Registration = {
  commands: Map<string, CommandOptions>;
  tools: string[];
  created: CreateInput[];
};

function registered(): Registration {
  const commands = new Map<string, CommandOptions>();
  const tools: string[] = [];
  const created: CreateInput[] = [];
  const pi = makeExtensionAPI({
    registerCommand: (name, options) => {
      commands.set(name, options);
    },
    registerTool: (tool) => {
      tools.push(tool.name);
    },
  });
  const create: CreateIndependentSessionFn = (_ctx, input) => {
    created.push(input);
    return Promise.resolve(SNAPSHOT);
  };
  installUserCommands(pi, create);
  installAgentTools(pi, create);
  return { commands, tools, created };
}

async function runCommand(
  command: CommandOptions | undefined,
  args: string,
  answers: Answers = { selects: [] },
): Promise<Notice[]> {
  assert.ok(command);
  const notices: Notice[] = [];
  const selects = [...answers.selects];
  const ctx = makeExtensionCommandContext({
    scopedModels: [],
    modelRegistry: modelRegistryWith([testModel("prov", "alpha")]),
    ui: makeExtensionUIContext({
      select: () => Promise.resolve(selects.shift()),
      input: () => Promise.resolve(answers.input),
      editor: () => Promise.resolve(answers.editor),
      notify: (message, level) => {
        notices.push({ message, level });
      },
    }),
  });
  await command.handler(args, ctx);
  return notices;
}

test("the bridge registers its user commands and agent tools in a stable order", () => {
  const { commands, tools } = registered();
  assert.deepEqual(
    [...commands].map(([name, options]) => [name, options.description]),
    [
      ["session-new", "Create an independent choco-pi conversation"],
      ["sessions", "List choco-pi conversations for the current project"],
      ["session-send", "Steer a live conversation: /session-send <id> [queue|steer] <message>"],
      ["session-read", "Read another conversation: /session-read <id> [limit] [include-tools]"],
      [
        "session-wait",
        "Wait for another conversation: /session-wait <id> [seconds] [after-cursor]",
      ],
    ],
  );
  assert.deepEqual(tools, [
    "session_create",
    "session_send",
    "session_list",
    "session_read",
    "session_wait",
  ]);
});

test("/session-new creates a session from the chosen model, effort, name and prompt", async () => {
  const { commands, created } = registered();
  const notices = await runCommand(commands.get("session-new"), "", {
    selects: ["prov/alpha", "high"],
    input: "named",
    editor: "do the thing",
  });
  assert.deepEqual(created, [
    { initialPrompt: "do the thing", model: "prov/alpha", effort: "high", name: "named" },
  ]);
  assert.equal(notices.length, 1);
  assert.equal(notices[0]?.level, "info");
  assert.match(notices[0]?.message ?? "", /"session_id": "created-1"/u);
});

for (const [label, answers] of [
  ["no model", { selects: [undefined] }],
  ["no effort", { selects: ["prov/alpha", undefined] }],
  ["a blank prompt", { selects: ["prov/alpha", "low"], editor: "   " }],
] satisfies Array<[string, Answers]>) {
  test(`/session-new stops quietly with ${label}`, async () => {
    const { commands, created } = registered();
    const notices = await runCommand(commands.get("session-new"), "", answers);
    assert.deepEqual(created, []);
    assert.deepEqual(notices, []);
  });
}

for (const [command, args, usage] of [
  ["session-send", "only-an-id", "Usage: /session-send <id> [queue|steer] <message>"],
  ["session-read", "   ", "Usage: /session-read <id> [limit] [include-tools]"],
  ["session-read", "abc nope", "Limit must be a number."],
  ["session-wait", "", "Usage: /session-wait <id> [seconds] [after-cursor]"],
  ["session-wait", "abc 99", "Seconds must be between 0 and 5."],
] as const) {
  test(`/${command} ${JSON.stringify(args)} reports ${JSON.stringify(usage)}`, async () => {
    const { commands } = registered();
    const notices = await runCommand(commands.get(command), args);
    assert.deepEqual(notices, [{ message: usage, level: "error" }]);
  });
}
