import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import type { ConfigObject } from "../config-loader.ts";
import type { ExtractedContent, ExtractOptions } from "../extract.ts";
import type {
  ContentExtractor,
  FetchTransport,
  FetchTransportResult,
  WebAccessScope,
} from "../fetch-registry.ts";

const agentDir = await mkdtemp(join(tmpdir(), "choco-pi-extract-routing-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.KAGI_API_KEY;
const { createWebAccessScope, ensureBuiltinFetchRegistry, extractContent } =
  await import("../extract.ts");
const { loadWebSearchConfig } = await import("../config-loader.ts");
const { getWebSearchConfigLocation } = await import("../utils.ts");

after(async () => {
  await rm(agentDir, { recursive: true, force: true });
});

type Respond = () => Response;
type TransportBehavior = (url: string) => FetchTransportResult | null;

interface RoutingRun {
  respond?: Respond;
  setup?: (scope: WebAccessScope) => void;
  signal?: AbortSignal;
  mode?: "raw";
}

const lookup = () => Promise.resolve([{ address: "93.184.216.34", family: 4 }]);
const transportCalls: string[] = [];

const plainText: Respond = () =>
  new Response("plain body", { headers: { "content-type": "text/plain" } });
const serverError: Respond = () => new Response("x", { status: 500, statusText: "ISE" });

async function useWebSearchConfig(webSearch: ConfigObject): Promise<void> {
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ chocoPi: { webSearch } }));
  await loadWebSearchConfig({ fresh: true });
}

async function extractWith(url: string, run: RoutingRun = {}): Promise<ExtractedContent> {
  transportCalls.length = 0;
  const scope = ensureBuiltinFetchRegistry(createWebAccessScope());
  run.setup?.(scope);
  const respond = run.respond ?? plainText;
  const fetch: typeof globalThis.fetch = () => Promise.resolve(respond());
  const options: ExtractOptions = { lookup, fetch, scope };
  if (run.mode) options.mode = run.mode;
  return extractContent(url, run.signal, options);
}

function transport(
  id: string,
  behavior: TransportBehavior,
  { hosted = false, available = true } = {},
): FetchTransport {
  return {
    id,
    hosted,
    available: () => available,
    fetch: (ctx) => {
      transportCalls.push(`${id}:${ctx.declaredLinks.length}`);
      return Promise.resolve(behavior(ctx.url));
    },
  };
}

function throwing(message: string): TransportBehavior {
  return () => {
    throw new Error(message);
  };
}

function contentResult(url: string, extracted: Partial<ExtractedContent>): FetchTransportResult {
  return { content: { url, title: "", content: "", error: null, ...extracted } };
}

function preFetch(extract: ContentExtractor["extract"]): ContentExtractor {
  return { id: "probe", priority: 0, stage: "pre-fetch", match: () => true, extract };
}

function failed(url: string, error: string, extra: Partial<ExtractedContent> = {}) {
  return { url, title: "", content: "", error, ...extra };
}

function guidance(...failures: string[]): string {
  return [
    ...failures,
    "",
    "Fallback options:",
    `  • Set kagiApiKey in ${getWebSearchConfigLocation()} or KAGI_API_KEY`,
    "  • Use web_search to find content about this topic",
  ].join("\n");
}

const URL_A = "https://example.com/a";
const PLAIN_RESULT = { url: URL_A, title: "a", content: "plain body", error: null };

test("extractContent rejects aborted, malformed, and blocked URLs before fetching", async () => {
  const aborted = new AbortController();
  aborted.abort();
  assert.deepEqual(await extractWith(URL_A, { signal: aborted.signal }), failed(URL_A, "Aborted"));
  assert.deepEqual(await extractWith("not a url"), failed("not a url", "Invalid URL"));
  assert.deepEqual(
    await extractWith("ftp://example.com/x"),
    failed("ftp://example.com/x", "Only HTTP and HTTPS URLs can be fetched remotely"),
  );
  assert.deepEqual(
    await extractWith("http://127.0.0.1/x"),
    failed("http://127.0.0.1/x", "Blocked internal address for 127.0.0.1: 127.0.0.1"),
  );
});

