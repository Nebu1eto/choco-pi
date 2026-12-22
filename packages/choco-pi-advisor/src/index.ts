import {
  defineTool,
  type ExtensionAPI,
  type ExtensionContext,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { obj, opt, str, type Static } from "@earendil-works/pi-schema";
import type { AdvisorState, ConsultRequest } from "./consult-runner.ts";
import { releaseConsults } from "./consult-ledger.ts";
import {
  registerAdvisorPreferencesProvider,
  surfaceAdvisorWriteError,
} from "./preferences-section.ts";
import { hostParams } from "./schema-bridge.ts";
import {
  announceLegacyProjectAdvisorFile,
  loadAdvisorSettings,
  migrateLegacyAdvisorSettings,
} from "./settings.ts";

const ADVISOR_TOOL_NAME = "advisor";
const advisorParams = obj({ question: str(), context: opt(str()) }, { open: true });
type AdvisorParams = Static<typeof advisorParams>;

function textResult(text: string) {
  return { content: [{ type: "text" as const, text }], details: {} };
}

let consultRunner: Promise<typeof import("./consult-runner.ts")> | undefined;

function loadConsultRunner(): Promise<typeof import("./consult-runner.ts")> {
  consultRunner ??= import("./consult-runner.ts");
  return consultRunner;
}

function ownsGeneration(state: AdvisorState, owner: number): boolean {
  return state.active && state.generation === owner;
}

async function loadSessionSettings(state: AdvisorState, ctx: ExtensionContext): Promise<void> {
  const owner = state.generation;
  const cwd = ctx.cwd;
  const hasUI = ctx.hasUI;
  const migrationWarnings = await state.migration;
  if (!ownsGeneration(state, owner)) return;
  const loaded = await loadAdvisorSettings(state.agentDir);
  if (!ownsGeneration(state, owner)) return;
  state.settingsByCwd.set(cwd, loaded.settings);
  if (hasUI && !state.migrationWarningsShown) {
    state.migrationWarningsShown = true;
    for (const warning of migrationWarnings) ctx.ui.notify(warning, "warning");
  }
  if (hasUI) for (const warning of loaded.warnings) ctx.ui.notify(warning, "warning");
  surfaceAdvisorWriteError(ctx);
  if (!hasUI) return;
  try {
    await announceLegacyProjectAdvisorFile(state.agentDir, cwd, {
      hasUI,
      deliver: (notice) => {
        if (!ownsGeneration(state, owner)) return false;
        ctx.ui.notify(notice, "info");
        return true;
      },
    });
  } catch {
    return;
  }
}

function registerAdvisorTool(state: AdvisorState): void {
  state.pi.registerTool(
    defineTool({
      name: ADVISOR_TOOL_NAME,
      label: "Advisor",
      description:
        "Consult a fresh read-only advisor on an unproven diagnosis, a consequential plan, or final acceptance; its answer is advice, not evidence.",
      promptSnippet: "Consult a fresh read-only advisor for a focused second opinion.",
      parameters: hostParams(advisorParams),
      async execute(toolCallId, params: AdvisorParams, signal, onUpdate, ctx) {
        const owner = state.generation;
        const request: ConsultRequest = {
          state,
          callId: toolCallId,
          ctx,
          cwd: ctx.cwd,
          question: params.question,
          context: params.context,
          signal,
          onUpdate: onUpdate
            ? (text) => {
                onUpdate(textResult(text));
              }
            : undefined,
          current: () => ownsGeneration(state, owner),
        };
        try {
          const { runAdvisorConsult } = await loadConsultRunner();
          return textResult(await runAdvisorConsult(request));
        } catch (error) {
          return textResult(
            `advisor consult failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      },
    }),
  );
}

export default function (pi: ExtensionAPI) {
  const agentDir = getAgentDir();
  const state: AdvisorState = {
    pi,
    agentDir,
    migration: migrateLegacyAdvisorSettings(agentDir),
    settingsByCwd: new Map(),
    consults: { starts: [], adopted: undefined },
    active: true,
    generation: 0,
    migrationWarningsShown: false,
  };
  const unregister = registerAdvisorPreferencesProvider(
    agentDir,
    state.settingsByCwd,
    () => state.active,
  );
  pi.on("session_shutdown", () => {
    state.active = false;
    state.generation += 1;
    releaseConsults(state.consults);
    unregister?.();
  });
  pi.on("session_start", async (_event, ctx) => {
    await loadSessionSettings(state, ctx);
  });
  registerAdvisorTool(state);
}
