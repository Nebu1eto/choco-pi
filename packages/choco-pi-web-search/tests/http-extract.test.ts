import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import type { ContentExtractorContext, WebAccessScope } from "../fetch-registry.ts";
import type { ConfigObject } from "../config-loader.ts";
import type { ExtractedContent, ExtractOptions } from "../extract.ts";

const agentDir = await mkdtemp(join(tmpdir(), "choco-pi-http-extract-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
const { createWebAccessScope, ensureBuiltinFetchRegistry } = await import("../extract.ts");
const { loadWebSearchConfig } = await import("../config-loader.ts");
const { activityMonitor } = await import("../activity.ts");

after(async () => {
  await rm(agentDir, { recursive: true, force: true });
});

type Respond = (input: string | URL | Request, init?: RequestInit) => Response | Promise<Response>;

interface TransportRun {
  content: ExtractedContent;
  declaredLinks: unknown;
  nonRecoverable: unknown;
  activity: { status: number | null; error?: string; done: boolean };
}

const lookup = () => Promise.resolve([{ address: "93.184.216.34", family: 4 }]);

async function useWebSearchConfig(webSearch: ConfigObject): Promise<void> {
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ chocoPi: { webSearch } }));
  await loadWebSearchConfig({ fresh: true });
}

function lastActivity(): TransportRun["activity"] {
  const entries = activityMonitor.getEntries();
  const last = entries[entries.length - 1];
  assert.ok(last);
  const activity: TransportRun["activity"] = {
    status: last.status,
    done: last.endTime !== undefined,
  };
  if (last.error !== undefined) activity.error = last.error;
  return activity;
}

async function runHttpTransport(
  url: string,
  respond: Respond,
  options: ExtractOptions & { signal?: AbortSignal } = {},
  register?: (scope: WebAccessScope) => void,
): Promise<TransportRun> {
  const scope = ensureBuiltinFetchRegistry(createWebAccessScope());
  register?.(scope);
  const transport = scope.getFetchTransport("http");
  assert.ok(transport);
  const { signal, ...extractOptions } = options;
  const fetch: typeof globalThis.fetch = (input, init) => Promise.resolve(respond(input, init));
  const result = await transport.fetch({
    url,
    remoteUrl: new URL(url),
    signal,
    options: { lookup, fetch, ...extractOptions },
    declaredLinks: [],
    scope,
  });
  assert.ok(result);
  return {
    content: { ...result.content },
    declaredLinks: result.declaredLinks,
    nonRecoverable: result.nonRecoverable,
    activity: lastActivity(),
  };
}

function typed(
  body: BodyInit,
  contentType: string,
  extraHeaders: Record<string, string> = {},
): Respond {
  return () => new Response(body, { headers: { "content-type": contentType, ...extraHeaders } });
}

function html(body: string, head = ""): string {
  return `<html><head><title>Doc Title</title>${head}</head><body>${body}</body></html>`;
}

function failed(
  url: string,
  error: string,
  extra: Partial<ExtractedContent> = {},
): ExtractedContent {
  return { url, title: "", content: "", error, ...extra };
}

const completed = { status: 200, done: true };
const SERVICE_DOC_LINK = '<link rel="service-doc" href="/docs">';
const SERVICE_DOC = [{ url: "https://example.com/docs", relations: ["service-doc"] }];
const SENTENCE = "Readable sentence with enough words to count. ";

test("HTTP transport rejects error statuses and oversized declared lengths", async () => {
  assert.deepEqual(
    await runHttpTransport(
      "https://example.com/a",
      () => new Response("x", { status: 503, statusText: "Service Unavailable" }),
    ),
    {
      content: failed("https://example.com/a", "HTTP 503: Service Unavailable", { status: 503 }),
      declaredLinks: [],
      nonRecoverable: false,
      activity: { status: 503, done: true },
    },
  );
  assert.deepEqual(
    await runHttpTransport(
      "https://example.com/a",
      typed("x", "text/plain", { "content-length": String(6 * 1024 * 1024) }),
    ),
    {
      content: failed("https://example.com/a", "Response too large (6MB)"),
      declaredLinks: [],
      nonRecoverable: true,
      activity: completed,
    },
  );
  assert.deepEqual(
    await runHttpTransport(
      "https://example.com/doc.pdf",
      typed("x", "application/pdf", { "content-length": String(60 * 1024 * 1024) }),
    ),
    {
      content: failed(
        "https://example.com/doc.pdf",
        "PDF exceeds configured pdf.maxSizeMB limit (20 MB)",
      ),
      declaredLinks: [],
      nonRecoverable: false,
      activity: completed,
    },
  );
  const unparsedLength = await runHttpTransport(
    "https://example.com/a",
    typed("# Hi\nbody", "text/plain", { "content-length": "abc" }),
  );
  assert.deepEqual(unparsedLength.content, {
    url: "https://example.com/a",
    title: "Hi",
    content: "# Hi\nbody",
    error: null,
  });
});

