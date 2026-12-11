import { jsonObjectOf, parseJsonValue } from "@choco-pi/shared/json";
import { isRuntimeRecord } from "../profile/extensions/lib/runtime-values.ts";
import type { RuntimeValue } from "../profile/extensions/lib/runtime-values.ts";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInChildSessionContext } from "../packages/choco-pi-subagents/src/child-context.ts";
import type {
  ExtensionCommandContext,
  ExtensionContext,
  ExtensionUIContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
  FixtureModelRegistry,
  loadFixtureExtension,
  makeExtensionCommandContext,
  makeExtensionUIContext,
  makeReadonlySessionManager,
  makeTui,
  plainEditorTheme,
  testKeybindings,
} from "./helpers/host-fixtures.ts";
import { globalPropertyValue, ownPropertyValue } from "./helpers/runtime-load.ts";
import { closeOpenDialogs } from "../profile/extensions/lib/status-commands/host-state.ts";
import type { Api, Model } from "@earendil-works/pi-ai";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import {
  appendFastModeToEditorMetadata,
  appendFocusedModelToEditorMetadata,
  default as modelControls,
  installFastModeEditorWhenReady,
  isEffectiveFastModeEnabled,
  restoreFastMode,
  wrapFastModeEditorFactory,
  type DaybreakEditorState,
} from "../profile/extensions/model-controls.ts";

type EditorFactory = NonNullable<Parameters<ExtensionContext["ui"]["setEditorComponent"]>[0]>;

function editorFactory(render: () => string[]): EditorFactory {
  return () => ({
    render,
    invalidate: () => undefined,
    handleInput: () => undefined,
    getText: () => "",
    setText: () => undefined,
  });
}

test("OpenAI overrides and added models keep stock authentication and transport", async () => {
  const models = jsonObjectOf(parseJsonValue(await readFile("profile/models.json", "utf8")));
  const providers = jsonObjectOf(models?.providers);
  assert.ok(providers);
  const openai = jsonObjectOf(providers.openai);
  assert.ok(openai);
  assert.deepEqual(Object.keys(openai), ["modelOverrides", "models"]);
  const modelOverrides = jsonObjectOf(openai.modelOverrides);
  assert.ok(modelOverrides);
  for (const entry of Object.values(modelOverrides)) {
    const override = jsonObjectOf(entry);
    assert.ok(override);
    assert.deepEqual(Object.keys(override), ["contextWindow"]);
  }
  assert.ok(Array.isArray(openai.models));
  for (const entry of openai.models) {
    const model = jsonObjectOf(entry);
    assert.ok(model);
    for (const key of ["apiKey", "baseUrl", "headers", "authHeader", "oauth"]) {
      assert.equal(Object.hasOwn(model, key), false, key);
    }
    assert.equal(model.api, "openai-responses");
  }
  assert.ok(jsonObjectOf(providers["openai-codex"]), "legacy provider stays opt-in");
});

function customEntry(customType: string, data: RuntimeValue): SessionEntry {
  return {
    type: "custom",
    id: `${customType}-entry`,
    parentId: null,
    timestamp: "2026-01-01T00:00:00.000Z",
    customType,
    data,
  };
}

class SignInRegistry extends FixtureModelRegistry {
  readonly #oauth: boolean;

  constructor(oauth: boolean) {
    super([]);
    this.#oauth = oauth;
  }

  override isUsingOAuth(): boolean {
    return this.#oauth;
  }
}

interface ControlsSessionOptions {
  id: string;
  entries?: SessionEntry[];
  oauth?: boolean;
  model?: Model<Api>;
  ui?: Partial<ExtensionUIContext>;
  onAppend?: () => void;
}

async function controlsSession(options: ControlsSessionOptions) {
  const notices: string[] = [];
  const ctx = makeExtensionCommandContext({
    mode: "rpc",
    model: options.model ?? model("openai"),
    sessionManager: makeReadonlySessionManager({
      getBranch: () => options.entries ?? [],
      getSessionId: () => options.id,
    }),
    modelRegistry: new SignInRegistry(options.oauth ?? false),
    ui: makeExtensionUIContext({
      notify: (message) => {
        notices.push(message);
      },
      setStatus: () => undefined,
      ...options.ui,
    }),
  });
  const fixture = await loadFixtureExtension(modelControls, {
    appendEntry: () => {
      options.onAppend?.();
    },
  });
  const send = async (event: string, payload: RuntimeValue, context: ExtensionContext = ctx) => {
    const [result] = await fixture.emit(event, payload, context);
    return result;
  };
  const fast = fixture.command("fast");
  return {
    notices,
    ctx,
    send,
    start: () => send("session_start", {}),
    stop: () => send("session_shutdown", {}),
    toggle: (action: string, context: ExtensionCommandContext = ctx) =>
      fast.handler(action, context),
    request: (provider: "openai" | "openai-codex" | "synthetic" = "openai") =>
      send(
        "before_provider_request",
        { payload: { model: "test", service_tier: "auto" } },
        { ...ctx, model: model(provider) },
      ),
  };
}

