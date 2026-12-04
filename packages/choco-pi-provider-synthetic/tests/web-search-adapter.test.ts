import assert from "node:assert/strict";
import test from "node:test";
import {
  createEventBus,
  createExtensionRuntime,
  type EventBus,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { loadExtensionFromFactory } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js";
import { registeredCanonicalSearchFrontend } from "../../choco-pi-web-search/tests/fixtures/registered-canonical-tool.ts";
import {
  bindSearchSession,
  getSearchScope,
  unifiedSearchCore,
  type SearchScope,
  search,
} from "../../choco-pi-web-search/index.ts";
import syntheticWebSearchExtension from "../extensions/web-search/index.ts";
import type { ResolvedSyntheticConfig } from "../src/config.ts";
import { SYNTHETIC_CONFIG_UPDATED_EVENT } from "../src/config-events.ts";
import { publishSyntheticConfig } from "../src/config-state.ts";

function config(overrides: Partial<ResolvedSyntheticConfig> = {}): ResolvedSyntheticConfig {
  return {
    configVersion: "test",
    webSearch: true,
    quotasCommand: true,
    usageStatus: false,
    quotaWarnings: false,
    subBarIntegration: true,
    proxyUrl: "https://proxy.example.test",
    proxyRequiresAuth: false,
    ...overrides,
  };
}

interface ScopeObservation {
  scope: SearchScope;
  events: EventBus;
}

async function observeScope(bus: EventBus, label: string): Promise<ScopeObservation> {
  let observed: SearchScope | undefined;
  let events: EventBus | undefined;
  await loadExtensionFromFactory(
    (pi) => {
      events = pi.events;
      observed = getSearchScope(pi.events);
    },
    process.cwd(),
    bus,
    createExtensionRuntime(),
    label,
  );
  assert.ok(observed);
  assert.ok(events);
  return { scope: observed, events };
}

const SUBSCRIPTION_QUOTAS = {
  subscription: {
    limit: 100,
    requests: 1,
    renewsAt: "2027-01-01T00:00:00Z",
  },
};

interface FetchCounter {
  calls: number;
}

function countingFetch(
  counter: FetchCounter,
  respond: (url: string) => Response,
): typeof globalThis.fetch {
  return (input) => {
    counter.calls++;
    const url = input instanceof Request ? input.url : input.toString();
    return Promise.resolve(respond(url));
  };
}

async function loadSearchStack(bus: EventBus) {
  for (const [factory, label] of [
    [unifiedSearchCore, "<unified-search-core>"],
    [registeredCanonicalSearchFrontend, "<canonical-search-frontend>"],
  ] as const) {
    await loadExtensionFromFactory(factory, process.cwd(), bus, createExtensionRuntime(), label);
  }
  return loadExtensionFromFactory(
    syntheticWebSearchExtension,
    process.cwd(),
    bus,
    createExtensionRuntime(),
    "<synthetic-search>",
  );
}

async function sharedObservedScope(bus: EventBus): Promise<SearchScope> {
  const firstObservation = await observeScope(bus, "<scope-observer:first>");
  const secondObservation = await observeScope(bus, "<scope-observer:second>");
  assert.notEqual(firstObservation.events, secondObservation.events);
  assert.equal(firstObservation.scope, secondObservation.scope);
  return firstObservation.scope;
}

function boundSession(scope: SearchScope) {
  bindSearchSession(scope, SessionManager.inMemory("/tmp/choco-pi-synthetic-search-adapter-test"));
  const session = scope.session;
  assert.ok(session);
  return session;
}

const LARGE_TEXT = "x".repeat(5_000);

function twoResultResponse(url: string): Response {
  if (url.endsWith("/v2/quotas")) return Response.json(SUBSCRIPTION_QUOTAS);
  return Response.json({
    results: [
      {
        title: "first",
        url: "https://example.test/first",
        text: LARGE_TEXT,
        published: "2026-09-21",
      },
      {
        title: "second",
        url: "https://example.test/second",
        text: "second body",
        published: "2026-09-20",
      },
    ],
  });
}

async function assertBudgetedSearch(scope: SearchScope, counter: FetchCounter): Promise<void> {
  globalThis.fetch = countingFetch(counter, twoResultResponse);
  const response = await search(
    {
      query: "query independent of conversation provider",
      provider: "synthetic",
      numResults: 1,
      requiredCapabilities: ["numResults"],
    },
    { scope },
  );
  assert.equal(response.adapterId, "synthetic.search");
  assert.equal(response.provider, "synthetic");
  assert.equal(response.transport, "synthetic-v2-search");
  assert.equal(response.answer, "");
  assert.equal(response.results.length, 1);
  assert.equal(Buffer.byteLength(response.results[0]?.snippet ?? ""), 4_000);
  assert.deepEqual(response.warnings, [
    "Synthetic returned 2 results; limited to 1 by numResults.",
    "1 Synthetic result snippet(s) were excerpted to the shared 20KB response budget.",
  ]);
  assert.equal(counter.calls, 3);
}

test("Synthetic canonical adapter registration and routing", async (context) => {
  const originalFetch = globalThis.fetch;
  context.after(() => {
    globalThis.fetch = originalFetch;
  });

  const sharedBus = createEventBus();
  const counter: FetchCounter = { calls: 0 };
  globalThis.fetch = countingFetch(counter, () => Response.json({}));
  publishSyntheticConfig(config());

  const loadedSynthetic = await loadSearchStack(sharedBus);
  const sharedScope = await sharedObservedScope(sharedBus);
  assert.equal(counter.calls, 0, "canonical registration must not perform quota discovery");
  assert.equal(loadedSynthetic.tools.has("synthetic_web_search"), false);
  const adapter = sharedScope.adapters.get("synthetic.search");
  assert.ok(adapter);
  assert.equal(adapter.family, "synthetic");
  assert.equal(adapter.transport, "synthetic-v2-search");
  assert.equal(adapter.capabilities.constraints?.numResults, true);

  const session = boundSession(sharedScope);
  const availabilityContext = {
    session,
    generation: session.generation,
    signal: session.signal,
  };
  assert.deepEqual(await adapter.availability(availabilityContext), {
    status: "unavailable",
    reason: "Synthetic web search requires an eligible subscription; PAYG is not auto-enabled.",
    transport: "synthetic-v2-search",
    billing: "subscription",
  });
  assert.equal((await adapter.availability(availabilityContext)).status, "unavailable");
  assert.equal(counter.calls, 1, "PAYG eligibility must be cached for the same configuration");

  sharedBus.emit(SYNTHETIC_CONFIG_UPDATED_EVENT, {
    config: config({ proxyUrl: "https://subscription-proxy.example.test" }),
  });
  globalThis.fetch = countingFetch(counter, () => Response.json(SUBSCRIPTION_QUOTAS));
  assert.equal((await adapter.availability(availabilityContext)).status, "available");
  assert.equal(counter.calls, 2, "a changed configuration must receive a fresh eligibility probe");

  const isolatedScope = (await observeScope(createEventBus(), "<isolated-scope-observer>")).scope;
  assert.notEqual(isolatedScope, sharedScope);
  assert.equal(isolatedScope.adapters.has("synthetic.search"), false);

  await assertBudgetedSearch(sharedScope, counter);

  sharedBus.emit(SYNTHETIC_CONFIG_UPDATED_EVENT, { config: config({ webSearch: false }) });
  assert.deepEqual(
    await adapter.availability({
      session,
      generation: session.generation,
      signal: session.signal,
    }),
    {
      status: "disabled",
      reason: "Synthetic web search is disabled by configuration.",
      transport: "synthetic-v2-search",
      billing: "subscription",
    },
  );
  assert.equal(counter.calls, 3);
});
