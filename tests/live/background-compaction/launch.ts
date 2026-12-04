import { copyFile, readFile, rm, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { InMemoryModelsStore, type Api, type Credential, type Model } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  defineTool,
  type AgentSession,
  type AgentSessionEvent,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { obj, str } from "@earendil-works/pi-schema";
import { matches } from "./schema-check.ts";
import { hostParams } from "../../../profile/extensions/lib/schema-bridge.ts";
import {
  BackgroundCompactionSidecarSchema,
  DEFAULT_BACKGROUND_COMPACTION_SETTINGS,
  type BackgroundCompactionSettings,
} from "../../../packages/choco-pi-compaction/src/background/contract.ts";
import {
  getCoordinator,
  getRegistry,
  release,
} from "../../../packages/choco-pi-compaction/src/background/registry.ts";
import { crossFieldProblem } from "../../../packages/choco-pi-compaction/src/background/settings.ts";
import { mainOwnerKey } from "../../../packages/choco-pi-compaction/src/index.ts";
import { installAdoptionProbe } from "./adoption-probe.ts";
import {
  digest,
  Recorder,
  statusArtifact,
  writeArtifact,
  parseArtifactInput,
} from "./artifacts.ts";
import { requireLiveRun } from "./budget.ts";
import { installConsumerProbe } from "./consumer-probe.ts";
import { loadWorktreeProfilePlan, type WorktreeProfilePlan } from "./esm-entry-loaders.ts";
import {
  FAKE_ANTHROPIC_KEY,
  FAKE_ANTHROPIC_MODEL,
  FAKE_MODEL,
  FAKE_OFFLINE_KEY,
  STEP_TOOL,
  stepResultText,
} from "./fake-sse.ts";
import {
  prepareRuntimeDirs,
  ReadOnlyMemoryCredentials,
  scopeProcessEnv,
  type EnvScope,
  type RuntimeDirs,
} from "./host-env.ts";
import { registerOfflineProvider } from "./host-provider.ts";
import { LiveLedger } from "./live-ledger.ts";
import {
  credentialSecrets,
  isAnthropicModel,
  LIVE_PROVIDER_MIRRORS,
  LIVE_SEEDED_MODELS,
  parseLiveSpec,
  readLiveCredential,
} from "./live-source.ts";
import { liveFetch, requestOrigin } from "./live-transport.ts";
import { seedPrefix, type SeedToolResults } from "./host-seed.ts";
import { HostState, type ForegroundObserver, type ResponseOverride } from "./host-state.ts";
import {
  installAnthropicFakeFactory,
  NATIVE_SIGNATURE,
  scriptedLaneFetch,
} from "./native-factory.ts";
import { WORKTREE } from "./profile.ts";
import { installTextFakeFactory } from "./text-factory.ts";
import { capturePayload, recordBranch } from "./transport-capture.ts";
import { xaiCapturesFor } from "../../../packages/choco-pi-compaction/src/xai/capture.ts";
import {
  FAKE_XAI_KEY,
  registerOfflineXaiProvider,
  scriptedXaiCompactFetch,
  XAI_GROK_MIRROR,
} from "./xai-offline.ts";

export { WORKTREE } from "./profile.ts";

export interface LaunchOptions {
  scratchRoot: string;
  failureOut?: string;
  scenario: string;
  factories?: readonly ExtensionFactory[];
  settings?: Partial<BackgroundCompactionSettings>;
  profile?: "boundary-only" | "worktree";
  cycles?: number;
  seedBytes?: number;
  seedToolResults?: SeedToolResults;
  seedNamespace?: string;
  keepRecentTokens?: number;
  hostCompaction?: boolean;
  anthropicForeground?: boolean;
  xaiForeground?: boolean;
  agentSettings?: Readonly<Record<string, string>>;
  catalog?: boolean;
  offlineModel?: Model<Api>;
  extraOfflineModels?: readonly Model<Api>[];
  providerOwnedTransport?: boolean;
  live?: LiveLaunch;
  runtimeRoot?: string;
  resumeSessionFile?: string;
  preserveRuntime?: boolean;
}

export interface LiveLaunch {
  readonly model: string;
  readonly sourceAgentDir: string;
}

interface LiveSource {
  readonly launch: LiveLaunch;
  readonly provider: string;
  readonly modelId: string;
  readonly credential: Credential;
  readonly expected: ReturnType<typeof requireLiveRun>;
}
interface LiveInputs extends LiveSource {
  readonly ledger: LiveLedger;
}

let launcherActive = false;

class Owned {
  readonly releases: (() => void)[] = [];
  readonly children = new Set<AgentSession>();
  session: AgentSession | undefined;
  env: EnvScope | undefined;
  dirs: RuntimeDirs | undefined;
}

function copyOptions(input: LaunchOptions): LaunchOptions {
  return {
    ...input,
    factories: [...(input.factories ?? [])],
    settings: structuredClone(input.settings ?? {}),
    agentSettings: input.agentSettings === undefined ? undefined : { ...input.agentSettings },
    offlineModel:
      input.offlineModel === undefined ? undefined : structuredClone(input.offlineModel),
    extraOfflineModels: (input.extraOfflineModels ?? []).map((model) => structuredClone(model)),
    live: input.live === undefined ? undefined : { ...input.live },
    seedToolResults: input.seedToolResults === undefined ? undefined : { ...input.seedToolResults },
  };
}

function protectedStringsOf(credential: Credential | undefined): string[] {
  const list = [FAKE_OFFLINE_KEY, FAKE_ANTHROPIC_KEY, FAKE_XAI_KEY];
  return credential === undefined ? list : [...list, ...credentialSecrets(credential)];
}

function isXaiResponsesModel(model: Model<Api>): model is Model<"openai-responses"> {
  return model.api === "openai-responses" && model.provider === "xai";
}

function offlineXaiModel(options: LaunchOptions): Model<"openai-responses"> {
  const requested = options.offlineModel ?? XAI_GROK_MIRROR;
  if (!isXaiResponsesModel(requested))
    throw new Error("xaiForeground serves xai openai-responses models only");
  return requested;
}

function extraXaiModels(options: LaunchOptions): Model<"openai-responses">[] {
  return (options.extraOfflineModels ?? []).map((model) => {
    if (!isXaiResponsesModel(model))
      throw new Error("xaiForeground serves xai openai-responses models only");
    return model;
  });
}

function offlineAnthropicModel(options: LaunchOptions): Model<"anthropic-messages"> | undefined {
  const requested = options.offlineModel;
  if (requested === undefined) return undefined;
  if (!isAnthropicModel(requested))
    throw new Error(
      `Offline model ${requested.provider}/${requested.id} is not anthropic-messages`,
    );
  return requested;
}

function blockedFetch(state: HostState): typeof globalThis.fetch {
  return (input) => {
    state.networkCalls++;
    state.recorder.record("network-blocked", {
      reason: "global-fetch-prohibited",
      origin: requestOrigin(input),
    });
    return Promise.reject(new Error("Network blocked in fake mode"));
  };
}

function globalFetchFor(
  state: HostState,
  route: {
    readonly live: LiveInputs | undefined;
    readonly model: Model<Api>;
    readonly offline: Model<"anthropic-messages"> | undefined;
    readonly realFetch: typeof globalThis.fetch;
    readonly scriptedLane: boolean;
  },
): typeof globalThis.fetch {
  const { live, model, realFetch } = route;
  const block = blockedFetch(state);
  if (!live)
    return route.scriptedLane && route.offline
      ? scriptedLaneFetch(state.recorder, route.offline, block)
      : block;
  return liveFetch({
    state,
    origin: new URL(model.baseUrl).origin,
    endpoint: model.baseUrl,
    ledger: live.ledger,
    realFetch,
    block,
  });
}

async function seededStore(models: readonly Model<Api>[]): Promise<InMemoryModelsStore> {
  const modelsStore = new InMemoryModelsStore();
  const byProvider = new Map<string, Model<Api>[]>();
  for (const model of models)
    byProvider.set(model.provider, [...(byProvider.get(model.provider) ?? []), model]);
  for (const [provider, list] of byProvider)
    await modelsStore.write(provider, {
      models: list,
      checkedAt: Date.now(),
      lastModified: Date.now(),
    });
  return modelsStore;
}

interface CatalogPlan {
  readonly all: boolean;
  readonly modelsPath: string | null;
}

async function liveRuntime(
  credentials: ReadOnlyMemoryCredentials,
  live: LiveInputs,
  catalog: CatalogPlan,
) {
  await credentials.seedAndSeal(live.provider, live.credential);
  const seeded = catalog.all
    ? LIVE_SEEDED_MODELS
    : LIVE_SEEDED_MODELS.filter(
        (model) => model.provider === live.provider && model.id === live.modelId,
      );
  const runtime = await ModelRuntime.create({
    credentials,
    modelsStore: await seededStore(seeded),
    allowModelNetwork: false,
    modelsPath: catalog.modelsPath,
  });
  const mirror = LIVE_PROVIDER_MIRRORS.get(live.provider);
  if (mirror && !runtime.getModel(live.provider, live.modelId))
    runtime.registerProvider(live.provider, mirror);
  return runtime;
}

async function createRuntime(
  credentials: ReadOnlyMemoryCredentials,
  live: LiveInputs | undefined,
  catalog: CatalogPlan,
) {
  if (live) return liveRuntime(credentials, live, catalog);
  credentials.seal();
  if (catalog.all)
    return ModelRuntime.create({
      credentials,
      modelsStore: await seededStore(LIVE_SEEDED_MODELS),
      allowModelNetwork: false,
      modelsPath: catalog.modelsPath,
    });
  return ModelRuntime.create({
    credentials,
    modelsStore: new InMemoryModelsStore(),
    allowModelNetwork: false,
    refreshOnCreate: false,
    modelsPath: null,
  });
}

function liveModel(
  runtime: ModelRuntime,
  live: LiveInputs,
  providerOwnedTransport: boolean,
): Model<Api> {
  const model = runtime.getModel(live.provider, live.modelId);
  if (!model)
    throw new Error(`Live model ${live.launch.model} unavailable in the isolated runtime`);
  if (!isAnthropicModel(model) && !providerOwnedTransport)
    throw new Error("Live driver serves anthropic-messages models only");
  return model;
}

function readLiveSource(options: LaunchOptions): LiveSource | undefined {
  const launch = options.live;
  if (!launch) return undefined;
  const expected = requireLiveRun(options.scenario, launch.model);
  const { provider, modelId } = parseLiveSpec(launch.model);
  const credential = readLiveCredential(provider, launch.sourceAgentDir);
  return { launch, provider, modelId, credential, expected };
}

function trustedSettings(policy: {
  readonly keepRecentTokens: number;
  readonly hostCompaction: boolean;
}): SettingsManager {
  const { keepRecentTokens, hostCompaction } = policy;
  return SettingsManager.inMemory(
    {
      compaction: { enabled: hostCompaction, keepRecentTokens, reserveTokens: 16384 },
      retry: { enabled: false },
      defaultProjectTrust: "always",
      cacheWarming: "off",
      extensions: ["-builtin:codemode"],
    },
    { projectTrusted: true },
  );
}

async function writeConfig(
  dirs: RuntimeDirs,
  sidecarText: string,
  settings: SettingsManager,
  agentSettings: Readonly<Record<string, string>> | undefined,
): Promise<void> {
  const hostSettingsText = `${JSON.stringify(settings.getSettings())}\n`;
  const sidecar: unknown = JSON.parse(sidecarText);
  const agentSettingsText = `${JSON.stringify({
    ...settings.getSettings(),
    ...agentSettings,
    chocoPi: { backgroundCompaction: sidecar },
  })}\n`;
  await Promise.all([
    writeFile(join(dirs.projectDir, ".pi", "settings.json"), hostSettingsText, { mode: 0o600 }),
    writeFile(join(dirs.agentDir, "settings.json"), agentSettingsText, { mode: 0o600 }),
  ]);
}

async function copyLiveSystemPrompt(state: HostState, dirs: RuntimeDirs, live: LiveInputs) {
  let text: string;
  try {
    text = await readFile(join(live.launch.sourceAgentDir, "SYSTEM.md"), "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      state.recorder.record("live-parity", { systemPrompt: "pi-default", builtinTools: true });
      return;
    }
    throw error;
  }
  await writeFile(join(dirs.agentDir, "SYSTEM.md"), text, { mode: 0o600 });
  state.recorder.record("live-parity", {
    systemPrompt: "source-agent-SYSTEM.md",
    systemPromptDigest: digest(text),
    builtinTools: true,
  });
}

function openManager(options: LaunchOptions, dirs: RuntimeDirs): SessionManager {
  if (options.resumeSessionFile === undefined)
    return SessionManager.create(dirs.projectDir, dirs.sessionDir);
  return SessionManager.open(options.resumeSessionFile, dirs.sessionDir, dirs.projectDir);
}

function assistantCount(manager: SessionManager): number {
  return manager
    .getBranch()
    .filter((entry) => entry.type === "message" && entry.message.role === "assistant").length;
}

function stepTool() {
  return defineTool({
    name: STEP_TOOL,
    label: "harness step",
    description: "Deterministic offline tool",
    parameters: hostParams(obj({ label: str() }, { open: true })),
    execute(_id, params) {
      return Promise.resolve({
        content: [{ type: "text", text: stepResultText(params.label) }],
        details: {},
      });
    },
  });
}

interface ParentSlot {
  pi?: ExtensionAPI;
  ctx?: ExtensionContext;
}

type CapturedInput = Parameters<typeof capturePayload>[2];
type Adoption = Parameters<AdoptedHandler>[0];
type AdoptedHandler = NonNullable<ConsumerSpec["onAdopted"]>;
type ConsumerSpec = Parameters<
  NonNullable<ReturnType<typeof getCoordinator>>["registerConsumer"]
>[0];

function capturePrompt(state: HostState, manager: SessionManager, parsed: CapturedInput): void {
  recordBranch(state.recorder, manager.getBranch());
  const sessionId = manager.getSessionId();
  capturePayload(state.recorder, "before-provider", parsed, state.book.sync(sessionId), sessionId);
}

function harnessFactory(
  state: HostState,
  manager: SessionManager,
  observe: () => void,
  slot: ParentSlot,
): ExtensionFactory {
  return (pi) => {
    slot.pi = pi;
    pi.on("session_start", (_event, ctx) => {
      slot.ctx = ctx;
    });
    pi.registerTool(stepTool());
    pi.on("before_agent_start", () => {
      const active = pi.getActiveTools();
      if (!active.includes(STEP_TOOL)) pi.setActiveTools([...active, STEP_TOOL]);
    });
    pi.on("before_provider_request", (event) => {
      observe();
      capturePrompt(state, manager, parseArtifactInput(event.payload));
    });
    pi.on("session_compact", (event) => {
      state.recorder.record("session_compact", parseArtifactInput(event));
    });
  };
}

function worktreeName(path: string): string {
  return relative(WORKTREE, resolve(path)).split("\\").join("/");
}

function assertHostSet(loadedPaths: readonly string[], plan: WorktreeProfilePlan): void {
  const expected = new Set(plan.hostExtensionPaths.map(worktreeName));
  const loaded = new Set(loadedPaths.map(worktreeName).filter((name) => expected.has(name)));
  if (loaded.size !== expected.size)
    throw new Error(`Worktree host extension set incomplete (${loaded.size}/${expected.size})`);
}

function recordAdoption(state: HostState, ownerKey: string, adoption: Adoption): void {
  state.assertCurrent();
  const evidenceRef = state.recorder.record("consumer-notification", {
    consumer: "harness-recorder",
    ownerKey,
    ...adoption,
  });
  state.recorder.record("recorder-adoption-ref", { evidenceRef });
}

function observeCoordinatorsFor(state: HostState, attached: Set<string>, owned: Owned): void {
  state.assertCurrent();
  for (const coordinator of getRegistry().coordinators.values()) {
    const key = `${coordinator.ownerKey}:${coordinator.ownerGeneration}`;
    state.recorder.record("coordinator-status", statusArtifact(coordinator.status()));
    if (attached.has(key)) continue;
    attached.add(key);
    const onAdopted = (adoption: Adoption) => {
      recordAdoption(state, coordinator.ownerKey, adoption);
    };
    owned.releases.push(coordinator.registerConsumer({ id: "harness-recorder", onAdopted }));
  }
}

function collect(errors: Error[], step: () => void): void {
  try {
    step();
  } catch (cause) {
    errors.push(cause instanceof Error ? cause : new Error("Unexpected cleanup rejection"));
  }
}

async function shutdownSessions(owned: Owned, errors: Error[]): Promise<void> {
  const sessions = [...owned.children, owned.session].filter((session) => session !== undefined);
  const outcomes = await Promise.allSettled(
    sessions.map((session) =>
      session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }),
    ),
  );
  for (const outcome of outcomes) {
    if (outcome.status === "fulfilled") continue;
    const reason: unknown = outcome.reason;
    errors.push(
      reason instanceof Error ? reason : new Error("Unexpected session shutdown rejection"),
    );
  }
}

