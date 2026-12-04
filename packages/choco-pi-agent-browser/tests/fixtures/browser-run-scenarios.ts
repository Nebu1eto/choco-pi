import type { FakeResponse, RunScenario } from "./browser-run-harness.ts";

export interface BrowserRunScenario {
  name: string;
  steps: RunScenario[];
}

type FixtureValue =
  | boolean
  | null
  | number
  | string
  | FixtureValue[]
  | { [key: string]: FixtureValue };

function ok(data: FixtureValue): string {
  return JSON.stringify({ data, success: true });
}

function failure(error: string): string {
  return JSON.stringify({ error, success: false });
}

function respond(match: string[], data: FixtureValue): FakeResponse {
  return { match, stdout: ok(data) };
}

function reject(match: string[], error: string): FakeResponse {
  return { exitCode: 1, match, stdout: failure(error) };
}

const EXAMPLE_URL = "https://example.com/";
const pageUrl = respond(["get", "url"], { url: EXAMPLE_URL });
const pageTitle = respond(["get", "title"], { title: "Example" });
const openExample = respond(["open"], { title: "Example", url: EXAMPLE_URL });
const interactiveSnapshot = respond(["snapshot"], {
  origin: EXAMPLE_URL,
  refs: {
    e1: { name: "Go", role: "button" },
    e2: { name: "Email", role: "textbox" },
  },
  snapshot: '- button "Go" [ref=e1]\n- textbox "Email" [ref=e2]',
});
const tabList = respond(["tab", "list"], {
  tabs: [{ active: true, index: 0, title: "Example", url: EXAMPLE_URL }],
});
const livePage = [pageUrl, pageTitle, tabList];
const driftedTabList = respond(["tab", "list"], {
  tabs: [
    { active: false, index: 0, title: "Example", url: EXAMPLE_URL },
    { active: true, index: 1, title: "", url: "about:blank" },
  ],
});

function openStep(...responses: FakeResponse[]): RunScenario {
  return {
    params: { args: ["open", EXAMPLE_URL] },
    responses: [...responses, openExample, ...livePage],
  };
}

function step(args: string[], ...responses: FakeResponse[]): RunScenario {
  return { params: { args }, responses: [...responses, ...livePage] };
}

