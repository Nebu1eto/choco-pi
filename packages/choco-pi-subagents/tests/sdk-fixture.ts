import type { TestContext } from "node:test";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  createAgentSession,
  DefaultResourceLoader,
  type AgentSession,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionFactory,
  type CreateAgentSessionOptions,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  InMemoryCredentialStore,
  InMemoryModelsStore,
  type Api,
  type Model,
} from "@earendil-works/pi-ai";
import { promiseFrom } from "../src/promise-from.ts";

export interface SdkHost {
  session: AgentSession;
  pi: ExtensionAPI;
  ctx: ExtensionContext;
}

export async function createSdkFixture(
  model?: Model<Api>,
  factories: readonly ExtensionFactory[] = [],
  credentialedProviders: readonly string[] = [],
  defaultProvider: string | undefined = "anthropic",
): Promise<SdkHost> {
  let pi: ExtensionAPI | undefined;
  let ctx: ExtensionContext | undefined;
  const capture: ExtensionFactory = (api) => {
    pi = api;
    api.on("session_start", (_event, context) => {
      ctx = context;
    });
  };
  const cwd = process.cwd();
  const settings = SettingsManager.inMemory({});
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    settingsManager: settings,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [capture, ...factories],
  });
  await loader.reload();
  const credentials = new InMemoryCredentialStore();
  const defaults = defaultProvider === undefined ? [] : [defaultProvider];
  const providerIds = model
    ? [...defaults, model.provider, ...credentialedProviders]
    : [...defaults, ...credentialedProviders];
  for (const providerId of new Set(providerIds)) {
    await credentials.modify(providerId, () =>
      promiseFrom(() => ({ type: "api_key", key: "test-key" })),
    );
  }
  const runtime = await ModelRuntime.create({
    credentials,
    modelsStore: new InMemoryModelsStore(),
    allowModelNetwork: false,
    refreshOnCreate: false,
    modelsPath: null,
  });
  const options: CreateAgentSessionOptions = {
    cwd,
    modelRuntime: runtime,
    resourceLoader: loader,
    sessionManager: SessionManager.inMemory(cwd),
    settingsManager: settings,
    noTools: "all",
  };
  if (model) options.model = model;
  const created = await createAgentSession(options);
  await created.session.bindExtensions({});
  if (!pi || !ctx) {
    created.session.dispose();
    throw new Error("SDK fixture did not initialize its extension context.");
  }
  return { session: created.session, pi, ctx };
}

export function createModellessSdk(): ReturnType<typeof createSdkFixture> {
  return createSdkFixture(undefined, [], [], undefined);
}

export async function modellessHost(t: TestContext): Promise<SdkHost> {
  const host = await createModellessSdk();
  const dispose = host.session.dispose.bind(host.session);
  t.after(dispose);
  return host;
}

export function sessionManagerWithId(cwd: string, sessionId: string): SessionManager {
  const sessionManager = SessionManager.inMemory(cwd);
  sessionManager.getSessionId = () => sessionId;
  return sessionManager;
}

export async function createModellessSession(): Promise<AgentSession> {
  const fixture = await createSdkFixture(undefined, [], [], undefined);
  return fixture.session;
}

export function makeExtensionAPI(
  base: ExtensionAPI,
  overrides: Partial<ExtensionAPI> = {},
): ExtensionAPI {
  return { ...base, ...overrides };
}

export function makeExtensionContext(
  base: ExtensionContext,
  overrides: Partial<ExtensionContext> = {},
): ExtensionContext {
  return { ...base, ...overrides };
}