function fastModeSession(id: string, enabled?: boolean, oauth = false) {
  const entries = enabled === undefined ? [] : [customEntry("choco-pi-fast-mode", { enabled })];
  return controlsSession({ id, entries, oauth });
}

test("sessions keep independent explicit preferences and emit standard when off", async () => {
  const root = await fastModeSession("fast-root", true);
  const child = await runInChildSessionContext(() => fastModeSession("fast-child", false));
  await root.start();
  await child.start();
  try {
    const priority = { model: "test", service_tier: "priority" };
    const standard = { model: "test" };
    assert.deepEqual(await root.request(), priority);
    assert.deepEqual(await child.request(), standard);
    assert.deepEqual(await child.request("openai"), standard);
    assert.deepEqual(await root.request("openai-codex"), priority);
    assert.deepEqual(await child.request("openai-codex"), standard);
    assert.equal(await child.request("synthetic"), undefined);
    await root.toggle("off");
    assert.deepEqual(await root.request(), standard);
    assert.deepEqual(await child.request(), standard);
    await child.toggle("on");
    assert.deepEqual(await child.request(), priority);
    assert.deepEqual(await root.request(), standard);
  } finally {
    await child.stop();
    await root.stop();
  }
});

test("openai sign-in sends no service_tier and /fast names the reason; codex keeps priority", async () => {
  const session = await fastModeSession("fast-sign-in", true, true);
  await session.start();
  try {
    assert.deepEqual(await session.request(), { model: "test" });
    assert.deepEqual(await session.request("openai-codex"), {
      model: "test",
      service_tier: "priority",
    });
    await session.toggle("status");
    assert.equal(
      session.notices.at(-1),
      "Fast mode: on (saved; accepted but not honored by api.openai.com subscription sign-in)",
    );
  } finally {
    await session.stop();
  }
  const keyed = await fastModeSession("fast-api-key", true, false);
  await keyed.start();
  try {
    assert.deepEqual(await keyed.request(), { model: "test", service_tier: "priority" });
  } finally {
    await keyed.stop();
  }
});

type FixtureProvider = "openai" | "openai-codex" | "synthetic";

const FIXTURE_BASE_URLS = {
  openai: "https://api.openai.com/v1",
  "openai-codex": "https://chatgpt.com/backend-api/codex",
  synthetic: "https://example.com",
} satisfies Record<FixtureProvider, string>;

function model(provider: FixtureProvider): Model<Api> {
  return {
    id: "gpt-5.6-sol",
    name: "GPT-5.6 Sol",
    provider,
    api: provider === "openai-codex" ? "openai-codex-responses" : "openai-responses",
    baseUrl: FIXTURE_BASE_URLS[provider],
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 100_000,
  };
}

test("xAI grok-4.7 Fast swaps the request model, reprices confirmed turns, and names other models", async () => {
  const session = await fastModeSession("fast-xai", true);
  await session.start();
  const grok = (id: string): Model<Api> => ({
    ...model("synthetic"),
    id,
    provider: "xai",
    baseUrl: "https://api.x.ai/v1",
  });
  const request = (id: string) =>
    session.send(
      "before_provider_request",
      { payload: { model: id, input: [] } },
      { ...session.ctx, model: grok(id) },
    );
  try {
    assert.deepEqual(await request("grok-4.7"), { model: "grok-4.7-build-fast", input: [] });
    assert.equal(await request("grok-4.5"), undefined);
    await session.toggle("off");
    assert.equal(await request("grok-4.7"), undefined);
    await session.toggle("on");

    await session.send(
      "provider_stream_event",
      {
        provider: "xai",
        data: {
          type: "response.completed",
          response: { id: "resp", model: "grok-4.7-build-fast" },
        },
      },
      session.ctx,
    );
    const cost = { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0, total: 3.5 };
    const result = await session.send(
      "message_end",
      {
        message: {
          role: "assistant",
          provider: "xai",
          model: "grok-4.7",
          responseId: "resp",
          usage: { cost },
        },
      },
      session.ctx,
    );
    assert.ok(isRuntimeRecord(result) && isRuntimeRecord(result.message));
    assert.equal(result.message.responseModel, "grok-4.7-build-fast");
    assert.ok(isRuntimeRecord(result.message.usage));
    assert.deepEqual(result.message.usage.cost, {
      input: 2,
      output: 4,
      cacheRead: 1,
      cacheWrite: 0,
      total: 7,
    });

    session.ctx.model = grok("grok-4.5");
    await session.toggle("status");
    assert.equal(
      session.notices.at(-1),
      "Fast mode: on (saved; xAI Fast exists only for grok-4.7)",
    );
  } finally {
    await session.stop();
  }
});

