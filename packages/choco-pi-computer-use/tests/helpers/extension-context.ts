import {
  createExtensionRuntime,
  type ExtensionContext,
  type ExtensionUIContext,
  ExtensionRunner,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
} from "@earendil-works/pi-coding-agent";

type ExtensionMode = ExtensionContext["mode"];

export interface TestUiOptions {
  select?: ExtensionUIContext["select"];
  notify?: ExtensionUIContext["notify"];
  mode?: ExtensionMode;
}

export async function createTestExtensionContext(
  cwd: string,
  ui?: TestUiOptions,
): Promise<ExtensionContext> {
  const runtime = await ModelRuntime.create({
    credentials: {
      read: () => Promise.resolve(undefined),
      list: () => Promise.resolve([]),
      modify: () => Promise.resolve(undefined),
      delete: () => Promise.resolve(undefined),
    },
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  const runner = new ExtensionRunner(
    [],
    createExtensionRuntime(),
    cwd,
    SessionManager.inMemory(cwd),
    new ModelRegistry(runtime),
  );
  if (ui) {
    const base = runner.getUIContext();
    runner.setUIContext(
      {
        ...base,
        select: ui.select ?? base.select.bind(base),
        notify: ui.notify ?? base.notify.bind(base),
      },
      ui.mode ?? "tui",
    );
  }
  return runner.createContext();
}
