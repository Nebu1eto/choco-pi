import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  createEventBus,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

import { registerAgentBrowserExtension } from "../extensions/agent-browser/index.ts";
import { loadAgentBrowserConfig } from "../extensions/agent-browser/lib/config.ts";
import { hasRuntimeType, isRecord } from "../extensions/agent-browser/lib/parsing.ts";
import {
  AgentBrowserSearchError,
  WebSearchRequestGate,
  executeAgentBrowserSearchBackend,
  fetchExaSearchJson,
  getAgentBrowserSearchBackendAvailability,
} from "../extensions/agent-browser/lib/web-search.ts";
import { registeredCanonicalSearchFrontend } from "../../choco-pi-web-search/tests/fixtures/registered-canonical-tool.ts";
import {
  bindSearchSession,
  getSearchScope,
  search,
  unifiedSearchCore,
} from "../../choco-pi-web-search/index.ts";

async function configWithEnv(env: NodeJS.ProcessEnv) {
  return loadAgentBrowserConfig({
    cwd: "/tmp/choco-pi-agent-browser-search-test/project",
    env: { HOME: "/tmp/choco-pi-agent-browser-search-test/home", ...env },
  });
}

const baseRequest = {
  count: 3,
  offset: 2,
  query: "typed web search",
} as const;

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

test("availability distinguishes disabled, config errors, and missing credentials without resolving commands", async () => {
  const missing = await configWithEnv({});
  assert.equal(getAgentBrowserSearchBackendAvailability(missing, "brave").status, "unavailable");

  const available = await configWithEnv({ BRAVE_API_KEY: "fixture-secret" });
  assert.equal(getAgentBrowserSearchBackendAvailability(available, "brave").status, "available");

  const disabled = {
    ...available,
    webSearchEnabled: false,
  };
  assert.equal(getAgentBrowserSearchBackendAvailability(disabled, "brave").status, "disabled");

  const invalid = { ...available, errors: ["fixture config error"] };
  const invalidAvailability = getAgentBrowserSearchBackendAvailability(invalid, "brave");
  assert.equal(invalidAvailability.status, "error");
  assert.match(invalidAvailability.reason, /fixture config error/);
});

test("Brave backend forwards locale, pagination, safety, and freshness through production fetch", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  let capturedUrl: URL | undefined;
  let capturedInit: RequestInit | undefined;
  const fixtureFetch: typeof fetch = (input, init) => {
    capturedUrl = new URL(input instanceof Request ? input.url : input.toString());
    capturedInit = init;
    return Promise.resolve(
      new Response(
        JSON.stringify({
          query: { altered: "typed search" },
          web: {
            results: [
              {
                age: "2 hours ago",
                description: "A <b>fixture</b> result",
                language: "en",
                profile: { name: "Fixture Source" },
                title: "Fixture result",
                url: "https://example.test/result",
              },
            ],
          },
        }),
        { headers: { "content-type": "application/json" }, status: 200 },
      ),
    );
  };
  globalThis.fetch = fixtureFetch;

  const response = await executeAgentBrowserSearchBackend({
    configState: await configWithEnv({ BRAVE_API_KEY: "fixture-secret" }),
    env: { BRAVE_API_KEY: "fixture-secret" },
    provider: "brave",
    request: {
      ...baseRequest,
      country: "us",
      freshness: "pw",
      safesearch: "strict",
      searchLang: "en-US",
    },
    requestGate: new WebSearchRequestGate(),
  });

  assert.equal(capturedUrl?.searchParams.get("count"), "3");
  assert.equal(capturedUrl?.searchParams.get("offset"), "2");
  assert.equal(capturedUrl?.searchParams.get("country"), "US");
  assert.equal(capturedUrl?.searchParams.get("search_lang"), "en-US");
  assert.equal(capturedUrl?.searchParams.get("safesearch"), "strict");
  assert.equal(capturedUrl?.searchParams.get("freshness"), "pw");
  assert.equal(new Headers(capturedInit?.headers).get("X-Subscription-Token"), "fixture-secret");
  assert.equal(response.provider, "brave");
  assert.equal(response.returnedQuery, "typed search");
  assert.deepEqual(response.results[0], {
    age: "2 hours ago",
    description: "A fixture result",
    language: "en",
    source: "Fixture Source",
    title: "Fixture result",
    url: "https://example.test/result",
  });
});