test("Synthetic Fast prefixes requests on api.synthetic.new, skips infinite:, and shows editor badge", async () => {
  const session = await fastModeSession("fast-synthetic", true);
  await session.start();
  const syn = (id: string, baseUrl = "https://api.synthetic.new/openai/v1"): Model<Api> => ({
    ...model("synthetic"),
    id,
    api: "openai-completions",
    baseUrl,
  });
  const request = (id: string, baseUrl?: string) =>
    session.send(
      "before_provider_request",
      { payload: { model: id, messages: [] } },
      { ...session.ctx, model: syn(id, baseUrl) },
    );
  try {
    assert.deepEqual(await request("hf:moonshotai/Kimi-K3.1-Pro"), {
      model: "fast:hf:moonshotai/Kimi-K3.1-Pro",
      messages: [],
    });
    assert.deepEqual(await request("syn:large:text"), {
      model: "fast:syn:large:text",
      messages: [],
    });
    assert.equal(await request("infinite:small:vision"), undefined);
    assert.equal(await request("syn:large:text", "https://proxy.example/openai/v1"), undefined);

    session.ctx.model = syn("infinite:small:vision");
    await session.toggle("status");
    assert.equal(
      session.notices.at(-1),
      "Fast mode: on (saved; Synthetic Fast is mutually exclusive with infinite: models)",
    );

    const lines = ["─".repeat(80), "", " syn:large:text  Synthetic  high", "─".repeat(80)];
    const decorated = appendFastModeToEditorMetadata(lines, 80, syn("syn:large:text"), true);
    assert.match(decorated[2] ?? "", /fast  $/);
    const infiniteDecorated = appendFastModeToEditorMetadata(
      ["─".repeat(80), "", " infinite:small:vision  Synthetic  high", "─".repeat(80)],
      80,
      syn("infinite:small:vision"),
      true,
    );
    assert.doesNotMatch(infiniteDecorated[2] ?? "", /fast/);
  } finally {
    await session.stop();
  }
});

test("OpenAI Codex editor metadata shows only fast with a two-column right margin", () => {
  const lines = ["─".repeat(80), "", " gpt-5.6-sol  OpenAI  high", "─".repeat(80)];
  const decorated = appendFastModeToEditorMetadata(lines, 80, model("openai-codex"), true);

  assert.match(
    stripTerminalSequences(decorated[2] ?? ""),
    /^ gpt-5\.6-sol  OpenAI  high +fast {2}$/,
  );
  assert.equal(visibleWidth(decorated[2] ?? ""), 80);
  assert.ok(decorated.every((line) => visibleWidth(line) <= 80));
});

test("wrapped editor updates fast mode and preserves Zentui ownership", () => {
  let enabled = false;
  const owner = Symbol("zentui-owner");
  const ownerKey = Symbol.for("pi-zentui.editor-owner");
  const baseFactory = Object.assign(
    editorFactory(() => [" gpt-5.6-sol  OpenAI  high"]),
    { [ownerKey]: owner },
  );
  const wrapped = wrapFastModeEditorFactory(baseFactory, {
    getModel: () => model("openai-codex"),
    isEnabled: () => enabled,
    style: (text) => text,
  });
  const editor = wrapped(makeTui(), plainEditorTheme(), testKeybindings());

  assert.equal(stripTerminalSequences(editor.render(80)[0] ?? ""), " gpt-5.6-sol  OpenAI  high");
  enabled = true;
  assert.match(
    stripTerminalSequences(editor.render(80)[0] ?? ""),
    /^ gpt-5\.6-sol  OpenAI  high +fast {2}$/,
  );
  assert.equal(ownPropertyValue(wrapped, ownerKey), owner);
});

