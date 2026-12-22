import { access } from "node:fs/promises";
import { executeHandler } from "../../src/index.ts";

const [marker = "", ending = "", listener = ""] = process.argv.slice(2);

function installRivalListener(): void {
  const rival = () => {
    process.off("SIGINT", rival);
    if (process.listenerCount("SIGINT") === 0) process.kill(process.pid, "SIGINT");
    else setImmediate(() => process.prependListener("SIGINT", rival));
  };
  process.prependListener("SIGINT", rival);
}

if (listener === "before") installRivalListener();
if (ending === "SIGTERM") process.on("SIGTERM", () => process.exit(143));
void executeHandler(
  {
    type: "command",
    command: "trap '' TERM; (trap '' TERM; sleep 30) & echo $! > " + marker + "; wait",
  },
  {
    session_id: "parent",
    transcript_path: "/t",
    cwd: process.cwd(),
    hook_event_name: "PreToolUse",
  },
);
while (
  await access(marker).then(
    () => false,
    () => true,
  )
)
  await new Promise((resolve) => setTimeout(resolve, 10));
if (listener === "after") installRivalListener();
if (ending === "exit") process.exit(0);
process.stdout.write("ready\n");
setInterval(() => undefined, 1_000);