function dropNewFactories(initial: ReadonlyMap<string, unknown>): void {
  const factories = getRegistry().backendFactories;
  for (const [id] of factories) if (!initial.has(id)) factories.delete(id);
}

function onSessionEvent(state: HostState, event: AgentSessionEvent): void {
  state.recorder.record("session-event", parseArtifactInput(event));
  if (event.type !== "message_end" || event.message.role !== "assistant") return;
  if (event.message.stopReason !== "aborted") return;
  state.aborts++;
  state.recorder.record("abort", { stopReason: "aborted" });
}

function wrapNotify(state: HostState, session: AgentSession): () => void {
  const ui = session.extensionRunner.getUIContext();
  const previous = Object.getOwnPropertyDescriptor(ui, "notify");
  const original = ui.notify.bind(ui);
  ui.notify = (message, type) => {
    state.recorder.record("ui-notify", { origin: "sdk-shared-no-ui", message, type });
    original(message, type);
  };
  return () => {
    if (previous) Object.defineProperty(ui, "notify", previous);
    else Reflect.deleteProperty(ui, "notify");
  };
}

function emptyPlan(): WorktreeProfilePlan {
  return { factories: [], hostExtensionPaths: [] };
}

async function loadPlan(options: LaunchOptions): Promise<WorktreeProfilePlan> {
  return options.profile === "worktree" ? loadWorktreeProfilePlan() : emptyPlan();
}

