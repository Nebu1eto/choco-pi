import { inChildSessionContext } from "./child-context.ts";
import { registerMentionCloneParentPromptObserver } from "./mention-clone.ts";
import { ensureEnabledModels } from "./enabled-models.ts";
import { loadSettings, type SubagentsSettings } from "./settings.ts";
import { createAgentReloader } from "./agent-reload.ts";
import { loadCustomAgents } from "./custom-agents.ts";
import { registerAgents } from "./agent-types.ts";
import type { AgentActivity } from "./ui/agent-widget.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SubagentsRuntime, SubagentsState } from "./extension/runtime.ts";
import { installMessageRenderers, installNotifications } from "./extension/notifications.ts";
import { installAgentManager } from "./extension/manager-setup.ts";
import { installManagerRegistry } from "./extension/registry.ts";
import { installScheduler } from "./extension/scheduler.ts";
import { installRevival } from "./extension/revival.ts";
import { installSessionStart, installSessionLifecycle } from "./extension/session-lifecycle.ts";
import { installMentionInput } from "./extension/mention-input.ts";
import { installFleetView } from "./extension/fleet-view.ts";
import { installWorkflowManager } from "./extension/workflow-manager.ts";
import { installStopIntegration } from "./extension/stop-integration.ts";
import { installBackgroundWork } from "./extension/background-work.ts";
import { installPreferenceState, installLoadedSettings } from "./extension/settings-state.ts";
import { installBackgroundResume } from "./extension/background-resume.ts";
import { installAgentTools } from "./extension/agent-tool.ts";
import { installWorkflowTools } from "./extension/workflow-tools.ts";
import { installWorkflowResume } from "./extension/workflow-resume.ts";
import { installAgentControlTools } from "./extension/agent-control-tools.ts";
import { installAgentsMenu } from "./extension/agents-menu.ts";
import { installSettingsMenu } from "./extension/settings-menu.ts";
import { installCommands } from "./extension/commands.ts";

export { replaySubagentsSessionStart } from "./extension/session-lifecycle.ts";
export { formatToolsSuffix } from "./extension/helpers.ts";

export {
  buildRecordDetails,
  delegationRenderers,
  renderRunningAgentStatus,
} from "./delegation-render.ts";

type RuntimeBaseKey =
  | "state"
  | "initialSettings"
  | "agentReloader"
  | "reloadCustomAgents"
  | "refreshAgentsInBackground"
  | "agentActivity";

type RuntimeBase = Pick<SubagentsRuntime, RuntimeBaseKey>;

type InstalledParts = {
  -readonly [Key in Exclude<keyof SubagentsRuntime, RuntimeBaseKey>]?: SubagentsRuntime[Key];
};

function initialSubagentsState(initialSettings: SubagentsSettings): SubagentsState {
  return {
    strictAgentFiles: initialSettings.strictAgentFiles === true,
    fleetSource: undefined,
    shellSectionProvider: undefined,
    activeRootSessionId: undefined,
    completionDeliveries: 0,
    programStatus: undefined,
    workflows: undefined,
    currentCtx: undefined,
    nextMentionCloneGeneration: 0,
    activeMentionCloneGeneration: undefined,
    rpcHandle: undefined,
    messageNotificationUnsubscribe: undefined,
    unregisterPreferencesProvider: undefined,
    mentionProviderRegistered: false,
    schedulerGeneration: 0,
    schedulerStarting: undefined,
    revivalGeneration: 0,
    journalActive: false,
    revivalTimer: undefined,
    widgetMode: "background",
    fleetViewEnabled: true,
    unsubscribeRevoke: undefined,
    unsubscribeResume: undefined,
    agentMentionMode: "model",
    defaultJoinMode: "smart",
    schedulingEnabled: true,
    currentBatchAgents: [],
    batchFinalizeTimer: undefined,
    batchCounter: 0,
  };
}

function installedPart<Key extends keyof InstalledParts>(
  parts: InstalledParts,
  key: Key,
): NonNullable<InstalledParts[Key]> {
  const part = parts[key];
  if (part === undefined) {
    throw new Error(`Subagents runtime part "${key}" was read before it was installed.`);
  }
  return part;
}

