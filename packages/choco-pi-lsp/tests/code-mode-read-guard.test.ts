import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type {
  CodeModeNestedCall,
  CodeModeObserver,
  CodeModePreflight,
  PreflightEventBus,
} from "../clients/code-mode-broker.ts";
import { isObjectRecord, type LspBoundaryValue } from "../clients/runtime-guards.ts";

process.env.CHOCO_PI_LSP_READ_GUARD_OWN_EDIT_GRACE_MS = "1";
const { CacheManager } = await import("../clients/cache-manager.ts");
const { RuntimeCoordinator } = await import("../clients/runtime-coordinator.ts");
const { registerCodeModeReadGuard } = await import("../clients/code-mode-read-guard.ts");
const { PREFLIGHT_AVAILABLE_CHANNEL, PREFLIGHT_REQUEST_CHANNEL } =
  await import("../clients/code-mode-broker.ts");

const PAST = new Date("2000-01-01T00:00:00Z");
const ORIGINAL = "export const value = 1;\n";

interface GuardOptions {
  readonly lensEnabled?: boolean;
  readonly flags?: Readonly<Record<string, boolean>>;
}

type NestedOutcome = { readonly blocked: string } | { readonly ran: true };

interface PatchFiles {
  readonly update?: Readonly<Record<string, string>>;
  readonly add?: Readonly<Record<string, string>>;
}

interface CellHarness {
  readonly cwd: string;
  readonly editUnlocks: string[];
  existing(name: string): Promise<void>;
  content(name: string): Promise<string>;
  read(name: string, window?: { offset: number; limit: number }): Promise<NestedOutcome>;
  patch(files: PatchFiles): Promise<NestedOutcome>;
  nested(toolName: string, input: LspBoundaryValue): Promise<NestedOutcome>;
}

function deepFreeze(value: LspBoundaryValue): LspBoundaryValue {
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
    return Object.freeze(value);
  }
  if (!isObjectRecord(value)) return value;
  for (const item of Object.values(value)) deepFreeze(item);
  return Object.freeze(value);
}

function createEventBus(): PreflightEventBus {
  const handlers = new Map<string, Set<(data: LspBoundaryValue) => void>>();
  return {
    on(channel, handler) {
      const set = handlers.get(channel) ?? new Set();
      set.add(handler);
      handlers.set(channel, set);
      return () => set.delete(handler);
    },
    emit(channel, data) {
      for (const handler of handlers.get(channel) ?? []) handler(data);
    },
  };
}

interface SimulatedBroker {
  readonly preflights: CodeModePreflight[];
  readonly observers: CodeModeObserver[];
}

function announceBroker(events: PreflightEventBus): SimulatedBroker {
  const simulated: SimulatedBroker = { preflights: [], observers: [] };
  const broker = {
    protocol: "@howaboua/pi-codex-conversion/code-mode-preflight/v1",
    isActive: () => true,
    register(preflight: CodeModePreflight) {
      simulated.preflights.push(preflight);
      return () => undefined;
    },
    registerObserver(observer: CodeModeObserver) {
      simulated.observers.push(observer);
      return () => undefined;
    },
  };
  events.on(PREFLIGHT_REQUEST_CHANNEL, () => {
    events.emit(PREFLIGHT_AVAILABLE_CHANNEL, broker);
  });
  return simulated;
}

async function runNested(
  broker: SimulatedBroker,
  call: CodeModeNestedCall,
  execute: () => Promise<LspBoundaryValue>,
): Promise<NestedOutcome> {
  const frozen: CodeModeNestedCall = Object.freeze({
    toolName: call.toolName,
    cwd: call.cwd,
    input: deepFreeze(structuredClone(call.input)),
  });
  for (const preflight of broker.preflights) {
    const verdict = await preflight(frozen);
    if (verdict?.block) return { blocked: verdict.reason };
  }
  const result = deepFreeze(await execute());
  for (const observer of broker.observers) await observer({ ...frozen, result, isError: false });
  return { ran: true };
}

function patchText(files: PatchFiles): string {
  const update = Object.entries(files.update ?? {}).flatMap(([name, text]) => [
    `*** Update File: ${name}`,
    "@@",
    `-${ORIGINAL.trimEnd()}`,
    `+${text.trimEnd()}`,
  ]);
  const add = Object.entries(files.add ?? {}).flatMap(([name, text]) => [
    `*** Add File: ${name}`,
    `+${text.trimEnd()}`,
  ]);
  return ["*** Begin Patch", ...update, ...add, "*** End Patch"].join("\n");
}