interface LaunchedParts {
  readonly options: LaunchOptions;
  readonly state: HostState;
  readonly live: LiveInputs | undefined;
  readonly owned: Owned;
  readonly slot: ParentSlot;
  readonly session: AgentSession;
  readonly manager: SessionManager;
  readonly credentials: ReadOnlyMemoryCredentials;
  readonly model: Model<Api>;
  readonly dirs: RuntimeDirs;
  readonly markers: ReturnType<HostState["book"]["attach"]>;
  readonly consumerProbe: ReturnType<typeof installConsumerProbe>;
  readonly adoptionProbe: ReturnType<typeof installAdoptionProbe>;
  readonly reregister: () => void;
  readonly observeCoordinators: () => void;
  readonly cleanup: () => Promise<void>;
}

type HostParts = Omit<LaunchedParts, "reregister" | "cleanup">;

function hostIdentity(parts: HostParts) {
  const { options, state, live, session, manager, dirs } = parts;
  return {
    session,
    manager,
    recorder: state.recorder,
    credentials: parts.credentials,
    mode: live ? ("live" as const) : ("fake" as const),
    live: options.live === undefined ? undefined : { ...options.live },
    model: `${parts.model.provider}/${parts.model.id}`,
    usage: async () => {
      if (!live) return undefined;
      await live.ledger.drain();
      return live.ledger.report();
    },
    protectedSecrets: () => (live ? credentialSecrets(live.credential) : []),
    root: dirs.root,
    artifactDir: options.failureOut,
    agentDir: dirs.agentDir,
    projectDir: dirs.projectDir,
    sessionFile: () => manager.getSessionFile(),
    markers: parts.markers,
    wire: state.wire,
    xaiWire: state.xaiWire,
    xaiLane: state.xaiLane,
    xaiCaptures: () => xaiCapturesFor(manager.getSessionId()),
  };
}