function createRuntime(base: RuntimeBase, parts: InstalledParts): SubagentsRuntime {
  return {
    ...base,
    get notifications() {
      return installedPart(parts, "notifications");
    },
    get core() {
      return installedPart(parts, "core");
    },
    get registry() {
      return installedPart(parts, "registry");
    },
    get scheduling() {
      return installedPart(parts, "scheduling");
    },
    get revival() {
      return installedPart(parts, "revival");
    },
    get mentions() {
      return installedPart(parts, "mentions");
    },
    get sessionLifecycle() {
      return installedPart(parts, "sessionLifecycle");
    },
    get views() {
      return installedPart(parts, "views");
    },
    get workflowRuntime() {
      return installedPart(parts, "workflowRuntime");
    },
    get workflowTools() {
      return installedPart(parts, "workflowTools");
    },
    get workflowResume() {
      return installedPart(parts, "workflowResume");
    },
    get stopControl() {
      return installedPart(parts, "stopControl");
    },
    get backgroundWork() {
      return installedPart(parts, "backgroundWork");
    },
    get preferences() {
      return installedPart(parts, "preferences");
    },
    get background() {
      return installedPart(parts, "background");
    },
    get agentTool() {
      return installedPart(parts, "agentTool");
    },
    get agentsMenu() {
      return installedPart(parts, "agentsMenu");
    },
    get settingsMenu() {
      return installedPart(parts, "settingsMenu");
    },
  };
}

function installRuntimeParts(pi: ExtensionAPI, rt: SubagentsRuntime, parts: InstalledParts): void {
  parts.notifications = installNotifications(pi, rt);
  parts.core = installAgentManager(pi, rt);
  parts.registry = installManagerRegistry(rt);
  parts.scheduling = installScheduler(pi, rt);
  parts.revival = installRevival(pi, rt);
  installSessionStart(pi, rt);
  parts.mentions = installMentionInput(pi, rt);
  parts.sessionLifecycle = installSessionLifecycle(pi, rt);
  parts.views = installFleetView(pi, rt);
  parts.workflowRuntime = installWorkflowManager(pi, rt);
  parts.stopControl = installStopIntegration(pi, rt);
  parts.backgroundWork = installBackgroundWork(pi, rt);
  parts.preferences = installPreferenceState(rt);
  parts.background = installBackgroundResume(pi, rt);
  installLoadedSettings(pi, rt);
  parts.agentTool = installAgentTools(pi, rt);
  parts.workflowTools = installWorkflowTools(pi, rt);
  parts.workflowResume = installWorkflowResume(pi, rt);
  installAgentControlTools(pi, rt);
  parts.agentsMenu = installAgentsMenu(pi, rt);
  parts.settingsMenu = installSettingsMenu(pi, rt);
  installCommands(pi, rt);
}

export default async function (pi: ExtensionAPI): Promise<void> {
  if (inChildSessionContext()) return;
  registerMentionCloneParentPromptObserver(pi);

  installMessageRenderers(pi);

  const activationCwd = process.cwd();
  void ensureEnabledModels(activationCwd);
  const initialSettings = await loadSettings();
  const state = initialSubagentsState(initialSettings);

  const agentReloader = createAgentReloader({
    load: loadCustomAgents,
    register: registerAgents,
    cwd: () => process.cwd(),
  });
  const reloadCustomAgents = (strict = false): Promise<void> => agentReloader.reload(strict);
  const refreshAgentsInBackground = (): void => {
    void reloadCustomAgents().catch((cause: unknown) => {
      console.warn("[choco-pi-subagents] Agent reload failed:", cause);
    });
  };

  await reloadCustomAgents(state.strictAgentFiles);

  const parts: InstalledParts = {};
  const rt = createRuntime(
    {
      state,
      initialSettings,
      agentReloader,
      reloadCustomAgents,
      refreshAgentsInBackground,
      agentActivity: new Map<string, AgentActivity>(),
    },
    parts,
  );
  installRuntimeParts(pi, rt, parts);
}
