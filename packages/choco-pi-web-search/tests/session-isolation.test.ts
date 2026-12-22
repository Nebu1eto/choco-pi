import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import assert from "node:assert/strict";
import { access, chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { compile, nullable, opt, str } from "@earendil-works/pi-schema";
import {
  DefaultResourceLoader,
  ExtensionRunner,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  initTheme,
  type AgentToolResult,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { getSearchScope, registerSearchAdapter } from "../index.ts";
import { isStringValue } from "../value-guards.ts";
import { openObject } from "./test-support.ts";

const root = await mkdtemp(join(tmpdir(), "choco-pi-session-isolation-"));
const agentDir = join(root, "agent");
const binDir = join(root, "bin");
const clonePath = join(root, "clones");
const slowCloneStarted = join(root, "slow-clone-started");
const originalFetch = globalThis.fetch;
const originalConsoleError = console.error;
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PATH = binDir;
process.env.SLOW_CLONE_STARTED = slowCloneStarted;
process.env.HTTPS_PROXY = "http://fixture-proxy.test:8080";
process.env.NO_PROXY = "";
process.env.no_proxy = "";
console.error = () => undefined;
await mkdir(agentDir, { recursive: true });
await mkdir(binDir, { recursive: true });
await writeFile(
  join(agentDir, "settings.json"),
  JSON.stringify({
    chocoPi: {
      webSearch: {
        priority: ["brave"],
        ssrf: { trustEnvProxy: true },
        githubClone: { clonePath },
      },
    },
  }),
);
await writeFile(
  join(binDir, "gh"),
  [
    "#!/bin/sh",
    'case "$1" in',
    "  --version) exit 0;;",
    '  repo) case "$3" in */broken) exit 1;; esac; /bin/mkdir -p "$4"; echo fixture > "$4/README.md";',
    '    case "$3" in */slow) echo started > "$SLOW_CLONE_STARTED"; exec /bin/sleep 20;; esac; exit 0;;',
    "esac",
    "exit 1",
    "",
  ].join("\n"),
);
await chmod(join(binDir, "gh"), 0o755);

const { default: unifiedWebSearch } = await import("../extension.ts");
const { sessionScope } = await import("../session-scope.ts");
initTheme("dark", false);

after(async () => {
  globalThis.fetch = originalFetch;
  console.error = originalConsoleError;
  await rm(root, { recursive: true, force: true });
});

const PAGE_URL = "https://pages.test/article";
const isSearchDetails = compile(
  openObject({ searchId: opt(str()), fetchId: opt(nullable(str())) }),
).check;

interface SearchGate {
  started: PromiseWithResolvers<void>;
  released: PromiseWithResolvers<void>;
}

let searchGate: SearchGate | undefined;

const fixtureAdapter: ExtensionFactory = (pi) => {
  registerSearchAdapter(getSearchScope(pi.events), {
    id: "fixture.brave",
    family: "brave",
    transport: "brave-api",
    billing: "api",
    capabilities: { actions: ["search"], constraints: { includeContent: true } },
    availability: () => ({ status: "available", transport: "brave-api", billing: "api" }),
    execute: async (request) => {
      searchGate?.started.resolve();
      await searchGate?.released.promise;
      return {
        answer: "Answer for " + (request.query ?? ""),
        results: [{ title: "Page", url: PAGE_URL, snippet: "snippet" }],
      };
    },
  });
};

class SessionHost {
  readonly messages: string[] = [];
  readonly widgets: string[][] = [];
  readonly updates: string[] = [];
  readonly appended: string[] = [];
  readonly runner: ExtensionRunner;

  constructor(runner: ExtensionRunner, manager: SessionManager) {
    this.runner = runner;
    runner.bindCore(
      {
        sendMessage: (message) => {
          if (isStringValue(message.content)) this.messages.push(message.content);
        },
        sendUserMessage: () => undefined,
        appendEntry: (customType: string, data?: RuntimeValue) => {
          this.appended.push(customType);
          return manager.appendCustomEntry(customType, data);
        },
        appendUsage: () => undefined,
        setSessionName: () => undefined,
        getSessionName: () => undefined,
        setLabel: () => undefined,
        getActiveTools: () => [],
        getAllTools: () => [],
        getSettings: () => ({}),
        setActiveTools: () => undefined,
        refreshTools: () => undefined,
        getCommands: () => [],
        setModel: () => Promise.resolve(true),
        getThinkingLevel: () => "medium",
        setThinkingLevel: () => undefined,
      },
      {
        getModel: () => undefined,
        getScopedModels: () => [],
        isIdle: () => true,
        isProjectTrusted: () => true,
        getSignal: () => undefined,
        abort: () => undefined,
        hasPendingMessages: () => false,
        shutdown: () => undefined,
        getContextUsage: () => undefined,
        compact: () => undefined,
        getSystemPrompt: () => "fixture",
      },
    );
    runner.setUIContext({
      ...runner.getUIContext(),
      setWidget: (_key, content) => {
        if (Array.isArray(content)) this.widgets.push(content);
      },
    });
  }

  async start(): Promise<void> {
    await this.runner.emit({ type: "session_start", reason: "startup" });
  }

  async shutdown(): Promise<void> {
    await this.runner.emit({ type: "session_shutdown", reason: "quit" });
  }

  async navigate(): Promise<void> {
    await this.runner.emit({ type: "session_tree", newLeafId: null, oldLeafId: null });
  }

  run(name: string, params: Record<string, RuntimeValue>): Promise<AgentToolResult<unknown>> {
    const tool = this.runner.getToolDefinition(name);
    assert.ok(tool, name);
    return tool.execute(
      "call",
      params,
      undefined,
      (update) => {
        this.updates.push(resultText(update));
      },
      this.runner.createToolContext("call", undefined),
    );
  }

  async clone(repo: string): Promise<string> {
    const result = await this.run("fetch_content", { url: "https://github.com/own/" + repo });
    const path = /Repository cloned to: (\S+)/.exec(resultText(result))?.[1];
    assert.ok(path, resultText(result));
    return path;
  }
}

function resultText(result: AgentToolResult<unknown>): string {
  return result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

async function createHost(id: string): Promise<SessionHost> {
  const cwd = join(root, "project");
  await mkdir(cwd, { recursive: true });
  const loader = new DefaultResourceLoader({
    agentDir,
    cwd,
    extensionFactories: [
      { factory: unifiedWebSearch, name: "web-search" },
      { factory: fixtureAdapter, name: "fixture-adapter" },
    ],
    noContextFiles: true,
    noExtensions: true,
    noPromptTemplates: true,
    noSkills: true,
    noThemes: true,
    settingsManager: SettingsManager.inMemory(),
  });
  await loader.reload();
  const loaded = loader.getExtensions();
  assert.deepEqual(loaded.errors, []);
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    modelsStorePath: join(root, "models.json"),
    refreshOnCreate: false,
  });
  const manager = SessionManager.inMemory(cwd, { id });
  const runner = new ExtensionRunner(
    loaded.extensions,
    loaded.runtime,
    cwd,
    manager,
    new ModelRegistry(runtime),
  );
  return new SessionHost(runner, manager);
}

async function toggleActivity(host: SessionHost): Promise<void> {
  for (const shortcut of host.runner.getShortcuts({}).values()) {
    if (shortcut.description === "Toggle web search activity") {
      await shortcut.handler(host.runner.createContext());
      return;
    }
  }
  assert.fail("activity shortcut is registered");
}

function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

async function removedWithin(path: string, waitMs: number): Promise<boolean> {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (!(await exists(path))) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return false;
}

interface PageGate {
  requested: Promise<AbortSignal | null | undefined>;
  release(): void;
}

function gatePageFetch(t: TestContext): PageGate {
  const requested = Promise.withResolvers<AbortSignal | null | undefined>();
  const released = Promise.withResolvers<void>();
  globalThis.fetch = async (_input, init) => {
    requested.resolve(init?.signal);
    await released.promise;
    return new Response("Fetched page body", { headers: { "content-type": "text/plain" } });
  };
  t.after(() => {
    released.resolve();
    globalThis.fetch = originalFetch;
  });
  return {
    requested: requested.promise,
    release: () => {
      released.resolve();
    },
  };
}

async function eventually(check: () => boolean | Promise<boolean>, label: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!(await check())) {
    assert.ok(Date.now() < deadline, label);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("a child session keeps its parent's results, running fetch, clone, and widget", async (t) => {
  const gate = gatePageFetch(t);
  const parent = await createHost("parent-session");
  await parent.start();
  await toggleActivity(parent);
  const clone = await parent.clone("repo");
  const search = await parent.run("web_search", {
    query: "parent query",
    summary: false,
    include_content: true,
  });
  const { details } = search;
  assert.ok(isSearchDetails(details) && details.searchId && details.fetchId);
  const signal = await gate.requested;

  const child = await createHost("child-session");
  await child.start();
  const childSearch = await child.run("web_search", { query: "child query", summary: false });
  assert.ok(isSearchDetails(childSearch.details) && childSearch.details.searchId);
  const foreign = await parent.run("get_search_content", {
    response_id: childSearch.details.searchId,
    query_index: 0,
  });
  await child.shutdown();
  const cloneRemoved = await removedWithin(clone, 200);

  const stored = await parent.run("get_search_content", {
    response_id: details.searchId,
    query_index: 0,
  });
  const observed = {
    storedResult: resultText(stored).includes("Answer for parent query"),
    runningFetch: signal?.aborted === false,
    clone: !cloneRemoved,
    childResultHidden: resultText(foreign).includes("No stored results"),
  };
  assert.deepEqual(observed, {
    storedResult: true,
    runningFetch: true,
    clone: true,
    childResultHidden: true,
  });

  const rendered = parent.widgets.length;
  gate.release();
  await eventually(
    () => parent.messages.some((message) => message.includes("Content fetched for 1/1")),
    "parent background fetch reports its content",
  );
  assert.ok(parent.widgets.length > rendered);
  assert.match(parent.widgets.at(-1)?.join("\n") ?? "", /github\.com\/own\/repo/);
  await parent.shutdown();
});

test("sessions clone one repository into separate directories and clean up only their own", async () => {
  const parent = await createHost("clone-parent");
  const child = await createHost("clone-child");
  await parent.start();
  await child.start();
  const parentClone = await parent.clone("repo");
  const childClone = await child.clone("repo");
  assert.notEqual(parentClone, childClone);
  assert.match(parentClone, /\/clones\/clone-parent\/[0-9a-f]{64}$/);
  assert.match(childClone, /\/clones\/clone-child\/[0-9a-f]{64}$/);

  await child.shutdown();
  assert.equal(await exists(childClone), false);
  assert.equal(await exists(parentClone), true);
  await writeFile(join(clonePath, "keep.txt"), "keep");
  await parent.shutdown();
  assert.deepEqual(await readdir(clonePath), ["keep.txt"]);
});

test("ending a session stops its running clone and leaves nothing behind", async (t) => {
  globalThis.fetch = () => Promise.resolve(new Response("not found", { status: 404 }));
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  const host = await createHost("clone-running");
  await host.start();
  await host.run("fetch_content", { url: "https://github.com/own/broken" });
  await host.shutdown();
  assert.equal(await exists(join(clonePath, "clone-running")), false);
  await host.start();
  const fetched = host.run("fetch_content", { url: "https://github.com/own/slow" });
  await eventually(() => exists(slowCloneStarted), "slow clone starts");
  await host.shutdown();
  assert.equal(await exists(join(clonePath, "clone-running")), false);
  assert.doesNotMatch(resultText(await fetched), /Repository cloned to/);
  assert.equal(await exists(join(clonePath, "clone-running")), false);
});

function gateSearch(t: TestContext): SearchGate {
  const gate: SearchGate = {
    started: Promise.withResolvers(),
    released: Promise.withResolvers(),
  };
  searchGate = gate;
  t.after(() => {
    gate.released.resolve();
    searchGate = undefined;
  });
  return gate;
}

const FOREGROUND_CALLS = [
  { name: "web_search", params: { query: "gated query", summary: false } },
  { name: "source_check", params: { claim: "a gated claim" } },
  { name: "fetch_content", params: { url: PAGE_URL } },
];

for (const { name, params } of FOREGROUND_CALLS) {
  for (const change of ["shutdown", "navigate"] as const) {
    test(`${name} stores and reports nothing after a session ${change}`, async (t) => {
      const pageGate = gatePageFetch(t);
      const gate = gateSearch(t);
      const host = await createHost(`stale-${name}-${change}`);
      await host.start();
      const { results } = sessionScope(host.runner.createContext());
      const call = host.run(name, params);
      await (name === "fetch_content" ? pageGate.requested : gate.started.promise);
      const updates = host.updates.length;
      await host[change]();
      pageGate.release();
      gate.released.resolve();
      const result = await call;
      assert.deepEqual(
        { appended: host.appended, stored: results.entries.size, updates: host.updates.length },
        { appended: [], stored: 0, updates },
      );
      assert.match(resultText(result), /session changed/iu);
      if (change === "navigate") await host.shutdown();
    });
  }
}

test("each session's activity widget lists and evicts only its own entries", async (t) => {
  globalThis.fetch = () =>
    Promise.resolve(new Response("page body", { headers: { "content-type": "text/plain" } }));
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  const parent = await createHost("activity-parent");
  const child = await createHost("activity-child");
  await parent.start();
  await child.start();
  await toggleActivity(parent);
  await toggleActivity(child);
  await parent.run("fetch_content", { url: "https://pages.test/parent" });
  const parentRenders = parent.widgets.length;
  for (let index = 0; index < 11; index += 1) {
    await child.run("fetch_content", { url: `https://pages.test/child-${index}` });
  }
  assert.equal(parent.widgets.length, parentRenders);
  const childWidget = child.widgets.at(-1)?.join("\n") ?? "";
  assert.match(childWidget, /child-10/u);
  assert.doesNotMatch(childWidget, /parent/u);
  await child.shutdown();
  await toggleActivity(parent);
  await toggleActivity(parent);
  const parentWidget = parent.widgets.at(-1)?.join("\n") ?? "";
  assert.match(parentWidget, /pages\.test\/parent/u);
  assert.doesNotMatch(parentWidget, /child-/u);
  await parent.shutdown();
});
