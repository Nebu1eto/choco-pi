import { readFile } from "node:fs/promises";
import { setProjectTrustState } from "../../../choco-pi-lsp/clients/project-trust.ts";
import { safeSpawnAsync } from "../../../choco-pi-lsp/clients/safe-spawn.ts";
import { executeHandler } from "../../src/index.ts";

const [directory = "", hook = "", companion = "", ending = ""] = process.argv.slice(2);
const SIGNALS = ["SIGTERM", "SIGHUP", "SIGINT"] as const;

async function recorded(file: string): Promise<void> {
  while (!(await readFile(file, "utf8").catch(() => "")).trim())
    await new Promise((resolve) => setTimeout(resolve, 10));
}

const shellQuoted = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

const sleeper = (name: string, streams = "") =>
  "trap '' TERM HUP INT; (exec sleep 300)" +
  streams +
  " & echo $! > " +
  shellQuoted(directory + "/" + name) +
  "; trap - TERM HUP INT";

async function startHook(): Promise<void> {
  const command =
    hook === "held"
      ? sleeper("hook") + "; wait"
      : sleeper("hook", " </dev/null >/dev/null 2>&1") + (hook === "cancelled" ? "; wait" : "");
  const cancel = new AbortController();
  const running = executeHandler(
    { type: "command", command },
    {
      session_id: "parent",
      transcript_path: "/t",
      cwd: process.cwd(),
      hook_event_name: "PreToolUse",
    },
    {},
    undefined,
    cancel.signal,
  );
  await recorded(directory + "/hook");
  if (hook === "cancelled") cancel.abort();
  if (hook !== "held") await running;
}

async function startLanguageServer(): Promise<void> {
  setProjectTrustState("trusted");
  void safeSpawnAsync("/bin/sh", ["-c", sleeper("lsp") + "; wait"], {
    timeout: 60_000,
  });
  await recorded(directory + "/lsp");
}

if (companion === "lsp-before") await startLanguageServer();
await startHook();
if (companion === "lsp-after") await startLanguageServer();
if (companion === "host")
  for (const signal of SIGNALS) process.on(signal, () => setTimeout(() => process.exit(7), 300));
if (ending !== "exit" && ending !== "idle") setInterval(() => undefined, 1_000);
process.stdout.write("ready\n");
if (ending === "exit") process.exit(0);