test("editor installation waits until Zentui owns the factory", () => {
  const zentuiKey = Symbol.for("pi-zentui.editor-factory");
  const plainFactory = editorFactory(() => []);
  const zentuiFactory = Object.assign(plainFactory.bind(undefined), { [zentuiKey]: true });
  let currentFactory = plainFactory;
  const scheduled: Array<() => void> = [];
  installFastModeEditorWhenReady(
    {
      getEditorComponent: () => currentFactory,
      setEditorComponent: (factory) => {
        currentFactory = factory;
      },
    },
    {
      getModel: () => model("openai-codex"),
      isEnabled: () => false,
      style: (text) => text,
    },
    () => true,
    {
      schedule: (callback) => scheduled.push(callback),
    },
  );

  scheduled.shift()?.();
  assert.equal(currentFactory, plainFactory);
  currentFactory = zentuiFactory;
  scheduled.shift()?.();
  assert.notEqual(currentFactory, zentuiFactory);
  assert.equal(ownPropertyValue(currentFactory, zentuiKey), true);
});

test("Fast mode state restores from the latest session entry", () => {
  const entries = [
    customEntry("choco-pi-fast-mode", { enabled: true }),
    customEntry("other", { enabled: true }),
    customEntry("choco-pi-fast-mode", { enabled: false }),
  ];
  assert.equal(restoreFastMode(entries), false);
});

test("effective Fast mode is the session preference, not a process-global override", () => {
  const symbol = Symbol.for("choco-pi.codex-fast-mode");
  const previous = globalPropertyValue(symbol);
  try {
    Reflect.deleteProperty(globalThis, symbol);
    assert.equal(isEffectiveFastModeEnabled(false), false);
    assert.equal(isEffectiveFastModeEnabled(true), true);

    Reflect.set(globalThis, symbol, { enabled: true });
    assert.equal(isEffectiveFastModeEnabled(false), false);

    Reflect.set(globalThis, symbol, { enabled: false });
    assert.equal(isEffectiveFastModeEnabled(true), true);

    Reflect.set(globalThis, symbol, { enabled: "invalid" });
    assert.equal(isEffectiveFastModeEnabled(false), false);
  } finally {
    if (previous === undefined) Reflect.deleteProperty(globalThis, symbol);
    else Reflect.set(globalThis, symbol, previous);
  }
});

test("legacy process-global Codex state cannot seed a new session", async () => {
  const symbol = Symbol.for("choco-pi.codex-fast-mode");
  const previous = globalPropertyValue(symbol);
  try {
    Reflect.set(globalThis, symbol, { enabled: true });
    const session = await controlsSession({ id: "default-session", model: model("openai-codex") });
    await session.start();
    await session.toggle("status");
    await session.toggle("off");
    await session.toggle("status");
    assert.deepEqual(session.notices, ["Fast mode: off", "Fast mode: off", "Fast mode: off"]);
    await session.stop();
  } finally {
    if (previous === undefined) Reflect.deleteProperty(globalThis, symbol);
    else Reflect.set(globalThis, symbol, previous);
  }
});

test("unsupported-provider editor metadata is unchanged", () => {
  const lines = [" synthetic-model  Synthetic  high"];
  assert.deepEqual(appendFastModeToEditorMetadata(lines, 80, model("synthetic"), true), lines);
});

test("focused editor metadata follows the child model and active support state", () => {
  const parent = { ...model("synthetic"), id: "parent", name: "Parent", provider: "anthropic" };
  const lines = [" parent  Anthropic  high"];
  const child = {
    focused: true as const,
    modelId: "gpt-child",
    modelName: "GPT Child",
    provider: "openai-codex",
    supported: true,
    active: true,
  };
  const focused = appendFocusedModelToEditorMetadata(lines, 80, parent, false, child);
  assert.match(
    stripTerminalSequences(focused[0] ?? ""),
    /^ gpt-child  openai-codex  high +fast {2}$/,
  );

  assert.deepEqual(
    appendFocusedModelToEditorMetadata(lines, 80, parent, true, { ...child, active: false }),
    [" gpt-child  openai-codex  high"],
  );
  assert.deepEqual(
    appendFocusedModelToEditorMetadata(lines, 80, parent, true, {
      ...child,
      modelId: "claude-child",
      provider: "anthropic",
      supported: false,
      active: false,
    }),
    [" claude-child  anthropic  high"],
  );
  assert.deepEqual(
    appendFocusedModelToEditorMetadata(lines, 80, parent, true, {
      focused: true,
      supported: false,
      active: false,
    }),
    lines,
    "missing focused state must not fall back to the root badge",
  );
  assert.match(
    stripTerminalSequences(
      appendFocusedModelToEditorMetadata(
        [" parent  OpenAI  high"],
        80,
        { ...model("openai-codex"), id: "parent" },
        true,
        undefined,
      )[0] ?? "",
    ),
    /fast {2}$/,
    "unfocused rendering restores root state",
  );
});

