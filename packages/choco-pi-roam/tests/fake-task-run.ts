import { appendFile, readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { type JsonValue, Validator } from "@earendil-works/pi-roam/v1";
import { decode } from "../validation.ts";

type Fields = { [field: string]: JsonValue };
const Entry = new Validator<Fields>({}, {}, () => true);
const Command = new Validator<{ type: string; id: string; message?: string }>({}, {}, () => true);
const [sessionFile = ""] = process.argv.slice(2);
const say = (record: Fields): void => {
  process.stdout.write(`${JSON.stringify(record)}\n`);
};
const entries = (await readFile(sessionFile, "utf8").catch(() => ""))
  .split("\n")
  .filter(Boolean)
  .flatMap((line) => decode(Entry, line) ?? []);
let count = entries.length;

async function put(message: Fields): Promise<void> {
  const parentId = count === 0 ? null : `e${count - 1}`;
  const entry = { type: "message", id: `e${count}`, parentId, message };
  count += 1;
  entries.push(entry);
  await appendFile(sessionFile, `${JSON.stringify(entry)}\n`);
  say({ type: "message_start", message });
  say({ type: "message_end", message });
}

const answer = (text: string, stopReason: string): Promise<void> =>
  put({ role: "assistant", content: [{ type: "text", text }], stopReason });

async function prompt(message: string): Promise<void> {
  say({ type: "agent_start" });
  if (message === "vanish") process.exit(9);
  await put({ role: "user", content: message });
  if (message.endsWith("finish")) {
    await answer("All done.", "stop");
    say({ type: "agent_settled", aborted: false });
  } else if (message.endsWith("answer and go on")) {
    await answer("All done.", "stop");
  } else {
    await answer("I will look first.", "toolUse");
  }
}

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const command: unknown = JSON.parse(line);
  if (!Command.check(command)) continue;
  const { type, id, message = "" } = command;
  const reply = (data: Fields): void => {
    say({ type: "response", id, command: type, success: true, data });
  };
  if (type === "prompt") {
    if (message === "crash") process.exit(9);
    reply({ disposition: "started" });
    await prompt(message);
  } else if (type === "abort") {
    await answer("", "aborted");
    say({ type: "agent_settled", aborted: true });
    reply({});
  } else if (type === "get_state") reply({ sessionFile });
  else if (type === "get_available_models") reply({ models: [] });
  else if (type === "get_available_thinking_levels") reply({ levels: [] });
  else if (type === "get_commands") reply({ commands: [] });
  else if (type === "clear_queue") reply({ steering: [], followUp: [] });
  else if (type === "get_entries") reply({ entries, leafId: count === 0 ? null : `e${count - 1}` });
}