async function applySimulatedPatch(cwd: string, files: PatchFiles): Promise<LspBoundaryValue> {
  const updates = Object.entries(files.update ?? {});
  const additions = Object.entries(files.add ?? {});
  for (const [name, text] of [...updates, ...additions]) await writeFile(join(cwd, name), text);
  return {
    content: [{ type: "text", text: "Applied patch successfully" }],
    details: {
      status: "success",
      result: {
        changedFiles: [...updates, ...additions].map(([name]) => name),
        createdFiles: additions.map(([name]) => name),
        deletedFiles: [],
        movedFiles: [],
        fuzz: 0,
      },
    },
  };
}

async function withCell(
  options: GuardOptions,
  body: (cell: CellHarness) => Promise<void>,
): Promise<void> {
  const cwd = await mkdtemp(join(tmpdir(), "lsp-code-mode-read-guard-"));
  const runtime = new RuntimeCoordinator();
  runtime.projectRoot = cwd;
  const flags = new Map(Object.entries({ "no-lsp": true, ...options.flags }));
  const events = createEventBus();
  const broker = announceBroker(events);
  const editUnlocks: string[] = [];
  const dispose = registerCodeModeReadGuard(events, {
    isLensEnabled: () => options.lensEnabled ?? true,
    getFlag: (name) => flags.get(name),
    dbg: () => undefined,
    runtime,
    cacheManager: new CacheManager(),
    ensureLSPConfigInitialized: () => Promise.resolve(),
    updateLspStatus: () => undefined,
    resetLSPService: () => undefined,
    noteEditBlocked: (toolName, input) => {
      editUnlocks.push(`${toolName}:${JSON.stringify(input)}`);
    },
  });
  const nested = (
    toolName: string,
    input: LspBoundaryValue,
    execute: () => Promise<LspBoundaryValue> = () => Promise.resolve(null),
  ) => runNested(broker, { toolName, input, cwd }, execute);
  const cell: CellHarness = {
    cwd,
    editUnlocks,
    async existing(name) {
      await writeFile(join(cwd, name), ORIGINAL);
      await utimes(join(cwd, name), PAST, PAST);
    },
    content: (name) => readFile(join(cwd, name), "utf8"),
    read: (name, window) => nested("read", { path: name, ...window }),
    patch: (files) =>
      nested("apply_patch", patchText(files), () => applySimulatedPatch(cwd, files)),
    nested: (toolName, input) => nested(toolName, input),
  };
  try {
    assert.equal(broker.preflights.length, 1, "the read guard registers one preflight");
    await body(cell);
  } finally {
    dispose();
    await rm(cwd, { recursive: true, force: true });
  }
}

function blockedReason(outcome: NestedOutcome): string {
  assert.ok("blocked" in outcome, "expected the nested call to be blocked");
  return outcome.blocked;
}

test("an unread file cannot be patched from a code-mode cell", async () => {
  await withCell({}, async (cell) => {
    await cell.existing("a.ts");
    const reason = blockedReason(await cell.patch({ update: { "a.ts": "changed\n" } }));
    assert.match(reason, /RETRYABLE — Edit without read/);
    assert.match(reason, /a\.ts/);
    assert.equal(await cell.content("a.ts"), ORIGINAL);
    assert.deepEqual(cell.editUnlocks, [
      `edit:${JSON.stringify({ path: join(cell.cwd, "a.ts") })}`,
    ]);
  });
});

test("a nested read lets the same cell patch the file", async () => {
  await withCell({}, async (cell) => {
    await cell.existing("a.ts");
    blockedReason(await cell.patch({ update: { "a.ts": "changed\n" } }));
    assert.deepEqual(await cell.read("a.ts"), { ran: true });
    assert.deepEqual(await cell.patch({ update: { "a.ts": "changed\n" } }), { ran: true });
    assert.equal(await cell.content("a.ts"), "changed\n");
  });
});