function hostSessionControls(parts: HostParts) {
  const { state, owned, slot } = parts;
  const current = () => {
    state.assertCurrent();
  };
  return {
    parent: () => {
      current();
      if (!slot.pi || !slot.ctx) throw new Error("Parent extension context unavailable");
      return { pi: slot.pi, ctx: slot.ctx };
    },
    isCurrent: () => !state.disposed,
    registerChild: (child: AgentSession) => {
      current();
      owned.children.add(child);
      state.book.attach(child.sessionManager);
    },
    unregisterChild: (id: string, child: AgentSession) => {
      owned.children.delete(child);
      state.book.detach(id);
    },
    requestBranches: state.requestBranches,
  };
}

function hostCoordinatorControls(parts: HostParts) {
  const { state } = parts;
  const current = () => {
    state.assertCurrent();
  };
  const mainKey = mainOwnerKey(parts.manager.getSessionId());
  return {
    mainCoordinator: () => {
      current();
      return getCoordinator(mainKey);
    },
    coordinatorFor: (ownerKey: string) => {
      current();
      return getCoordinator(ownerKey);
    },
    setForegroundObserver: (observer: ForegroundObserver | undefined) => {
      current();
      state.foregroundObserver = observer;
    },
    setResponseOverride: (override: ResponseOverride | undefined) => {
      current();
      state.responseOverride = override;
    },
    setReportedInputTokens: (tokens: number | undefined) => {
      current();
      state.reportedInputTokens = tokens;
    },
  };
}