test("pre-fetch extractors can answer, abort, or surface config errors", async () => {
  const answered = await extractWith(URL_A, {
    setup: (scope) =>
      scope.registerContentExtractor(
        preFetch((ctx) =>
          Promise.resolve({
            url: ctx.url,
            title: "pre",
            content: `parsed ${String(Boolean(ctx.parsedUrl))}`,
            error: null,
          }),
        ),
      ),
  });
  assert.deepEqual(answered, { url: URL_A, title: "pre", content: "parsed true", error: null });
  const configError = await extractWith(URL_A, {
    setup: (scope) =>
      scope.registerContentExtractor(
        preFetch(() => Promise.reject(new Error("Failed to parse settings"))),
      ),
  });
  assert.deepEqual(configError, failed(URL_A, "Failed to parse settings"));
  const abortError = Object.assign(new Error("x"), { name: "AbortError" });
  const aborted = await extractWith(URL_A, {
    setup: (scope) => scope.registerContentExtractor(preFetch(() => Promise.reject(abortError))),
  });
  assert.deepEqual(aborted, failed(URL_A, "Aborted"));
  const ignored = await extractWith(URL_A, {
    setup: (scope) =>
      scope.registerContentExtractor(preFetch(() => Promise.reject(new Error("boom")))),
  });
  assert.deepEqual(ignored, PLAIN_RESULT);
  const controller = new AbortController();
  const abortedAfterDecline = await extractWith(URL_A, {
    signal: controller.signal,
    setup: (scope) =>
      scope.registerContentExtractor(
        preFetch(() => {
          controller.abort();
          return Promise.resolve(null);
        }),
      ),
  });
  assert.deepEqual(abortedAfterDecline, failed(URL_A, "Aborted"));
});

test("default routing returns HTTP content or guidance after HTTP failure", async () => {
  assert.deepEqual(await extractWith(URL_A, { mode: "raw" }), {
    ...PLAIN_RESULT,
    mimeType: "text/plain",
    status: 200,
  });
  assert.deepEqual(await extractWith(URL_A), PLAIN_RESULT);
  assert.deepEqual(
    await extractWith(URL_A, {
      respond: () => new Response("x", { status: 500, statusText: "Internal Server Error" }),
    }),
    failed(URL_A, guidance("HTTP 500: Internal Server Error"), { status: 500 }),
  );
});

test("fetch routing configuration is validated and hosted providers are gated", async () => {
  await useWebSearchConfig({ fetchRouting: "bad" });
  assert.deepEqual(
    await extractWith(URL_A),
    failed(URL_A, `fetchRouting in ${getWebSearchConfigLocation()} must be an object`),
  );
  await useWebSearchConfig({ fetchRouting: { providers: ["hostedx"] } });
  const hostedOnly = await extractWith(URL_A, {
    setup: (scope) =>
      scope.registerFetchTransport(transport("hostedx", () => null, { hosted: true })),
  });
  assert.deepEqual(
    hostedOnly,
    failed(
      URL_A,
      "Remote hosted fetch providers are disabled unless fetchRouting.allowRemoteHostedProviders is true",
    ),
  );
  await useWebSearchConfig({ fetchRouting: { providers: ["custom"] } });
  const localUrl = "ftp://example.com/x";
  const noContent = await extractWith(localUrl, {
    setup: (scope) =>
      scope.registerFetchTransport(transport("custom", () => null, { hosted: true })),
  });
  assert.deepEqual(
    noContent,
    failed(localUrl, guidance("No fetch_content provider returned content")),
  );
  assert.deepEqual(transportCalls, ["custom:0"]);
  await useWebSearchConfig({});
});

function customTransport(behavior: TransportBehavior, available = true): RoutingRun["setup"] {
  return (scope) => {
    scope.registerFetchTransport(transport("custom", behavior, { available }));
  };
}

