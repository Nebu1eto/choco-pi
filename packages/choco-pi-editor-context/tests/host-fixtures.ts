import {
  createEventBus,
  createExtensionRuntime,
  type Extension,
  type ExtensionContext,
  type ExtensionFactory,
  type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { loadExtensionFromFactory } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/index.js";
import {
  makeExtensionContext,
  makeExtensionUIContext,
  testSessionManager,
} from "../../../tests/helpers/host-fixtures.ts";

type SessionManagerView = ExtensionContext["sessionManager"];

export interface HostFixtures {
  makeUi(overrides?: Partial<ExtensionUIContext>): ExtensionUIContext;
  makeSessionManager(overrides?: Partial<SessionManagerView>): SessionManagerView;
  makeContext(overrides?: Partial<ExtensionContext>): ExtensionContext;
}

function withOverrides<Target extends object>(base: Target, overrides: Partial<Target>): Target {
  return Object.defineProperties(base, Object.getOwnPropertyDescriptors(overrides));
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
  return { makeUi, makeSessionManager, makeContext };
}

export function loadTestExtension(factory: ExtensionFactory, cwd: string): Promise<Extension> {
  return loadExtensionFromFactory(
    factory,
    cwd,
    createEventBus(),
    createExtensionRuntime(),
    "editor-context-test",
  );
}