test("HTTP transport classifies unsupported binaries and returns plain text", async () => {
  const unsupported = [
    ["https://example.com/a.zip", "application/zip; x=y", "application/zip"],
    ["https://example.com/a.bin", "application/octet-stream", "application/octet-stream"],
    ["https://example.com/a.mp3", "audio/mpeg", "audio/mpeg"],
  ];
  for (const [url, contentType, label] of unsupported) {
    assert.deepEqual(await runHttpTransport(url, typed("PK", contentType)), {
      content: failed(url, `Unsupported content type: ${label}`),
      declaredLinks: [],
      nonRecoverable: true,
      activity: completed,
    });
  }
  const textCases = [
    ["https://example.com/notes/file.txt", "# Notes **bold**\nbody", "Notes bold"],
    ["https://example.com/notes/file.txt", "plain body", "file.txt"],
  ];
  for (const [url, body, title] of textCases) {
    const run = await runHttpTransport(url, typed(body, "text/plain; charset=utf-8"));
    assert.deepEqual(run.content, { url, title, content: body, error: null });
    assert.deepEqual(run.activity, completed);
  }
  const untyped = await runHttpTransport(
    "https://example.com/a",
    () => new Response("no type body"),
  );
  assert.deepEqual(untyped.content, {
    url: "https://example.com/a",
    title: "a",
    content: "no type body",
    error: null,
  });
});

test("HTTP transport reports undecodable and oversized images", async () => {
  const url = "https://example.com/img/pic.png";
  assert.deepEqual(await runHttpTransport(url, typed("not a png", "image/png")), {
    content: failed(url, "Could not decode image: image/png", {
      mimeType: "image/png",
      status: 200,
    }),
    declaredLinks: [],
    nonRecoverable: false,
    activity: completed,
  });
  const oversizedStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(6 * 1024 * 1024));
      controller.close();
    },
  });
  assert.deepEqual(await runHttpTransport(url, typed(oversizedStream, "image/png")), {
    content: failed(url, "Response too large (5MB)", { mimeType: "image/png", status: 200 }),
    declaredLinks: [],
    nonRecoverable: true,
    activity: { status: null, error: "Response too large (5MB)", done: true },
  });
});

test("HTTP transport renders readable HTML and explains unreadable pages", async () => {
  const article = "<article><h1>Heading</h1><p>" + SENTENCE.repeat(30) + "</p></article>";
  const readable = await runHttpTransport(
    "https://example.com/post",
    typed(html(article, SERVICE_DOC_LINK), "text/html; charset=utf-8"),
  );
  assert.deepEqual(readable, {
    content: {
      url: "https://example.com/post",
      title: "Doc Title",
      content:
        "## Heading\n\n" +
        SENTENCE.repeat(30).trim() +
        "\n\n## Declared links\n\n- Service documentation (`service-doc`): <https://example.com/docs>",
      error: null,
    },
    declaredLinks: SERVICE_DOC,
    nonRecoverable: false,
    activity: completed,
  });
  const scripts = "<script>1</script><script>2</script><script>3</script><script>4</script>";
  const jsRendered = await runHttpTransport(
    "https://example.com/app",
    typed(html("<div id=root></div>" + scripts), "text/html"),
  );
  assert.deepEqual(jsRendered.content, {
    url: "https://example.com/app",
    title: "Doc Title",
    content: "",
    error: "Page appears to be JavaScript-rendered (content loads dynamically)",
  });
  const shortArticle = "<article><h1>Short Title</h1><p>Tiny body text here.</p></article>";
  const incomplete = await runHttpTransport(
    "https://example.com/short",
    typed(html(shortArticle), "text/html", { link: '</api>; rel="service-desc"' }),
  );
  assert.deepEqual(incomplete, {
    content: {
      url: "https://example.com/short",
      title: "Doc Title",
      content:
        "## Short Title\n\nTiny body text here.\n\n## Declared links\n\n- Service description (`service-desc`): <https://example.com/api>",
      error: "Extracted content appears incomplete",
    },
    declaredLinks: [{ url: "https://example.com/api", relations: ["service-desc"] }],
    nonRecoverable: false,
    activity: completed,
  });
  const empty = await runHttpTransport(
    "https://example.com/empty",
    typed(html(""), "application/xhtml+xml"),
  );
  assert.deepEqual(empty.content, {
    url: "https://example.com/empty",
    title: "Doc Title",
    content: "",
    error: "Could not extract readable content from HTML structure",
  });
});

