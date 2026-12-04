import type {
  ExtensionCommandContext,
  ExtensionContext,
  ExtensionToolContext,
  ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import {
  makeExtensionCommandContext,
  makeExtensionContext,
  makeExtensionToolContext,
  makeExtensionUIContext,
  testSessionManager,
} from "../../../../tests/helpers/host-fixtures.ts";

type SessionManagerView = ExtensionContext["sessionManager"];

export interface HostFixtures {
  makeUi(overrides?: Partial<ExtensionUIContext>): ExtensionUIContext;
  makeSessionManager(overrides?: Partial<SessionManagerView>): SessionManagerView;
  makeContext(overrides?: Partial<ExtensionContext>): ExtensionContext;
  makeToolContext(overrides?: Partial<ExtensionToolContext>): ExtensionToolContext;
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
  const makeToolContext = (overrides: Partial<ExtensionToolContext> = {}): ExtensionToolContext =>
    withOverrides(
      makeExtensionToolContext({
        ...hostState(),
        executeTool: () =>
          Promise.reject(new Error("executeTool is not available in this fixture")),
      }),
      overrides,
    );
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
  return { makeUi, makeSessionManager, makeContext, makeToolContext, makeCommandContext };
}