test("fast toggles rerender without appending a scrollback status row", async () => {
  let entries = 0;
  let renders = 0;
  const session = await controlsSession({
    id: "render-session",
    model: model("openai-codex"),
    onAppend: () => {
      entries++;
    },
    ui: {
      setStatus: (_key, value) => {
        assert.equal(value, undefined);
        renders++;
      },
    },
  });
  await session.start();
  await session.toggle("on", { ...session.ctx, mode: "tui" });

  assert.equal(entries, 1);
  assert.deepEqual(session.notices, []);
  assert.equal(renders, 1);

  await session.toggle("off");
  assert.equal(entries, 2);
  assert.deepEqual(session.notices, ["Fast mode: off"]);
  assert.equal(renders, 2);
  await session.stop();
});

test("root Daybreak editor badge shows grants and names each denial", () => {
  const lines = ["─".repeat(80), " gpt-5.6-sol  OpenAI  high"];
  const codex = model("openai-codex");
  const render = (daybreak: DaybreakEditorState | undefined, fast = false) =>
    stripTerminalSequences(
      appendFastModeToEditorMetadata(lines, 80, codex, fast, undefined, daybreak)[1] ?? "",
    );
  assert.match(render({ requested: true, outcome: "pending" }), /high +daybreak pending {2}$/);
  assert.match(render({ requested: true, outcome: "off" }), /high +daybreak pending {2}$/);
  assert.match(render({ requested: true, outcome: "blue" }), /high +daybreak {2}$/);
  assert.match(render({ requested: true, outcome: "red" }), /high +daybreak {2}$/);
  assert.match(render({ requested: true, outcome: "not-granted" }), /daybreak not granted {2}$/);
  assert.match(
    render({ requested: true, outcome: "model-not-supported" }),
    /daybreak unavailable {2}$/,
  );
  assert.match(
    render({ requested: true, outcome: "lookup-failed" }),
    /daybreak lookup failed {2}$/,
  );
  assert.match(
    render({ requested: true, outcome: "auth-not-eligible" }),
    /daybreak auth ineligible {2}$/,
  );
  assert.match(
    render({ requested: true, outcome: "security-key-required" }),
    /daybreak needs security key {2}$/,
  );
  assert.equal(render({ requested: false, outcome: "off" }), " gpt-5.6-sol  OpenAI  high");
  assert.equal(render(undefined), " gpt-5.6-sol  OpenAI  high");
  assert.match(
    render({ requested: true, outcome: "blue" }, true),
    /high +fast {2}daybreak {2}$/,
    "Fast and Daybreak share one metadata row",
  );
  for (const ineligible of [
    model("synthetic"),
    { ...codex, api: "openai-responses" },
    { ...codex, baseUrl: "https://proxy.example.test" },
  ]) {
    const decorated = appendFastModeToEditorMetadata(lines, 80, ineligible, true, undefined, {
      requested: true,
      outcome: "blue",
    });
    assert.doesNotMatch(stripTerminalSequences(decorated[1] ?? ""), /daybreak/);
  }
});

test("Daybreak badge fits narrow rows and appears once on the last metadata match", () => {
  const lines = [" gpt-5.6-sol  first", " gpt-5.6-sol  OpenAI  high  extra metadata that is long"];
  const decorated = appendFastModeToEditorMetadata(
    lines,
    40,
    model("openai-codex"),
    true,
    undefined,
    { requested: true, outcome: "not-granted" },
  );
  assert.equal(decorated[0], lines[0]);
  const plain = stripTerminalSequences(decorated[1] ?? "");
  assert.match(plain, /fast {2}daybreak not granted {2}$/);
  assert.equal(plain.match(/daybreak/g)?.length, 1);
  assert.ok(decorated.every((line) => visibleWidth(line) <= 40));
  assert.deepEqual(
    appendFastModeToEditorMetadata([" other"], 40, model("openai-codex"), true, undefined, {
      requested: true,
      outcome: "blue",
    }),
    [" other"],
    "no matching metadata row leaves lines unchanged",
  );
});

