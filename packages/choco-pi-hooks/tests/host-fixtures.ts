import {
  createEventBus,
  createExtensionRuntime,
  type Extension,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type ExtensionFactory,
  type ExtensionRuntime,
  type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { loadExtensionFromFactory } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/index.js";
import {
  makeExtensionCommandContext,
  makeExtensionContext,
  makeExtensionUIContext,
  testSessionManager,
} from "../../../tests/helpers/host-fixtures.ts";

export { makeExtensionAPI as makeExtensionApi } from "../../../tests/helpers/host-fixtures.ts";

export interface LoadedTestExtension {
  extension: Extension;
  runtime: ExtensionRuntime;
}

type SessionManagerView = ExtensionContext["sessionManager"];

export interface HostFixtures {
  makeUi(overrides?: Partial<ExtensionUIContext>): ExtensionUIContext;
  makeSessionManager(overrides?: Partial<SessionManagerView>): SessionManagerView;
  makeContext(overrides?: Partial<ExtensionContext>): ExtensionContext;
  makeCommandContext(overrides?: Partial<ExtensionCommandContext>): ExtensionCommandContext;
}

function withOverrides<Target extends object>(base: Target, overrides: Partial<Target>): Target {
  return Object.defineProperties(base, Object.getOwnPropertyDescriptors(overrides));
}

function cancelled(): Promise<{ cancelled: boolean }> {
  return Promise.resolve({ cancelled: true });
}

export function createHostFixtures(cwd: string = process.cwd()): HostFixtures {
  const makeUi = (overrides: Partial<ExtensionUIContext> = {}): ExtensionUIContext =>
    withOverrides(makeExtensionUIContext(), overrides);
  const makeSessionManager = (overrides: Partial<SessionManagerView> = {}): SessionManagerView =>
    withOverrides(testSessionManager(cwd), overrides);
  const hostState = (): Partial<ExtensionContext> => ({
    cwd,
    ui: makeUi(),
    sessionManager: makeSessionManager(),
  });
  const makeContext = (overrides: Partial<ExtensionContext> = {}): ExtensionContext =>
    withOverrides(makeExtensionContext(hostState()), overrides);
  const makeCommandContext = (
    overrides: Partial<ExtensionCommandContext> = {},
  ): ExtensionCommandContext =>
    withOverrides(
      makeExtensionCommandContext({
        ...hostState(),
        getSystemPromptOptions: () => ({ cwd }),
        newSession: cancelled,
        fork: cancelled,
        navigateTree: cancelled,
        switchSession: cancelled,
      }),
      overrides,
    );
  return { makeUi, makeSessionManager, makeContext, makeCommandContext };
}

export async function loadTestExtension(
  factory: ExtensionFactory,
  overrides: Partial<ExtensionAPI> = {},
  cwd: string = process.cwd(),
): Promise<LoadedTestExtension> {
  const runtime = createExtensionRuntime();
  runtime.sendMessage = () => {};
  runtime.sendUserMessage = () => {};
  runtime.setSessionName = () => {};
  const extension = await loadExtensionFromFactory(
    (pi) => factory({ ...pi, ...overrides }),
    cwd,
    createEventBus(),
    runtime,
    "hooks-test",
  );
  return { extension, runtime };
}