test("Exa backend forwards advanced type and constraints once", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  let requestCount = 0;
  let capturedBody = "";
  const fixtureFetch: typeof fetch = (_input, init) => {
    requestCount += 1;
    capturedBody = hasRuntimeType(init?.body, "string") ? init.body : "";
    return Promise.resolve(
      new Response(
        JSON.stringify({
          requestId: "fixture-request",
          searchType: "deep",
          results: [
            { title: "Skipped", url: "https://example.test/0" },
            { title: "Selected", url: "https://example.test/1", highlights: ["Useful"] },
          ],
        }),
        { status: 200 },
      ),
    );
  };
  globalThis.fetch = fixtureFetch;

  const response = await executeAgentBrowserSearchBackend({
    configState: await configWithEnv({ EXA_API_KEY: "fixture-secret" }),
    env: { EXA_API_KEY: "fixture-secret" },
    provider: "exa",
    request: {
      ...baseRequest,
      count: 1,
      offset: 1,
      country: "gb",
      freshness: "pd",
      safesearch: "moderate",
      searchType: "deep",
    },
    requestGate: new WebSearchRequestGate(),
  });

  const body: unknown = JSON.parse(capturedBody);
  assert.ok(isRecord(body));
  assert.deepEqual(body.contents, { highlights: true });
  assert.equal(body.moderation, true);
  assert.equal(body.numResults, 2);
  assert.equal(body.query, "typed web search");
  assert.equal(hasRuntimeType(body.startPublishedDate, "string"), true);
  assert.equal(body.type, "deep");
  assert.equal(body.userLocation, "GB");
  assert.equal(requestCount, 1);
  assert.equal(response.extraDetails?.requestId, "fixture-request");
  assert.equal(response.results[0]?.title, "Selected");
});

test("unsupported hard constraints are typed invalid requests", async () => {
  await assert.rejects(
    executeAgentBrowserSearchBackend({
      configState: await configWithEnv({ EXA_API_KEY: "fixture-secret" }),
      env: { EXA_API_KEY: "fixture-secret" },
      provider: "exa",
      request: { ...baseRequest, searchLang: "en" },
      requestGate: new WebSearchRequestGate(),
    }),
    (error: Error) => error instanceof AgentBrowserSearchError && error.kind === "invalid-request",
  );
});

test("HTTP, invalid JSON, and network failures have typed categories without retries", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  const configState = await configWithEnv({ BRAVE_API_KEY: "fixture-secret" });

  async function expectFailure(options: {
    expectedKind: AgentBrowserSearchError["kind"];
    expectedRetryable: boolean;
    expectedStatus?: number;
    fixture: () => Promise<Response>;
  }): Promise<void> {
    let requestCount = 0;
    const fixtureFetch: typeof fetch = async () => {
      requestCount += 1;
      return options.fixture();
    };
    globalThis.fetch = fixtureFetch;
    await assert.rejects(
      executeAgentBrowserSearchBackend({
        configState,
        env: { BRAVE_API_KEY: "fixture-secret" },
        provider: "brave",
        request: baseRequest,
        requestGate: new WebSearchRequestGate(),
      }),
      (error: Error) => {
        assert.ok(error instanceof AgentBrowserSearchError);
        assert.equal(error.kind, options.expectedKind);
        assert.equal(error.retryable, options.expectedRetryable);
        assert.equal(error.status, options.expectedStatus);
        assert.doesNotMatch(error.message, /fixture-secret/);
        return true;
      },
    );
    assert.equal(requestCount, 1);
  }

  await expectFailure({
    expectedKind: "transient",
    expectedRetryable: true,
    expectedStatus: 500,
    fixture: () => Promise.resolve(new Response("upstream failed", { status: 500 })),
  });
  await expectFailure({
    expectedKind: "auth",
    expectedRetryable: false,
    expectedStatus: 401,
    fixture: () => Promise.resolve(new Response("fixture-secret rejected", { status: 401 })),
  });
  await expectFailure({
    expectedKind: "quota",
    expectedRetryable: false,
    expectedStatus: 429,
    fixture: () => Promise.resolve(new Response("fixture-secret exhausted", { status: 429 })),
  });
  await expectFailure({
    expectedKind: "invalid-request",
    expectedRetryable: false,
    expectedStatus: 400,
    fixture: () => Promise.resolve(new Response("bad request", { status: 400 })),
  });
  await expectFailure({
    expectedKind: "invalid-response",
    expectedRetryable: true,
    fixture: () => Promise.resolve(new Response("not-json", { status: 200 })),
  });
  await expectFailure({
    expectedKind: "network",
    expectedRetryable: true,
    fixture: () => Promise.reject(new TypeError("fixture-secret socket failure")),
  });
});