test("an HTTP gate runs before custom-first routing and failures fall through", async () => {
  await useWebSearchConfig({ fetchRouting: { providers: ["custom", "http"] } });
  const customContent = customTransport((url) =>
    contentResult(url, { title: "c", content: "custom" }),
  );
  assert.deepEqual(await extractWith(URL_A, { setup: customContent }), PLAIN_RESULT);
  assert.deepEqual(transportCalls, []);
  assert.deepEqual(await extractWith(URL_A, { respond: serverError, setup: customContent }), {
    url: URL_A,
    title: "c",
    content: "custom",
    error: null,
  });
  assert.deepEqual(transportCalls, ["custom:0"]);
  const outcomes: [RoutingRun["setup"], ExtractedContent][] = [
    [
      customTransport(throwing("custom down")),
      failed(URL_A, guidance("HTTP 500: ISE", "custom fallback failed: custom down"), {
        status: 500,
      }),
    ],
    [
      customTransport(throwing("Failed to parse custom.json")),
      failed(URL_A, "Failed to parse custom.json", { status: 500 }),
    ],
    [customTransport(throwing("request aborted by peer")), failed(URL_A, "Aborted")],
    [customTransport(() => null, false), failed(URL_A, guidance("HTTP 500: ISE"), { status: 500 })],
    [
      customTransport((url) => contentResult(url, { error: "custom soft" })),
      failed(URL_A, guidance("HTTP 500: ISE"), { status: 500 }),
    ],
    [
      customTransport((url) => ({
        ...contentResult(url, { error: "custom hard" }),
        nonRecoverable: true,
      })),
      failed(URL_A, "custom hard"),
    ],
  ];
  for (const [setup, expected] of outcomes) {
    assert.deepEqual(await extractWith(URL_A, { respond: serverError, setup }), expected);
  }
  await useWebSearchConfig({});
});

test("fallback guidance names Kagi separately and declared links rescue HTTP content", async () => {
  await useWebSearchConfig({ fetchRouting: { providers: ["custom", "kagi2"] } });
  const twoFailures = await extractWith(URL_A, {
    respond: serverError,
    setup: (scope) => {
      scope.registerFetchTransport(transport("custom", throwing("c1")));
      scope.registerFetchTransport(transport("kagi2", throwing("k1")));
    },
  });
  assert.deepEqual(
    twoFailures,
    failed(
      URL_A,
      guidance("HTTP 500: ISE", "custom fallback failed: c1", "kagi2 fallback failed: k1"),
      { status: 500 },
    ),
  );
  await useWebSearchConfig({
    fetchRouting: { providers: ["kagi", "custom"], allowRemoteHostedProviders: true },
  });
  const kagiFailure = await extractWith(URL_A, {
    respond: serverError,
    setup: (scope) => {
      scope.transports.set("kagi", transport("kagi", throwing("kagi down"), { hosted: true }));
      scope.registerFetchTransport(transport("custom", throwing("c2")));
    },
  });
  assert.deepEqual(
    kagiFailure,
    failed(
      URL_A,
      guidance("HTTP 500: ISE", "Kagi fallback failed: kagi down", "custom fallback failed: c2"),
      { status: 500 },
    ),
  );
  assert.deepEqual(transportCalls, ["kagi:0", "custom:0"]);
  const linked = await extractWith(URL_A, {
    respond: () =>
      new Response("<html><head><title>T</title></head><body><p>short</p></body></html>", {
        headers: { "content-type": "text/html", link: '</api>; rel="service-desc"' },
      }),
    setup: (scope) => {
      scope.transports.set(
        "kagi",
        transport("kagi", () => null, { hosted: true }),
      );
      scope.registerFetchTransport(transport("custom", () => null));
    },
  });
  assert.deepEqual(linked, {
    url: URL_A,
    title: "T",
    content:
      "short\n\n## Declared links\n\n- Service description (`service-desc`): <https://example.com/api>",
    error: null,
  });
  assert.deepEqual(transportCalls, ["kagi:1", "custom:1"]);
  await useWebSearchConfig({});
});

test("an abort raised by a fallback transport wins over its result", async () => {
  await useWebSearchConfig({ fetchRouting: { providers: ["custom"] } });
  const controller = new AbortController();
  const aborted = await extractWith(URL_A, {
    respond: serverError,
    signal: controller.signal,
    setup: customTransport((url) => {
      controller.abort();
      return contentResult(url, { content: "late" });
    }),
  });
  assert.deepEqual(aborted, failed(URL_A, "Aborted"));
  await useWebSearchConfig({});
});