test("focused child Daybreak state supersedes the root outcome", () => {
  const parent = { ...model("openai-codex"), id: "parent", name: "Parent" };
  const lines = [" parent  OpenAI  high"];
  const child = {
    focused: true as const,
    modelId: "gpt-child",
    modelName: "GPT Child",
    provider: "openai-codex",
    api: "openai-codex-responses",
    baseUrl: "https://chatgpt.com/backend-api",
    supported: false,
    active: false,
  };
  const rootBlue: DaybreakEditorState = { requested: true, outcome: "blue" };
  const render = (focused: Parameters<typeof appendFocusedModelToEditorMetadata>[4]) =>
    stripTerminalSequences(
      appendFocusedModelToEditorMetadata(
        lines,
        80,
        parent,
        false,
        focused,
        undefined,
        rootBlue,
      )[0] ?? "",
    );
  assert.match(render(undefined), /daybreak {2}$/, "unfocused shows the root grant");
  assert.equal(render(child), " gpt-child  OpenAI  high", "child without state shows none");
  assert.match(
    render({ ...child, daybreak: { requested: true, outcome: "auth-not-eligible" } }),
    /daybreak auth ineligible {2}$/,
  );
  assert.match(
    render({ ...child, daybreak: { requested: true, outcome: "red" } }),
    /daybreak {2}$/,
  );
  assert.equal(
    render({ ...child, daybreak: { requested: false, outcome: "off" } }),
    " gpt-child  OpenAI  high",
  );
});

test("wrapped editor reads the focused runtime Daybreak projection", () => {
  const key = Symbol.for("choco-pi.subagents.focused-agent-runtime");
  type Projection = {
    modelId: string;
    provider: string;
    api: string;
    baseUrl: string;
    daybreakRequested?: boolean;
    daybreakOutcome: string;
  };
  const host: typeof globalThis & {
    [key: symbol]: { current(): Projection | undefined } | undefined;
  } = globalThis;
  const baseFactory = editorFactory(() => [" parent  OpenAI  high"]);
  const factory = wrapFastModeEditorFactory(baseFactory, {
    getModel: () => ({ ...model("openai-codex"), id: "parent", name: "Parent" }),
    isEnabled: () => false,
    style: (text) => text,
    getDaybreak: () => ({ requested: true, outcome: "blue" }),
  });
  const editor = factory(makeTui(), plainEditorTheme(), testKeybindings());
  const projection: Projection = {
    modelId: "gpt-child",
    provider: "openai-codex",
    api: "openai-codex-responses",
    baseUrl: "https://chatgpt.com/backend-api",
    daybreakRequested: true,
    daybreakOutcome: "bogus",
  };
  host[key] = { current: () => projection };
  try {
    assert.match(
      stripTerminalSequences(editor.render(80)[0] ?? ""),
      /daybreak pending {2}$/,
      "an unknown child outcome never implies a grant",
    );
    projection.daybreakOutcome = "red";
    assert.match(stripTerminalSequences(editor.render(80)[0] ?? ""), /daybreak {2}$/);
    projection.api = "anthropic-messages";
    projection.provider = "anthropic";
    projection.baseUrl = "https://api.anthropic.com";
    assert.doesNotMatch(stripTerminalSequences(editor.render(80)[0] ?? ""), /daybreak/);
    delete projection.daybreakRequested;
    assert.doesNotMatch(stripTerminalSequences(editor.render(80)[0] ?? ""), /daybreak/);
  } finally {
    delete host[key];
  }
  assert.match(stripTerminalSequences(editor.render(80)[0] ?? ""), /daybreak {2}$/);
});

test("/effort fallback picker stays registered with the dialog token until it resolves", async () => {
  const fixture = await loadFixtureExtension(modelControls, { getThinkingLevel: () => "low" });
  let closed = false;
  let selected = false;
  const ui = makeExtensionUIContext({
    select: () => {
      assert.equal(closed, false, "select ran after closeOpenDialogs");
      selected = true;
      return Promise.resolve(undefined);
    },
  });
  const ctx = makeExtensionCommandContext({
    model: { ...model("openai"), reasoning: true },
    ui,
  });
  Object.defineProperty(ctx, "mode", {
    get() {
      queueMicrotask(() => {
        queueMicrotask(() => {
          closed = true;
          closeOpenDialogs();
        });
      });
      return "print";
    },
  });
  await fixture.command("effort").handler("", ctx);
  assert.equal(selected, true);
});