function staticExtractor(
  id: string,
  extracted: { title: string; content: string } | null,
  onMatch: (ctx: ContentExtractorContext) => boolean = () => true,
): Parameters<WebAccessScope["registerContentExtractor"]>[0] {
  return {
    id,
    priority: 1,
    stage: "response",
    match: onMatch,
    extract: (ctx) =>
      Promise.resolve(extracted ? { url: ctx.url, ...extracted, error: null } : null),
  };
}

test("custom response extractors see response context and may decline", async () => {
  const seen: ContentExtractorContext[] = [];
  const record = (ctx: ContentExtractorContext) => {
    seen.push(ctx);
    return true;
  };
  const json = await runHttpTransport(
    "https://example.com/data.json",
    typed("{}", "application/json"),
    {},
    (scope) =>
      scope.registerContentExtractor(
        staticExtractor("json", { title: "json", content: "custom" }, record),
      ),
  );
  assert.deepEqual(json.content, {
    url: "https://example.com/data.json",
    title: "json",
    content: "custom",
    error: null,
  });
  assert.deepEqual(json.activity, { status: null, done: false });
  assert.equal(seen[0]?.stage, "response");
  assert.equal(seen[0]?.contentType, "application/json");
  assert.equal(seen[0]?.mimeType, "application/json");
  assert.equal(seen[0]?.maxResponseSize, 5 * 1024 * 1024);
  assert.equal(seen[0]?.html, undefined);
  assert.match(seen[0]?.activityId ?? "", /^act-\d+$/);
  const declined = await runHttpTransport(
    "https://example.com/data.json",
    typed('{"a":1}', "application/json"),
    {},
    (scope) => scope.registerContentExtractor(staticExtractor("json", null)),
  );
  assert.deepEqual(declined.content, {
    url: "https://example.com/data.json",
    title: "data.json",
    content: '{"a":1}',
    error: null,
  });
  assert.deepEqual(declined.activity, completed);
});

test("custom HTML and PDF extractors run before the built-in fallbacks", async () => {
  const seen: ContentExtractorContext[] = [];
  const htmlRun = await runHttpTransport(
    "https://example.com/page",
    typed(html("<p>x</p>", SERVICE_DOC_LINK), "text/html"),
    {},
    (scope) =>
      scope.registerContentExtractor(
        staticExtractor("custom-html", { title: "custom", content: "custom html" }, (ctx) => {
          seen.push(ctx);
          return Boolean(ctx.html);
        }),
      ),
  );
  assert.deepEqual(htmlRun.content, {
    url: "https://example.com/page",
    title: "custom",
    content: "custom html",
    error: null,
  });
  assert.deepEqual(htmlRun.declaredLinks, SERVICE_DOC);
  assert.equal(seen[0]?.documentTitle, "Doc Title");
  assert.deepEqual(seen[0]?.declaredLinks, SERVICE_DOC);
  const pdfRun = await runHttpTransport(
    "https://example.com/doc.pdf",
    typed("%PDF-1.4", "application/pdf"),
    {},
    (scope) =>
      scope.registerContentExtractor(
        staticExtractor("custom-pdf", { title: "pdf", content: "custom pdf" }, (ctx) => {
          seen.push(ctx);
          return true;
        }),
      ),
  );
  assert.deepEqual(pdfRun.content, {
    url: "https://example.com/doc.pdf",
    title: "pdf",
    content: "custom pdf",
    error: null,
  });
  assert.equal(seen[1]?.maxResponseSize, 20 * 1024 * 1024);
  const pdfDeclined = await runHttpTransport(
    "https://example.com/doc.pdf",
    typed("%PDF-1.4 tail", "application/pdf"),
    {},
    (scope) => {
      scope.extractors.delete("pdf");
      scope.registerContentExtractor(staticExtractor("custom-pdf", null));
    },
  );
  assert.deepEqual(pdfDeclined.content, {
    url: "https://example.com/doc.pdf",
    title: "doc.pdf",
    content: "%PDF-1.4 tail",
    error: null,
  });
  assert.deepEqual(pdfDeclined.activity, completed);
});

