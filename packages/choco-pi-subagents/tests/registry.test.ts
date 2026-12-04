import assert from "node:assert/strict";
import test from "node:test";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { bool, compile, obj, str } from "@earendil-works/pi-schema";

import { runInChildSessionContext } from "../src/child-context.ts";
import type { AgentRecord } from "../src/types.ts";
import subagentsExtension from "../src/index.ts";
import type {
  ShellSectionProvider,
  ShellSectionRegistration,
} from "../src/ui/shell-section-contract.ts";
import { loadExtension, type LoadedExtension } from "./fixtures/load-extension.ts";
import { createModellessSdk, makeExtensionContext } from "./sdk-fixture.ts";

const statusMessageResult = compile(
  obj(
    { message: obj({ customType: str(), content: str(), display: bool() }, { open: true }) },
    { open: true },
  ),
);

function activateSubagents(): Promise<LoadedExtension> {
  const noop = () => undefined;
  return loadExtension(subagentsExtension, {
    registerCommand: noop,
    registerMessageRenderer: noop,
    registerTool: noop,
    appendEntry: noop,
    sendMessage: noop,
  });
}

test("root registry capabilities survive a child activation", async () => {
  const key = Symbol.for("pi-subagents:manager");
  type RegistryEntry = {
    hasFleetRows?: unknown;
    isFleetActive?: unknown;
    registerShellSection(provider: ShellSectionProvider): ShellSectionRegistration;
    getAllRecords(): AgentRecord[];
    stop(id: string): boolean;
  };
  // SAFETY: This test reads only its symbol-keyed optional registry slot on the global object.
  const registry = globalThis as typeof globalThis & {
    [registryKey: symbol]: RegistryEntry | undefined;
  };
  let storedEntry: RegistryEntry | undefined;
  let bufferedRegistration: ShellSectionRegistration | undefined;
  let bufferedListenerRegistered = false;
  const bufferedProvider: ShellSectionProvider = {
    rows: () => [],
    onChange: () => {
      bufferedListenerRegistered = true;
      return () => {
        bufferedListenerRegistered = false;
      };
    },
    stop: async () => {},
    openViewer: async () => {},
  };
  Object.defineProperty(registry, key, {
    configurable: true,
    get: () => storedEntry,
    set: (entry: RegistryEntry | undefined) => {
      storedEntry = entry;
      if (entry) bufferedRegistration = entry.registerShellSection(bufferedProvider);
    },
  });
  const getEntry = (): RegistryEntry | undefined => storedEntry;
  assert.equal(getEntry(), undefined);
  const root = await activateSubagents();
  const rootEntry = getEntry();
  assert.ok(rootEntry);

  try {
    assert.deepEqual(rootEntry.getAllRecords(), []);
    assert.equal(rootEntry.stop("missing-agent"), false);
    assert.equal("hasFleetRows" in rootEntry, false);
    assert.equal("isFleetActive" in rootEntry, false);
    assert.equal("registerShellSection" in rootEntry, true);
    assert.equal(bufferedListenerRegistered, true, "pre-panel provider must be applied later");
    bufferedRegistration?.unregister();
    bufferedRegistration?.unregister();
    assert.equal(bufferedListenerRegistered, false, "buffered unregister must clear the provider");

    let firstRegistered = false;
    const provider = (setRegistered: (registered: boolean) => void): ShellSectionProvider => ({
      rows: () => [],
      onChange: () => {
        setRegistered(true);
        return () => {
          setRegistered(false);
        };
      },
      stop: async () => {},
      openViewer: async () => {},
    });
    const first = rootEntry.registerShellSection(provider((value) => (firstRegistered = value)));
    const second = rootEntry.registerShellSection(provider(() => {}));
    assert.equal(firstRegistered, false, "superseding a provider must unsubscribe it");
    first.unregister();
    second.unregister();
    second.unregister();
    const child = await runInChildSessionContext(activateSubagents);
    assert.strictEqual(getEntry(), rootEntry);
    assert.ok(getEntry()?.registerShellSection === rootEntry.registerShellSection);
    assert.ok(getEntry()?.getAllRecords === rootEntry.getAllRecords);
    assert.ok(getEntry()?.stop === rootEntry.stop);
    assert.equal(child.handlers.has("session_shutdown"), false);
  } finally {
    const shutdown = root.handlers.get("session_shutdown");
    assert.ok(shutdown);
    await shutdown();
  }
  assert.equal(registry[key], undefined);
});

test("root activation wires the live manager into a persisted turn-start status handler", async (t) => {
  const host = await createModellessSdk();
  t.after(() => {
    host.session.dispose();
  });
  const key = Symbol.for("pi-subagents:manager");
  type RegistryEntry = {
    hasRunning(): boolean;
    getAllRecords(): AgentRecord[];
    stop(id: string): boolean;
    spawn(
      pi: ExtensionAPI,
      ctx: ExtensionContext,
      type: string,
      prompt: string,
      options: { description: string; isBackground: boolean; isolated: boolean },
    ): string;
  };
  // SAFETY: This test reads only its symbol-keyed registry entry from the actual activation.
  const registry = globalThis as typeof globalThis & {
    [registryKey: symbol]: RegistryEntry | undefined;
  };
  const root = await activateSubagents();
  const rootEntry = registry[key];
  assert.ok(rootEntry);

  try {
    const id = rootEntry.spawn(
      root.pi,
      makeExtensionContext(host.ctx, { cwd: process.cwd() }),
      "implementer",
      "hold activity for the status probe",
      { description: "status probe", isBackground: true, isolated: true },
    );
    assert.equal(rootEntry.hasRunning(), true);
    assert.equal(rootEntry.getAllRecords()[0]?.id, id);
    assert.equal(rootEntry.getAllRecords()[0]?.spawnCwd, process.cwd());

    const beforeAgentStart = root.handlers.get("before_agent_start");
    assert.ok(beforeAgentStart, "index.ts must register the root status handler");
    const result = await beforeAgentStart({ prompt: "next turn", systemPrompt: "system" });
    assert.ok(statusMessageResult.check(result), "the status handler must return a message");
    assert.equal(result.message.customType, "subagent-status");
    assert.equal(result.message.display, false);
    assert.match(
      result.message.content,
      /^<system-reminder>Turn-start subagent snapshot \(historical after this turn\): 1 scheduled \/ cap (?:unlimited|\d+); 1 in tree; inherited depth ceiling \d+<\/system-reminder>$/,
    );
    assert.equal(rootEntry.stop(id), true);
    assert.equal(rootEntry.getAllRecords()[0]?.cancellation?.cause, "user_stop");
  } finally {
    const shutdown = root.handlers.get("session_shutdown");
    assert.ok(shutdown);
    await shutdown();
  }
  assert.equal(registry[key], undefined);
});
