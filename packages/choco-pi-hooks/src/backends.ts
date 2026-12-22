import { spawn } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { HookBackends, RawExecution } from "./executor.ts";
import type { HookInput, ModelHook } from "./types.ts";
import { DETACHED, superviseProcessGroup } from "./process-group.ts";

function firstText(...values: Array<string | undefined>): string | undefined {
  return values.find((value) => value !== undefined && value !== "");
}

function runPiEvaluator(
  hook: ModelHook,
  input: HookInput,
  signal: AbortSignal,
): Promise<RawExecution> {
  return new Promise((resolve) => {
    const executable = firstText(process.env.CHOCO_PI_HOOKS_PI_BIN) ?? "pi";
    const args = [
      "--no-extensions",
      "--no-skills",
      "--no-prompt-templates",
      "--no-context-files",
      "--no-session",
      "--system-prompt",
      'Evaluate the supplied hook condition. Return only one JSON object: {"ok":true} or {"ok":false,"reason":"..."}.',
    ];
    if (hook.type === "prompt") args.push("--no-tools");
    else args.push("--tools", "read,grep,find,ls,bash");
    if (hook.model) args.push("--model", hook.model);
    args.push("--print", hook.prompt);
    const child = spawn(executable, args, {
      cwd: input.cwd,
      env: { ...process.env, CHOCO_PI_HOOK_EVALUATOR: "1" },
      detached: DETACHED,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    superviseProcessGroup(child, signal, () => {
      resolve({ exitCode: 1, stdout, stderr });
    });
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      resolve({ exitCode: 1, stdout, stderr: stderr || error.message });
    });
    child.on("close", (code) => {
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });
  });
}

export function createPiHookBackends(pi: ExtensionAPI): HookBackends {
  return {
    model: runPiEvaluator,
    onAsyncResult: (_input, result, rewake) => {
      const content = [...result.additionalContext, ...result.systemMessages].join("\n");
      if (!content && !rewake) return;
      if (rewake) {
        pi.sendUserMessage(
          firstText(content, result.reason) ?? "An async hook requested attention.",
          {
            deliverAs: "followUp",
          },
        );
        return;
      }
      pi.sendMessage(
        { customType: "choco-pi-hooks-async", content, display: false },
        { triggerTurn: false, deliverAs: "nextTurn" },
      );
    },
  };
}