function rejectOnAbort(message: string): Respond {
  return (_input, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new Error(message));
      });
    });
}

test("HTTP transport turns fetch failures and aborts into settled results", async () => {
  const url = "https://example.com/a";
  const failures: [Respond, string, TransportRun["activity"]][] = [
    [
      () => Promise.reject(new Error("socket hang up")),
      "socket hang up",
      { status: null, error: "socket hang up", done: true },
    ],
    [
      () => Promise.reject(new Error("The operation was aborted")),
      "The operation was aborted",
      { status: 0, done: true },
    ],
  ];
  for (const [respond, error, activity] of failures) {
    assert.deepEqual(await runHttpTransport(url, respond), {
      content: failed(url, error),
      declaredLinks: [],
      nonRecoverable: false,
      activity,
    });
  }
  const timedOut = await runHttpTransport(url, rejectOnAbort("This operation was aborted"), {
    timeoutMs: 20,
  });
  assert.deepEqual(timedOut.content, failed(url, "This operation was aborted"));
  assert.deepEqual(timedOut.activity, { status: 0, done: true });
  const outer = new AbortController();
  setTimeout(() => {
    outer.abort();
  }, 20);
  const aborted = await runHttpTransport(url, rejectOnAbort("outer aborted"), {
    signal: outer.signal,
  });
  assert.deepEqual(aborted.content, failed(url, "outer aborted"));
  assert.deepEqual(aborted.activity, { status: 0, done: true });
});

test("raw mode keeps text bodies with status and mime type", async () => {
  const run = await runHttpTransport(
    "https://example.com/a",
    () =>
      new Response("# Raw\nbody", { status: 404, headers: { "content-type": "text/markdown" } }),
    { mode: "raw" },
  );
  assert.deepEqual(run.content, {
    url: "https://example.com/a",
    title: "Raw",
    content: "# Raw\nbody",
    error: null,
    mimeType: "text/markdown",
    status: 404,
  });
  assert.deepEqual(run.activity, { status: 404, done: true });
});

test("PDF and image gates follow the web search configuration", async () => {
  await useWebSearchConfig({ pdf: { enabled: false }, image: { enabled: false } });
  assert.deepEqual(
    await runHttpTransport("https://example.com/doc.pdf", typed("%PDF", "application/pdf")),
    {
      content: failed("https://example.com/doc.pdf", "PDF extraction is disabled by pdf.enabled", {
        mimeType: "application/pdf",
        status: 200,
      }),
      declaredLinks: [],
      nonRecoverable: true,
      activity: completed,
    },
  );
  const image = "https://example.com/img/pic.png";
  assert.deepEqual(await runHttpTransport(image, typed("png", "image/png")), {
    content: failed(image, "Image fetching is disabled by image.enabled", {
      mimeType: "image/png",
      status: 200,
    }),
    declaredLinks: [],
    nonRecoverable: true,
    activity: completed,
  });
  await useWebSearchConfig({ pdf: { maxSizeMB: 1 } });
  const limited = await runHttpTransport(
    "https://example.com/doc.pdf",
    typed("x", "application/pdf", { "content-length": String(2 * 1024 * 1024) }),
  );
  assert.deepEqual(
    limited.content,
    failed("https://example.com/doc.pdf", "PDF exceeds configured pdf.maxSizeMB limit (1 MB)"),
  );
  await useWebSearchConfig({});
});