test("lenient patch forms the apply_patch binary accepts are still guarded", async () => {
  await withCell({}, async (cell) => {
    await cell.existing("a.ts");
    const hunk = ["@@", `-${ORIGINAL.trimEnd()}`, "+changed"];
    const variants = [
      ["<<'EOF'", "*** Begin Patch", "*** Update File: a.ts", ...hunk, "*** End Patch", "EOF"],
      ["*** Begin Patch", "  *** Update File: a.ts", ...hunk, "*** End Patch"],
      ["*** Begin Patch", "*** Update File: a.ts", ...hunk, "  *** End Patch  "],
      [
        "*** Begin Patch",
        "*** Add File: b.ts",
        "+x",
        "   *** Update File: a.ts",
        ...hunk,
        "*** End Patch",
      ],
    ];
    for (const lines of variants) {
      assert.match(
        blockedReason(await cell.nested("apply_patch", lines.join("\n"))),
        /RETRYABLE — Edit without read/,
      );
    }
  });
});

test("a patched file can be patched again in the same cell after the edit grace expires", async () => {
  await withCell({}, async (cell) => {
    await cell.existing("a.ts");
    await cell.read("a.ts");
    assert.deepEqual(await cell.patch({ update: { "a.ts": "first\n" } }), { ran: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(await cell.patch({ update: { "a.ts": "second\n" } }), { ran: true });
    assert.equal(await cell.content("a.ts"), "second\n");
  });
});

test("a file changed on disk after the nested read cannot be patched", async () => {
  await withCell({}, async (cell) => {
    await cell.existing("a.ts");
    await cell.read("a.ts");
    await writeFile(join(cell.cwd, "a.ts"), "export const value = 2;\n");
    const reason = blockedReason(await cell.patch({ update: { "a.ts": "changed\n" } }));
    assert.match(reason, /RETRYABLE — File modified since read/);
    assert.equal(await cell.content("a.ts"), "export const value = 2;\n");
  });
});

test("Add File creates a new path while unread existing files stay guarded", async () => {
  await withCell({}, async (cell) => {
    await cell.existing("a.ts");
    blockedReason(await cell.patch({ update: { "a.ts": "changed\n" } }));
    assert.deepEqual(await cell.patch({ add: { "fresh.ts": "new\n" } }), { ran: true });
    assert.equal(await cell.content("fresh.ts"), "new\n");
  });
});

test("Add File over an existing unread file is blocked and leaves it unchanged", async () => {
  await withCell({}, async (cell) => {
    await cell.existing("a.ts");
    const reason = blockedReason(await cell.patch({ add: { "a.ts": "overwritten\n" } }));
    assert.match(reason, /RETRYABLE — Edit without read/);
    assert.equal(await cell.content("a.ts"), ORIGINAL);
  });
});

test("a patch touching one unread file is blocked as a whole and writes nothing", async () => {
  await withCell({}, async (cell) => {
    await cell.existing("read.ts");
    await cell.existing("unread.ts");
    await cell.read("read.ts");
    const reason = blockedReason(
      await cell.patch({ update: { "read.ts": "changed\n", "unread.ts": "changed\n" } }),
    );
    assert.match(reason, /unread\.ts/);
    assert.equal(await cell.content("read.ts"), ORIGINAL);
    assert.equal(await cell.content("unread.ts"), ORIGINAL);
  });
});

test("nested edit and write follow the native edit and write decisions", async () => {
  await withCell({}, async (cell) => {
    await cell.existing("a.ts");
    await cell.existing("b.ts");
    const edit = { path: "a.ts", edits: [{ oldText: "value = 1", newText: "value = 3" }] };
    assert.match(blockedReason(await cell.nested("edit", edit)), /Edit without read/);
    await cell.read("a.ts");
    assert.deepEqual(await cell.nested("edit", edit), { ran: true });
    assert.deepEqual(await cell.nested("write", { path: "b.ts", content: "x\n" }), { ran: true });
  });
});

test("a disabled read guard or lens never blocks nested calls", async () => {
  const unreadPatch = async (cell: CellHarness) => {
    await cell.existing("a.ts");
    return cell.patch({ update: { "a.ts": "changed\n" } });
  };
  await withCell({}, async (cell) => {
    blockedReason(await unreadPatch(cell));
  });
  await withCell({ flags: { "no-read-guard": true } }, async (cell) => {
    assert.deepEqual(await unreadPatch(cell), { ran: true });
  });
  await withCell({ lensEnabled: false }, async (cell) => {
    assert.deepEqual(await unreadPatch(cell), { ran: true });
  });
});