function hostProbes(parts: LaunchedParts) {
  const { state, session, consumerProbe, adoptionProbe, reregister, observeCoordinators } = parts;
  const current = () => {
    state.assertCurrent();
  };
  return {
    reload: async () => {
      current();
      await session.reload();
      current();
      reregister();
      observeCoordinators();
    },
    notifications: consumerProbe.notifications,
    consumerRegistrations: consumerProbe.registrations,
    adoptionNotices: adoptionProbe.notices,
    signalConsumers: adoptionProbe.consumers,
    signalRegistrations: adoptionProbe.registrations,
    networkCalls: () => state.networkCalls,
    aborts: () => state.aborts,
    observeCoordinators,
    snapshot: () => {
      current();
      return recordBranch(state.recorder, parts.manager.getBranch());
    },
    cleanup: parts.cleanup,
  };
}

function launchedHost(parts: LaunchedParts) {
  return {
    ...hostIdentity(parts),
    ...hostSessionControls(parts),
    ...hostCoordinatorControls(parts),
    ...hostProbes(parts),
  };
}

interface RuntimeConfig {
  readonly dirs: RuntimeDirs;
  readonly sidecar: BackgroundCompactionSettings;
  readonly sidecarText: string;
  readonly settings: SettingsManager;
  readonly xai: Model<"openai-responses"> | undefined;
  readonly anthropic: boolean;
  readonly apiKey: string;
  readonly catalog: CatalogPlan;
}