export const browserRunScenarios: BrowserRunScenario[] = [
  {
    name: "managed session lifecycle",
    steps: [
      openStep(),
      step(["snapshot", "-i"], interactiveSnapshot),
      step(["click", "@e1"], respond(["click"], { clicked: "@e1" }), interactiveSnapshot),
      step(
        ["fill", "@e2", "user@example.com"],
        respond(["fill"], { filled: "@e2" }),
        interactiveSnapshot,
      ),
      step(["get", "url"]),
      step(["close"], respond(["close"], { closed: true })),
      step(["get", "title"]),
    ],
  },
  {
    name: "upstream command failure",
    steps: [
      {
        params: { args: ["open", "https://nope.invalid/"] },
        responses: [reject(["open"], "net::ERR_NAME_NOT_RESOLVED at https://nope.invalid/")],
      },
    ],
  },
  {
    name: "malformed upstream output",
    steps: [
      {
        params: { args: ["open", EXAMPLE_URL] },
        responses: [{ match: ["open"], stdout: "not json" }],
      },
    ],
  },
  {
    name: "batch with nested close",
    steps: [
      openStep(),
      {
        params: {
          args: ["batch"],
          stdin: JSON.stringify([["get", "title"], ["snapshot", "-i"], ["close"]]),
        },
        responses: [
          respond(
            ["batch"],
            [
              { command: ["get", "title"], result: { title: "Example" }, success: true },
              {
                command: ["snapshot", "-i"],
                result: {
                  origin: EXAMPLE_URL,
                  refs: { e1: { name: "Go", role: "button" } },
                  snapshot: '- button "Go" [ref=e1]',
                },
                success: true,
              },
              { command: ["close"], result: { closed: true }, success: true },
            ],
          ),
        ],
      },
    ],
  },
  {
    name: "batch with failing step",
    steps: [
      openStep(),
      {
        params: {
          args: ["batch", "--bail"],
          stdin: JSON.stringify([
            ["click", "#missing"],
            ["get", "title"],
          ]),
        },
        responses: [
          {
            exitCode: 1,
            match: ["batch"],
            stdout: JSON.stringify({
              data: [
                {
                  command: ["click", "#missing"],
                  error: "Element not found: #missing",
                  success: false,
                },
              ],
              error: "Batch step 1 failed",
              success: false,
            }),
          },
        ],
      },
    ],
  },
  {
    name: "eval with stdin",
    steps: [
      openStep(),
      {
        params: { args: ["eval", "--stdin"], stdin: "document.title" },
        responses: [respond(["eval"], { result: "Example" }), ...livePage],
      },
      {
        params: { args: ["eval", "--stdin"], stdin: "() => document.title" },
        responses: [respond(["eval"], { result: {} }), ...livePage],
      },
    ],
  },
  {
    name: "allowed domains violation",
    steps: [
      {
        params: { args: ["--allowed-domains", "example.com", "open", "https://other.test/"] },
        responses: [
          respond(["open"], { title: "Other", url: "https://other.test/" }),
          respond(["get", "url"], { url: "https://other.test/" }),
          respond(["get", "title"], { title: "Other" }),
        ],
      },
    ],
  },
  {
    name: "network routes and requests",
    steps: [
      openStep(),
      step(
        ["network", "route", "**/api/*", "--abort"],
        respond(["network", "route"], { routed: "**/api/*" }),
      ),
      step(
        ["network", "requests"],
        respond(["network", "requests"], {
          requests: [
            { method: "GET", status: 200, url: "https://example.com/api/items" },
            { method: "GET", status: 200, url: "https://cdn.example.net/app.js" },
          ],
        }),
      ),
      step(
        ["network", "requests", "--current-origin"],
        respond(["network", "requests"], {
          requests: [
            { method: "GET", status: 200, url: "https://example.com/api/items" },
            { method: "GET", status: 200, url: "https://cdn.example.net/app.js" },
          ],
        }),
      ),
      step(["network", "unroute"], respond(["network", "unroute"], { unrouted: true })),
    ],
  },
  {
    name: "qa preset",
    steps: [
      {
        params: {
          qa: {
            check_console: true,
            check_errors: true,
            expected_text: "Example",
            url: EXAMPLE_URL,
          },
        },
        responses: [
          respond(
            ["batch"],
            [
              {
                command: ["open", EXAMPLE_URL],
                result: { title: "Example", url: EXAMPLE_URL },
                success: true,
              },
              { command: ["wait", "--load", "load"], result: { waited: true }, success: true },
              {
                command: ["get", "text", "body"],
                result: { text: "Example Domain" },
                success: true,
              },
              {
                command: ["console"],
                result: { messages: [{ text: "boom", type: "error" }] },
                success: true,
              },
              { command: ["errors"], result: { errors: [] }, success: true },
            ],
          ),
          ...livePage,
        ],
      },
    ],
  },
  {
    name: "semantic action and job",
    steps: [
      openStep(),
      {
        params: { semantic_action: { action: "click", locator: "text", value: "Go" } },
        responses: [respond(["find"], { clicked: true }), ...livePage],
      },
      {
        params: {
          semantic_action: {
            action: "fill",
            locator: "label",
            text: "a@example.com",
            value: "Email",
          },
        },
        responses: [respond(["find"], { filled: true }), ...livePage],
      },
      {
        params: {
          job: {
            steps: [
              { action: "open", url: EXAMPLE_URL },
              { action: "click", selector: "#go" },
              { action: "assert_text", text: "Example" },
            ],
          },
        },
        responses: [
          respond(
            ["batch"],
            [
              {
                command: ["open", EXAMPLE_URL],
                result: { title: "Example", url: EXAMPLE_URL },
                success: true,
              },
              { command: ["click", "#go"], result: { clicked: "#go" }, success: true },
              { command: ["wait", "--text", "Example"], result: { waited: true }, success: true },
            ],
          ),
          ...livePage,
        ],
      },
    ],
  },
  {
    name: "fresh session replaces managed session",
    steps: [
      openStep(),
      {
        params: { args: ["open", "https://example.org/"], session_mode: "fresh" },
        responses: [
          respond(["open"], { title: "Org", url: "https://example.org/" }),
          respond(["close"], { closed: true }),
          respond(["get", "url"], { url: "https://example.org/" }),
          respond(["get", "title"], { title: "Org" }),
        ],
      },
      step(["close", "--all"], respond(["close"], { closed: true })),
    ],
  },
  {
    name: "screenshot artifact missing",
    steps: [
      openStep(),
      step(["screenshot", "shot.png"], respond(["screenshot"], { path: "shot.png" })),
    ],
  },
  {
    name: "tab lifecycle and about blank drift",
    steps: [
      openStep(),
      step(["tab", "new"], respond(["tab", "new"], { index: 1, url: "about:blank" })),
      step(["tab", "close"], respond(["tab", "close"], { closed: 1 })),
      step(
        ["click", "#somewhere"],
        respond(["click"], { clicked: "#somewhere" }),
        respond(["get", "url"], { url: "about:blank" }),
      ),
    ],
  },
  {
    name: "scroll variants",
    steps: [
      openStep(),
      step(
        ["scroll", "down", "800", "--smooth"],
        respond(["scroll"], { scrolled: true }),
        respond(["eval"], {
          result: {
            innerHeight: 800,
            innerWidth: 1200,
            scrollHeight: 800,
            scrollWidth: 1200,
            scrollX: 0,
            scrollY: 0,
          },
        }),
      ),
      step(
        ["scroll", "down", "300"],
        respond(["eval"], { result: { scrolled: true, before: 0, after: 300 } }),
      ),
      step(
        ["scroll", "#list", "down", "200"],
        respond(["eval"], { result: { found: true, scrolled: true, before: 0, after: 200 } }),
      ),
    ],
  },
  {
    name: "process timeout with partial progress",
    steps: [
      openStep(),
      {
        params: { args: ["wait", "--text", "Never"], timeout_ms: 1_000 },
        responses: [{ delayMs: 3_000, match: ["wait"], stdout: ok({ waited: true }) }, ...livePage],
      },
    ],
  },
  {
    name: "stream enable noop and trace ownership",
    steps: [
      openStep(),
      step(["stream", "enable"], {
        match: ["stream", "enable"],
        stdout: failure("Stream already enabled."),
      }),
      step(["stream", "disable"], reject(["stream", "disable"], "Stream not enabled")),
      step(["trace", "start"], respond(["trace", "start"], { started: true })),
      step(["profiler", "start"], respond(["profiler", "start"], { started: true })),
      step(["trace", "stop", "trace.zip"], respond(["trace", "stop"], { path: "trace.zip" })),
    ],
  },
  {
    name: "get text visibility and record warnings",
    steps: [
      openStep(),
      step(
        ["get", "text", "#main"],
        respond(["get", "text"], { text: "" }),
        respond(["eval"], { result: { candidates: [] } }),
      ),
      step(["record", "start", "out.webm"], respond(["record", "start"], { recording: true })),
      step(["record", "stop"], respond(["record", "stop"], { path: "out.webm" })),
    ],
  },
  {
    name: "explicit caller-owned session",
    steps: [
      {
        params: { args: ["--session", "mine", "open", EXAMPLE_URL] },
        responses: [openExample, ...livePage],
      },
      { params: { args: ["--session", "mine", "get", "title"] }, responses: [...livePage] },
      {
        params: { args: ["--session", "mine", "click", "#go"] },
        responses: [respond(["click"], { clicked: "#go" }), ...livePage],
      },
    ],
  },
  {
    name: "back navigation failure reverification",
    steps: [
      openStep(),
      step(
        ["back"],
        reject(["back"], "Navigation failed"),
        respond(["get", "url"], { url: "https://example.com/previous" }),
      ),
      step(["reload"], respond(["reload"], { reloaded: true })),
    ],
  },
  {
    name: "snapshot search filter",
    steps: [
      openStep(),
      step(["snapshot", "-i", "--search", "Go"], interactiveSnapshot),
      step(["snapshot", "--filter", "role=button"], interactiveSnapshot),
    ],
  },
  {
    name: "plain text inspection and help",
    steps: [
      step(["--help"]),
      step(["open", "--help"]),
      step(["session", "list"], respond(["session", "list"], { sessions: [] })),
    ],
  },
  {
    name: "source lookups",
    steps: [
      openStep(),
      {
        params: { source_lookup: { selector: "#go" } },
        responses: [
          respond(["eval"], { result: { found: true, candidates: [] } }),
          respond(["batch"], []),
          ...livePage,
        ],
      },
      {
        params: { network_source_lookup: { filter: "api" } },
        responses: [
          respond(["network", "requests"], {
            requests: [{ method: "GET", status: 500, url: "https://example.com/api/items" }],
          }),
          respond(["batch"], []),
          ...livePage,
        ],
      },
    ],
  },
  {
    name: "tab drift pinning",
    steps: [
      openStep(),
      step(
        ["click", "#somewhere"],
        respond(["click"], { clicked: "#somewhere" }),
        respond(["get", "url"], { url: "about:blank" }),
        driftedTabList,
        respond(["tab", "0"], { selected: 0 }),
      ),
      step(
        ["click", "#next"],
        driftedTabList,
        respond(
          ["batch"],
          [
            { command: ["tab", "0"], result: { selected: 0 }, success: true },
            { command: ["click", "#next"], result: { clicked: "#next" }, success: true },
            {
              command: ["eval"],
              result: { result: { title: "Example", url: EXAMPLE_URL } },
              success: true,
            },
          ],
        ),
      ),
      {
        params: { args: ["eval", "--stdin"], stdin: "document.title" },
        responses: [
          driftedTabList,
          respond(["tab", "0"], { selected: 0 }),
          respond(["eval"], { result: "Example" }),
          ...livePage,
        ],
      },
      step(
        ["get", "text", "#main"],
        driftedTabList,
        respond(["batch"], [{ command: ["tab", "0"], error: "Tab not found", success: false }]),
      ),
    ],
  },
  {
    name: "snapshot diff and viewport",
    steps: [
      openStep(),
      step(["snapshot", "-i"], interactiveSnapshot),
      step(
        ["snapshot", "-i", "--diff"],
        respond(["snapshot"], {
          origin: EXAMPLE_URL,
          refs: {
            e1: { name: "Go now", role: "button" },
            e3: { name: "Help", role: "link" },
          },
          snapshot: '- button "Go now" [ref=e1]\n- link "Help" [ref=e3]',
        }),
      ),
      step(
        ["snapshot", "-i", "--viewport"],
        interactiveSnapshot,
        respond(["eval"], {
          result: {
            containerCount: 1,
            containers: [{ id: "0:div", scrollLeft: 0, scrollTop: 40 }],
            innerHeight: 800,
            innerWidth: 1200,
            scrollHeight: 2400,
            scrollWidth: 1200,
            scrollX: 0,
            scrollY: 120,
          },
        }),
      ),
      step(["snapshot", "-i", "--search", "nothing-matches"], interactiveSnapshot),
    ],
  },
  {
    name: "direct anchor download",
    steps: [
      {
        params: { args: ["open", "http://127.0.0.1:8123/"] },
        responses: [
          respond(["open"], { title: "Local", url: "http://127.0.0.1:8123/" }),
          respond(["get", "url"], { url: "http://127.0.0.1:8123/" }),
          respond(["get", "title"], { title: "Local" }),
        ],
      },
      {
        params: { args: ["download", "#report", "files/report.txt"] },
        responses: [
          respond(["eval"], {
            result: {
              bodyBase64: "cmVwb3J0IGJvZHk=",
              contentType: "text/plain",
              download: "report.txt",
              href: "http://127.0.0.1:8123/report.txt",
              pageUrl: "http://127.0.0.1:8123/",
              responseUrl: "http://127.0.0.1:8123/report.txt",
              sizeBytes: 11,
              status: "fetched-anchor",
            },
          }),
          respond(["get", "url"], { url: "http://127.0.0.1:8123/" }),
        ],
      },
      {
        params: { args: ["download", "#remote", "files/remote.txt"] },
        responses: [
          respond(["eval"], {
            result: {
              href: "https://cdn.example.net/x",
              pageUrl: "http://127.0.0.1:8123/",
              status: "not-same-origin",
            },
          }),
          respond(["download"], { path: "files/remote.txt" }),
          respond(["get", "url"], { url: "http://127.0.0.1:8123/" }),
        ],
      },
    ],
  },
];