test("internal timeout is typed as a deadline when fetch ignores abort", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  let requestCount = 0;
  const fixtureFetch: typeof fetch = async () => {
    requestCount += 1;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
    return new Response(JSON.stringify({ results: [] }), { status: 200 });
  };
  globalThis.fetch = fixtureFetch;

  await assert.rejects(
    fetchExaSearchJson(
      { contents: { highlights: true }, numResults: 1, query: "timeout", type: "auto" },
      "fixture-secret",
      undefined,
      1,
    ),
    (error: Error) => {
      assert.ok(error instanceof AgentBrowserSearchError);
      assert.equal(error.kind, "deadline");
      assert.equal(error.retryable, false);
      assert.doesNotMatch(error.message, /fixture-secret/);
      return true;
    },
  );
  assert.equal(requestCount, 1);
});

test("request gate serializes work and cancellation or stale generations stop execution", async () => {
  const starts: number[] = [];
  let clock = 1_100;
  const gate = new WebSearchRequestGate(
    () => clock,
    (milliseconds) => {
      clock += milliseconds;
      return Promise.resolve();
    },
  );
  await Promise.all([
    gate.run(undefined, () => {
      starts.push(clock);
      return Promise.resolve();
    }),
    gate.run(undefined, () => {
      starts.push(clock);
      return Promise.resolve();
    }),
  ]);
  assert.deepEqual(starts, [1_100, 2_200]);

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    executeAgentBrowserSearchBackend({
      configState: await configWithEnv({ BRAVE_API_KEY: "fixture-secret" }),
      env: { BRAVE_API_KEY: "fixture-secret" },
      provider: "brave",
      request: baseRequest,
      requestGate: new WebSearchRequestGate(),
      signal: controller.signal,
    }),
    (error: Error) => error instanceof AgentBrowserSearchError && error.kind === "cancelled",
  );

  await assert.rejects(
    executeAgentBrowserSearchBackend({
      configState: await configWithEnv({ BRAVE_API_KEY: "fixture-secret" }),
      env: { BRAVE_API_KEY: "fixture-secret" },
      guard: { generation: 1, isCurrent: () => false },
      provider: "brave",
      request: baseRequest,
      requestGate: new WebSearchRequestGate(),
    }),
    (error: Error) => error instanceof AgentBrowserSearchError && error.kind === "stale-context",
  );
});

test("aborting a queued backend request never starts its fetch", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  const firstFetchStarted = deferred();
  const releaseFirstFetch = deferred();
  let requestCount = 0;
  const fixtureFetch: typeof fetch = async () => {
    requestCount += 1;
    firstFetchStarted.resolve();
    await releaseFirstFetch.promise;
    return new Response(JSON.stringify({ web: { results: [] } }), { status: 200 });
  };
  globalThis.fetch = fixtureFetch;
  const configState = await configWithEnv({ BRAVE_API_KEY: "fixture-secret" });
  const requestGate = new WebSearchRequestGate();
  const first = executeAgentBrowserSearchBackend({
    configState,
    env: { BRAVE_API_KEY: "fixture-secret" },
    provider: "brave",
    request: baseRequest,
    requestGate,
  });
  await firstFetchStarted.promise;

  const controller = new AbortController();
  const queued = executeAgentBrowserSearchBackend({
    configState,
    env: { BRAVE_API_KEY: "fixture-secret" },
    provider: "brave",
    request: baseRequest,
    requestGate,
    signal: controller.signal,
  });
  controller.abort();
  releaseFirstFetch.resolve();
  await first;
  await assert.rejects(
    queued,
    (error: Error) => error instanceof AgentBrowserSearchError && error.kind === "cancelled",
  );
  assert.equal(requestCount, 1);
});

