import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  AGENT_PREFERENCES_MARKER,
  AGENT_STYLE_KEY,
  DAYBREAK_DEFAULT_KEY,
  DEFAULT_PERSONA,
  LANGUAGE_MESSAGE_TYPE,
  PERSONA_MESSAGE_TYPE,
  appendPersonaDefinitions,
  buildAgentPreferencesBlock,
  effectiveStyleName,
  onAgentPreferenceChange,
  parseDaybreakPreference,
  readAgentPreferences,
  renderLanguageReminder,
  renderPersonaAnnouncement,
  resolveAgentStyle,
  resolvePersona,
  type AgentPreferences,
  type DaybreakPreference,
} from "./lib/agent-preferences.ts";
import { getDaybreakBridge } from "./lib/daybreak-state.ts";
import { isSubagentSystemPrompt, StatusCadenceTracker } from "./lib/status-cadence.ts";

export function reseedDaybreakDefault(sessionId: string, value: DaybreakPreference): void {
  const controller = getDaybreakBridge().get(sessionId);
  const state = controller?.getState();
  if (!controller || state?.source !== "default" || state.requested === value) return;
  controller.set(value, "default");
}

function registerStatusCadenceHooks(pi: ExtensionAPI, tracker: StatusCadenceTracker): void {
  const reset = () => {
    tracker.reset();
  };
  pi.on("session_compact", reset);
  pi.on("session_tree", reset);
  pi.on("agent_end", reset);
  pi.on("message_end", (event) => {
    tracker.observeMessageEnd(event.message);
  });
  pi.on("tool_result", (event) => {
    const nudge = tracker.takeToolResultNudge({
      toolCallId: event.toolCallId,
      parentToolCallId: event.parentToolCallId,
    });
    if (nudge === undefined) return undefined;
    const content = [...event.content, { type: "text" as const, text: `\n${nudge}` }];
    return event.structuredContent !== undefined
      ? { content, structuredContent: event.structuredContent }
      : { content };
  });
}

function registerLanguageReminderHook(
  pi: ExtensionAPI,
  readPreferences: () => Partial<AgentPreferences>,
): void {
  pi.on("before_agent_start", () => {
    const language = readPreferences().language;
    if (!language) return undefined;
    return {
      message: {
        customType: LANGUAGE_MESSAGE_TYPE,
        content: renderLanguageReminder(language),
        display: false,
      },
    };
  });
}

export default function runtimeAgentPreferences(pi: ExtensionAPI): void {
  let unsubscribeDaybreak: (() => void) | undefined;
  const cadenceTracker = new StatusCadenceTracker();
  const readPreferences = (): Partial<AgentPreferences> => {
    try {
      return readAgentPreferences();
    } catch {
      return {};
    }
  };

  pi.on("session_start", (_event, ctx) => {
    unsubscribeDaybreak?.();
    cadenceTracker.reset();
    const sessionId = ctx.sessionManager.getSessionId();
    unsubscribeDaybreak = onAgentPreferenceChange((change) => {
      if (change.key === AGENT_STYLE_KEY) {
        cadenceTracker.setStyle(effectiveStyleName(readPreferences().style));
        return;
      }
      if (change.key !== DAYBREAK_DEFAULT_KEY) return;
      const value = parseDaybreakPreference(change.value);
      if (value !== undefined) reseedDaybreakDefault(sessionId, value);
    });
    const preferences = readPreferences();
    if (!preferences.style) return;
    if (resolveAgentStyle(preferences.style)) return;
    if (ctx.hasUI) {
      ctx.ui.notify(
        `Agent style "${preferences.style}" is configured but no matching style file was found; it is ignored. Add it under ~/.pi/agent/agent-styles or pick another style in /preferences.`,
        "warning",
      );
    }
  });

  pi.on("session_shutdown", () => {
    unsubscribeDaybreak?.();
    unsubscribeDaybreak = undefined;
    cadenceTracker.reset();
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const preferences = readPreferences();
    cadenceTracker.beginAgentRun({
      styleName: effectiveStyleName(preferences.style),
      isSubagent: isSubagentSystemPrompt(event.systemPrompt),
    });
    const configured = preferences.persona ?? DEFAULT_PERSONA;
    const resolved =
      event.messageType === "user"
        ? await resolvePersona({
            configured,
            systemPrompt: event.systemPrompt,
            prompt: event.prompt,
            cwd: ctx.cwd,
          })
        : "unset";
    let systemPrompt = event.systemPrompt;

    if (!systemPrompt.includes(AGENT_PREFERENCES_MARKER)) {
      const block = buildAgentPreferencesBlock({ ...preferences, persona: configured }, (name) =>
        resolveAgentStyle(name),
      );
      if (block) systemPrompt = `${systemPrompt}\n\n${block}`;
    }

    systemPrompt = appendPersonaDefinitions(systemPrompt) ?? systemPrompt;

    const message =
      resolved === "unset"
        ? undefined
        : {
            customType: PERSONA_MESSAGE_TYPE,
            content: renderPersonaAnnouncement(resolved),
            display: false,
          };
    if (systemPrompt === event.systemPrompt) return message ? { message } : undefined;
    return message ? { systemPrompt, message } : { systemPrompt };
  });

  registerLanguageReminderHook(pi, readPreferences);
  registerStatusCadenceHooks(pi, cadenceTracker);
}