async function prepareCatalog(options: LaunchOptions, dirs: RuntimeDirs): Promise<CatalogPlan> {
  const catalog: CatalogPlan = {
    all: options.catalog === true,
    modelsPath: options.catalog === true ? join(dirs.agentDir, "models.json") : null,
  };
  if (catalog.modelsPath !== null)
    await copyFile(join(WORKTREE, ".pi", "models.json"), catalog.modelsPath);
  return catalog;
}

async function prepareRuntime(harness: LaunchHarness): Promise<RuntimeConfig> {
  const { options, state, owned, live } = harness;
  const dirs = await prepareRuntimeDirs(options.scratchRoot, options.runtimeRoot);
  owned.dirs = dirs;
  state.assertCurrent();
  owned.env = scopeProcessEnv(dirs, blockedFetch(state));
  const sidecar = { ...DEFAULT_BACKGROUND_COMPACTION_SETTINGS, ...options.settings };
  const problem = crossFieldProblem(sidecar);
  if (problem) throw new Error(`Scenario sidecar rejected by production policy: ${problem}`);
  if (options.xaiForeground === true && live)
    throw new Error("The xAI foreground scenario is offline only; live xAI runs use the RPC probe");
  const xai = options.xaiForeground === true ? offlineXaiModel(options) : undefined;
  const anthropic = sidecar.anthropicNative || options.anthropicForeground === true;
  const sidecarText = JSON.stringify(sidecar);
  const settings = trustedSettings({
    keepRecentTokens: options.keepRecentTokens ?? 1,
    hostCompaction: options.hostCompaction ?? false,
  });
  await writeConfig(dirs, sidecarText, settings, options.agentSettings);
  const catalog = await prepareCatalog(options, dirs);
  if (live) await copyLiveSystemPrompt(state, dirs, live);
  state.assertCurrent();
  const apiKey = anthropic ? FAKE_ANTHROPIC_KEY : FAKE_OFFLINE_KEY;
  return { dirs, sidecar, sidecarText, settings, xai, anthropic, apiKey, catalog };
}

type HarnessRuntime = Awaited<ReturnType<typeof createRuntime>>;

interface ModelSetup {
  readonly credentials: ReadOnlyMemoryCredentials;
  readonly runtime: HarnessRuntime;
  readonly offline: Model<"anthropic-messages"> | undefined;
  readonly model: Model<Api>;
}

function offlineHostModel(
  harness: LaunchHarness,
  config: RuntimeConfig,
): Model<"anthropic-messages"> | undefined {
  if (harness.live !== undefined || config.xai !== undefined) return undefined;
  if (config.anthropic) return FAKE_ANTHROPIC_MODEL;
  return offlineAnthropicModel(harness.options) ?? FAKE_MODEL;
}

function hostModel(
  harness: LaunchHarness,
  runtime: HarnessRuntime,
  xai: Model<"openai-responses"> | undefined,
  offline: Model<"anthropic-messages"> | undefined,
): Model<Api> {
  const { live, options } = harness;
  if (live) return liveModel(runtime, live, options.providerOwnedTransport === true);
  return xai ?? offline ?? FAKE_MODEL;
}

function hostFetch(
  harness: LaunchHarness,
  xai: Model<"openai-responses"> | undefined,
  model: Model<Api>,
  offline: Model<"anthropic-messages"> | undefined,
): typeof globalThis.fetch {
  const { state } = harness;
  if (xai) return scriptedXaiCompactFetch(state, xai, blockedFetch(state));
  return globalFetchFor(state, {
    live: harness.live,
    model,
    offline,
    realFetch: harness.realFetch,
    scriptedLane: harness.options.anthropicForeground === true,
  });
}

async function setupModels(harness: LaunchHarness, config: RuntimeConfig): Promise<ModelSetup> {
  const credentials = new ReadOnlyMemoryCredentials();
  const runtime = await createRuntime(credentials, harness.live, config.catalog);
  harness.state.assertCurrent();
  const offline = offlineHostModel(harness, config);
  const model = hostModel(harness, runtime, config.xai, offline);
  globalThis.fetch = hostFetch(harness, config.xai, model, offline);
  return { credentials, runtime, offline, model };
}

function openMainManager(harness: LaunchHarness, dirs: RuntimeDirs, model: Model<Api>) {
  const { options, state } = harness;
  const manager = openManager(options, dirs);
  state.mainSessionId = manager.getSessionId();
  state.requestCounts.set(state.mainSessionId, assistantCount(manager));
  const markers = state.book.attach(manager);
  if (options.resumeSessionFile === undefined)
    markers.push(
      ...seedPrefix(manager, {
        namespace: options.seedNamespace,
        bytes: options.seedBytes,
        toolResults: options.seedToolResults,
        model,
      }),
    );
  return { manager, markers };
}

