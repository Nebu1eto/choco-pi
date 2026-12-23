import { appendFile, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { type JsonValue, Validator } from "@earendil-works/pi-roam/v1";

const Command = new Validator<{
  type: string;
  id: string;
  message?: string;
  streamingBehavior?: string;
  confirmed?: boolean;
}>({}, {}, () => true);

const [log = "", sessionFile = "", ...args] = process.argv.slice(2);
type Outgoing = {
  type: string;
  id?: string;
  [field: string]: JsonValue | undefined;
};
const say = (record: Outgoing): void => {
  process.stdout.write(`${JSON.stringify(record)}
`);
};
const note = (line: string): Promise<void> => appendFile(log, `${line}\n`);
const status = (statusKey: string, value: JsonValue): void => {
  say({
    type: "extension_ui_request",
    id: "status",
    method: "setStatus",
    statusKey,
    statusText: JSON.stringify(value),
  });
};

function talk(message: string): void {
  const text = message === "talk" ? "Hi." : "Task done.";
  say({ type: "agent_start" });
  say({ type: "message_start", message: { role: "user", content: message } });
  say({ type: "message_start", message: { role: "assistant", content: [] } });
  say({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } });
  say({ type: "agent_settled" });
}

async function prompt(id: string, message = "", streamingBehavior?: string): Promise<void> {
  await note(`prompt ${message}${streamingBehavior === undefined ? "" : ` ${streamingBehavior}`}`);
  if (message === "die") process.exit(7);
  const disposition = /^(ask|background)/.test(message) ? "handled" : "started";
  const answer = {
    type: "response",
    id,
    command: "prompt",
    success: true,
    data: { disposition },
  };
  if (message.endsWith("talk")) {
    say(answer);
    talk(message);
    return;
  }
  if (message === "/status" || message === "report by itself") {
    const report = { kind: "status", at: message, title: "Status", sections: [] };
    status("choco-pi.report", report);
    if (message === "/status") {
      say({ type: "extension_ui_request", id: "n", method: "notify", message: "Status text" });
    }
  }
  if (message === "start late") {
    say(answer);
    await delay(150);
    say({ type: "agent_start" });
    say({ type: "agent_settled" });
    return;
  }
  if (message.startsWith("ask")) {
    const timeout = message === "ask briefly" ? { timeout: 50 } : {};
    say({
      type: "extension_ui_request",
      id: "dialog",
      method: "confirm",
      title: "Push?",
      message: "one\u2028two",
      ...timeout,
    });
  } else if (message.startsWith("background")) {
    status("choco-pi.host-bridge", {
      subagents: [],
      shells: [{ id: "s1", status: message.endsWith("done") ? "exited" : "running" }],
    });
  } else {
    await writeFile(sessionFile, "history");
    say({ type: "agent_start" });
    if (message !== "work forever") say({ type: "agent_settled" });
  }
  say(answer);
}

await note(`start ${args.join(" ")}`);
if (args.includes("locked")) {
  status("choco-pi.session-lock", { message: "open elsewhere" });
  process.exit(0);
}
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const command: unknown = JSON.parse(line);
  if (!Command.check(command)) continue;
  const { type, id } = command;
  if (type === "prompt") await prompt(id, command.message, command.streamingBehavior);
  else if (type === "extension_ui_response") await note(`answer ${String(command.confirmed)}`);
  else if (type === "get_state")
    say({ type: "response", id, command: type, success: true, data: { sessionFile } });
  else if (type === "get_available_models")
    say({ type: "response", id, command: type, success: true, data: { models: [] } });
  else if (type === "get_available_thinking_levels")
    say({ type: "response", id, command: type, success: true, data: { levels: ["low"] } });
  else if (type === "get_commands")
    say({ type: "response", id, command: type, success: true, data: { commands: [] } });
  else if (type === "get_entries")
    say({
      type: "response",
      id,
      command: type,
      success: true,
      data: { entries: [], leafId: null },
    });
  else if (type === "clear_queue")
    say({ type: "response", id, success: true, data: { steering: ["later"], followUp: [] } });
  else {
    say({ type: "agent_settled" });
    say({ type: "response", id, command: type, success: true });
  }
}
await delay(200);
await note("exit");