type SearchConfigState = Awaited<ReturnType<typeof configWithEnv>>;
type ExtensionFactoryEntry = NonNullable<
  ConstructorParameters<typeof DefaultResourceLoader>[0]["extensionFactories"]
>[number];
type LoadedExtension = ReturnType<DefaultResourceLoader["getExtensions"]>["extensions"][number];
type SearchScope = ReturnType<typeof getSearchScope>;

interface LoadedAgentBrowserExtension {
  extension: LoadedExtension;
  guidelines: string;
  scope: SearchScope;
}

const EXPECTED_README_PATH = join(dirname(dirname(fileURLToPath(import.meta.url))), "README.md");

async function loadAgentBrowserExtension(
  fixtureRoot: string,
  label: string,
  configState: SearchConfigState,
  searchFactories: ExtensionFactoryEntry[],
): Promise<LoadedAgentBrowserExtension> {
  const bus = createEventBus();
  const loader = new DefaultResourceLoader({
    agentDir: join(fixtureRoot, `${label}-agent`),
    cwd: join(fixtureRoot, `${label}-project`),
    eventBus: bus,
    extensionFactories: [
      ...searchFactories,
      {
        factory: (pi) => {
          registerAgentBrowserExtension(pi, {
            initialConfigState: configState,
            loadSearchConfigState: () => Promise.resolve(configState),
          });
        },
        name: `${label}-agent-browser`,
      },
    ],
    noContextFiles: true,
    noExtensions: true,
    noPromptTemplates: true,
    noSkills: true,
    noThemes: true,
    settingsManager: SettingsManager.inMemory(),
  });
  await loader.reload();
  const result = loader.getExtensions();
  assert.deepEqual(result.errors, []);
  const extension = result.extensions.find(
    (candidate) => candidate.path === `<inline:${label}-agent-browser>`,
  );
  assert.ok(extension);
  assert.equal(extension.tools.has("agent_browser"), true);
  const guidelines =
    extension.tools.get("agent_browser")?.definition.promptGuidelines?.join("\n") ?? "";
  assert.equal(guidelines.includes(EXPECTED_README_PATH), true);
  return { extension, guidelines, scope: getSearchScope(bus) };
}

function requestUrl(input: Parameters<typeof fetch>[0]): URL {
  return new URL(input instanceof Request ? input.url : input.toString());
}

async function assertCanonicalBraveSearch(scope: SearchScope): Promise<void> {
  let capturedUrl: URL | undefined;
  globalThis.fetch = (input) => {
    capturedUrl = requestUrl(input);
    return Promise.resolve(
      new Response(
        JSON.stringify({
          web: {
            results: [
              {
                description: "Canonical snippet",
                language: "en",
                profile: { name: "Canonical Source" },
                title: "Canonical result",
                url: "https://example.test/canonical",
              },
            ],
          },
        }),
        { status: 200 },
      ),
    );
  };
  bindSearchSession(
    scope,
    SessionManager.inMemory("/tmp/choco-pi-agent-browser-search-test/integrated-session"),
  );
  const canonicalResponse = await search(
    {
      language: "en",
      numResults: 3,
      provider: "brave",
      query: "canonical query",
      recencyFilter: "week",
    },
    { scope },
  );
  assert.equal(canonicalResponse.adapterId, "agent-browser.brave");
  assert.equal(canonicalResponse.results[0]?.snippet, "Canonical snippet");
  assert.equal(capturedUrl?.searchParams.get("freshness"), "pw");
  assert.equal(capturedUrl?.searchParams.get("search_lang"), "en");
  assert.deepEqual(canonicalResponse.native, {
    diagnostics: null,
    provider: "brave",
    resultMetadata: [
      {
        description: "Canonical snippet",
        language: "en",
        source: "Canonical Source",
        title: "Canonical result",
        url: "https://example.test/canonical",
      },
    ],
    returnedQuery: "canonical query",
  });
}