function registerHostProvider(
  harness: LaunchHarness,
  config: RuntimeConfig,
  setup: ModelSetup,
): () => void {
  const { state, options } = harness;
  if (config.xai)
    return registerOfflineXaiProvider(setup.runtime, {
      state,
      model: config.xai,
      extraModels: extraXaiModels(options),
      apiKey: FAKE_XAI_KEY,
    });
  if (!setup.offline) return () => {};
  return registerOfflineProvider(setup.runtime, {
    state,
    model: setup.offline,
    apiKey: config.apiKey,
    nativeCapture: config.anthropic,
    toolCycles: options.cycles ?? 2,
  });
}

function installFakeBackends(
  harness: LaunchHarness,
  config: RuntimeConfig,
  setup: ModelSetup,
  modelRegistry: ModelRegistry,
): () => void {
  const { state, owned } = harness;
  state.issuedSignatures.add(NATIVE_SIGNATURE);
  if (config.sidecar.text)
    owned.releases.push(installTextFakeFactory(state.recorder, modelRegistry));
  if (config.sidecar.anthropicNative && setup.offline)
    owned.releases.push(installAnthropicFakeFactory(state.recorder, setup.offline, config.apiKey));
  return registerHostProvider(harness, config, setup);
}

function recordLoadedExtensions(
  harness: LaunchHarness,
  loader: DefaultResourceLoader,
  plan: WorktreeProfilePlan,
  loaded: { readonly config: RuntimeConfig; readonly model: Model<Api> },
): void {
  const { recorder } = harness.state;
  const extensions = loader.getExtensions();
  if (extensions.errors.length) {
    recorder.record("extension-load-errors", parseArtifactInput(extensions.errors));
    throw new Error(`Extension load failed (${extensions.errors.length} errors)`);
  }
  const loadedPaths = extensions.extensions.map((extension) => extension.path);
  assertHostSet(loadedPaths, plan);
  const { config, model } = loaded;
  recorder.record("configuration", {
    profile: harness.options.profile ?? "boundary-only",
    sidecar: config.sidecar,
    sidecarHash: digest(config.sidecarText),
    model: { provider: model.provider, id: model.id },
    nativeFactories: plan.factories.map((entry) => worktreeName(entry.path)),
    hostExtensions: plan.hostExtensionPaths.map(worktreeName),
    loadedExtensions: loadedPaths,
  });
}

async function loadResources(
  harness: LaunchHarness,
  config: RuntimeConfig,
  host: { readonly manager: SessionManager; readonly slot: ParentSlot; readonly model: Model<Api> },
): Promise<DefaultResourceLoader> {
  const { options, state } = harness;
  const plan = await loadPlan(options);
  state.assertCurrent();
  const loader = new DefaultResourceLoader({
    cwd: config.dirs.projectDir,
    agentDir: config.dirs.agentDir,
    settingsManager: config.settings,
    noExtensions: options.profile !== "worktree",
    additionalExtensionPaths: plan.hostExtensionPaths,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [
      ...plan.factories.map((entry) => entry.factory),
      harnessFactory(state, host.manager, harness.observeCoordinators, host.slot),
      ...(options.factories ?? []),
    ],
  });
  await loader.reload();
  state.assertCurrent();
  recordLoadedExtensions(harness, loader, plan, { config, model: host.model });
  return loader;
}

async function startAgentSession(
  harness: LaunchHarness,
  config: RuntimeConfig,
  parts: {
    readonly setup: ModelSetup;
    readonly manager: SessionManager;
    readonly loader: DefaultResourceLoader;
  },
): Promise<AgentSession> {
  const { state, owned, live } = harness;
  const { session } = await createAgentSession({
    cwd: config.dirs.projectDir,
    agentDir: config.dirs.agentDir,
    model: parts.setup.model,
    modelRuntime: parts.setup.runtime,
    thinkingLevel: config.sidecar.anthropicNative ? "medium" : "off",
    resourceLoader: parts.loader,
    sessionManager: parts.manager,
    settingsManager: config.settings,
    noTools: live ? undefined : "builtin",
  });
  owned.session = session;
  state.assertCurrent();
  owned.releases.push(
    session.subscribe((event) => {
      onSessionEvent(state, event);
    }),
  );
  owned.releases.push(wrapNotify(state, session));
  await session.bindExtensions({
    onError: (error) => {
      state.recorder.record("extension-error", parseArtifactInput(error));
    },
  });
  state.assertCurrent();
  return session;
}