async function assertBraveTimeoutFallsBackToExa(scope: SearchScope): Promise<void> {
  const fallbackCalls: string[] = [];
  globalThis.fetch = (input) => {
    const url = requestUrl(input);
    fallbackCalls.push(url.hostname);
    if (url.hostname === "api.search.brave.com")
      return Promise.resolve(new Response("backend timed out", { status: 408 }));
    return Promise.resolve(
      new Response(
        JSON.stringify({
          results: [
            {
              highlights: ["Fallback snippet"],
              title: "Fallback result",
              url: "https://example.test/fallback",
            },
          ],
        }),
        { status: 200 },
      ),
    );
  };
  const fallbackResponse = await search(
    { provider: "auto", query: "fallback query" },
    { routing: { providers: ["brave", "exa"] }, scope },
  );
  assert.equal(fallbackResponse.adapterId, "agent-browser.exa");
  assert.deepEqual(fallbackCalls, ["api.search.brave.com", "api.exa.ai"]);

  fallbackCalls.length = 0;
  const fanoutResponse = await search({ provider: "all", query: "fanout query" }, { scope });
  assert.deepEqual(fallbackCalls.toSorted(), ["api.exa.ai", "api.search.brave.com"]);
  assert.deepEqual(
    fanoutResponse.providerResponses?.map(({ adapterId, provider }) => ({ adapterId, provider })),
    [{ adapterId: "agent-browser.exa", provider: "exa" }],
  );
}

async function assertAuthFailureStopsRouting(scope: SearchScope): Promise<void> {
  const calls: string[] = [];
  globalThis.fetch = (input) => {
    calls.push(requestUrl(input).hostname);
    return Promise.resolve(new Response("credentials rejected", { status: 401 }));
  };
  await assert.rejects(
    search(
      { provider: "auto", query: "auth query" },
      { routing: { providers: ["brave", "exa"] }, scope },
    ),
    (error: Error & { kind?: string }) => error.kind === "auth",
  );
  assert.deepEqual(calls, ["api.search.brave.com"]);
}

test("real Pi wrappers isolate adapter scopes and suppress standalone discovery in canonical mode", async (t) => {
  const fixtureRoot = await mkdtemp(join(tmpdir(), "choco-pi-agent-browser-search-"));
  t.after(async () => {
    await rm(fixtureRoot, { force: true, recursive: true });
  });
  const configState = await configWithEnv({
    BRAVE_API_KEY: "fixture-brave",
    EXA_API_KEY: "fixture-exa",
  });
  const integrated = await loadAgentBrowserExtension(fixtureRoot, "integrated", configState, [
    { factory: unifiedSearchCore, name: "canonical-search" },
    { factory: registeredCanonicalSearchFrontend, name: "canonical-search-frontend" },
  ]);
  assert.equal(integrated.extension.tools.has("agent_browser_web_search"), false);
  assert.match(integrated.guidelines, /web_search/);
  assert.doesNotMatch(integrated.guidelines, /agent_browser_web_search/);
  assert.deepEqual([...integrated.scope.adapters.keys()].sort(), [
    "agent-browser.brave",
    "agent-browser.exa",
  ]);
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  await assertCanonicalBraveSearch(integrated.scope);
  await assertBraveTimeoutFallsBackToExa(integrated.scope);
  await assertAuthFailureStopsRouting(integrated.scope);

  const standalone = await loadAgentBrowserExtension(fixtureRoot, "standalone", configState, []);
  assert.equal(standalone.extension.tools.has("agent_browser_web_search"), true);
  assert.match(standalone.guidelines, /agent_browser_web_search/);
  assert.notEqual(standalone.scope, integrated.scope);
  assert.notEqual(
    standalone.scope.adapters.get("agent-browser.brave"),
    integrated.scope.adapters.get("agent-browser.brave"),
  );
});