class LaunchHarness {
  readonly options: LaunchOptions;
  readonly state: HostState;
  readonly live: LiveInputs | undefined;
  readonly realFetch: typeof globalThis.fetch;
  readonly consumerProbe: ReturnType<typeof installConsumerProbe>;
  readonly adoptionProbe: ReturnType<typeof installAdoptionProbe>;
  readonly initialFactories: Map<string, unknown>;
  readonly owned = new Owned();
  readonly attached = new Set<string>();

  constructor(options: LaunchOptions, source: LiveSource | undefined) {
    this.options = options;
    this.state = new HostState(new Recorder(protectedStringsOf(source?.credential)));
    this.live = source && {
      ...source,
      ledger: new LiveLedger(this.state.recorder, source.expected),
    };
    this.realFetch = globalThis.fetch;
    this.consumerProbe = installConsumerProbe(this.state.recorder);
    this.adoptionProbe = installAdoptionProbe(this.state.recorder);
    this.initialFactories = new Map(getRegistry().backendFactories);
  }

  readonly observeCoordinators = (): void => {
    observeCoordinatorsFor(this.state, this.attached, this.owned);
  };

  readonly cleanup = async (): Promise<void> => {
    if (this.state.disposed) return;
    this.state.disposed = true;
    const errors: Error[] = [];
    this.stopOwnedCoordinators(errors);
    try {
      await shutdownSessions(this.owned, errors);
      this.releaseAll(errors);
    } finally {
      await this.releaseRuntime();
    }
    if (errors.length) throw new AggregateError(errors, "Harness cleanup failed");
  };

  private stopOwnedCoordinators(errors: Error[]): void {
    for (const coordinator of this.consumerProbe.ownedCoordinators)
      collect(errors, () => {
        coordinator.dispose();
        release(coordinator.ownerKey, coordinator.ownerGeneration, coordinator);
      });
  }

  private releaseAll(errors: Error[]): void {
    const { owned } = this;
    const steps = [
      ...[...owned.releases].reverse(),
      () => {
        dropNewFactories(this.initialFactories);
      },
      () => {
        this.consumerProbe.dispose();
      },
      () => {
        this.adoptionProbe.dispose();
      },
      ...[...owned.children].map((child) => () => {
        child.dispose();
      }),
      () => owned.session?.dispose(),
    ];
    for (const step of steps) collect(errors, step);
  }

  private async releaseRuntime(): Promise<void> {
    this.owned.env?.restore();
    launcherActive = false;
    this.owned.children.clear();
    const dirs = this.owned.dirs;
    if (!dirs || !dirs.created || this.options.preserveRuntime === true) return;
    await rm(dirs.root, { recursive: true, force: true });
  }

  async start() {
    const config = await prepareRuntime(this);
    const setup = await setupModels(this, config);
    const modelRegistry = new ModelRegistry(setup.runtime);
    const { manager, markers } = openMainManager(this, config.dirs, setup.model);
    const reregister = installFakeBackends(this, config, setup, modelRegistry);
    const slot: ParentSlot = {};
    const loader = await loadResources(this, config, { manager, slot, model: setup.model });
    const session = await startAgentSession(this, config, { setup, manager, loader });
    reregister();
    this.observeCoordinators();
    return launchedHost({
      options: this.options,
      state: this.state,
      live: this.live,
      owned: this.owned,
      slot,
      session,
      manager,
      credentials: setup.credentials,
      model: setup.model,
      dirs: config.dirs,
      markers,
      consumerProbe: this.consumerProbe,
      adoptionProbe: this.adoptionProbe,
      reregister,
      observeCoordinators: this.observeCoordinators,
      cleanup: this.cleanup,
    });
  }

  async reportFailure(failure: Error | undefined): Promise<void> {
    const { recorder } = this.state;
    recorder.record("launcher-failure", {
      name: failure?.name ?? "Unknown",
      message: failure?.message ?? "Unexpected launcher failure",
    });
    if (this.options.failureOut)
      await writeArtifact(
        this.options.failureOut,
        "launcher-failure.json",
        parseArtifactInput(recorder.records),
      );
    await this.cleanup();
  }
}

export async function launch(input: LaunchOptions) {
  const options = copyOptions(input);
  if (launcherActive)
    throw new Error("Launchers require isolated processes; global fetch/env are scoped");
  if (!matches(BackgroundCompactionSidecarSchema, options.settings ?? {}))
    throw new Error("Invalid scenario sidecar");
  const source = readLiveSource(options);
  launcherActive = true;
  const harness = new LaunchHarness(options, source);
  try {
    return await harness.start();
  } catch (error) {
    await harness.reportFailure(error instanceof Error ? error : undefined);
    throw error;
  }
}
