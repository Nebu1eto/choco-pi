import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { requestUrl, settle } from "./test-support.ts";

const root = await mkdtemp(join(tmpdir(), "choco-pi-legacy-search-"));
process.env.PI_CODING_AGENT_DIR = root;
const originalFetch = globalThis.fetch;
const savedEnv = new Map(
  ["OPENAI_API_KEY", "EXA_API_KEY", "KAGI_API_KEY"].map((name) => [name, process.env[name]]),
);
const { saveWebSearchConfig } = await import("../config-loader.ts");
const { search } = await import("../gemini-search.ts");
type SearchOptionsInput = NonNullable<Parameters<typeof search>[1]>;

after(async () => {
  globalThis.fetch = originalFetch;
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(root, { recursive: true, force: true });
});

type Mode = "ok" | "fail" | "quota" | "auth" | "down";

interface Scenario {
  name: string;
  modes: { openai: Mode; exa: Mode; kagi: Mode };
  options: SearchOptionsInput;
  config?: Parameters<typeof saveWebSearchConfig>[0];
  withoutKeys?: string[];
}

const SUCCESS_BODIES = new Map([
  [
    "openai",
    {
      output: [
        {
          type: "message",
          content: [
            {
              type: "output_text",
              text: "OpenAI answer",
              annotations: [{ type: "url_citation", url: "https://shared.test/", title: "Shared" }],
            },
          ],
        },
      ],
    },
  ],
  [
    "exa",
    {
      results: [
        { url: "https://shared.test/", title: "Shared", text: "exa shared text" },
        { url: "https://exa.test/", title: "Exa only", text: "exa text" },
      ],
    },
  ],
  [
    "kagi",
    {
      data: [
        { t: 0, url: "https://kagi.test/", title: "Kagi only", snippet: "kagi snippet" },
        { t: 0, url: "https://shared.test/", title: "Shared", snippet: "dup" },
      ],
    },
  ],
]);

function providerFor(url: string): "openai" | "exa" | "kagi" | null {
  if (url.includes("openai.com")) return "openai";
  if (url.includes("exa.ai")) return "exa";
  if (url.includes("kagi.com")) return "kagi";
  return null;
}

const STATUS_BY_MODE = new Map<Mode, number>([
  ["fail", 500],
  ["quota", 429],
  ["auth", 401],
]);

function respond(provider: "openai" | "exa" | "kagi", mode: Mode): Response {
  if (mode === "down") throw new TypeError("fetch failed");
  const status = STATUS_BY_MODE.get(mode);
  if (status !== undefined) return new Response(provider + " exploded", { status });
  return Response.json(SUCCESS_BODIES.get(provider));
}

const SCENARIOS: Scenario[] = [
  { name: "all ok", modes: { openai: "ok", exa: "ok", kagi: "ok" }, options: { provider: "all" } },
  {
    name: "all partial",
    modes: { openai: "fail", exa: "ok", kagi: "down" },
    options: { provider: "all" },
  },
  {
    name: "all failed",
    modes: { openai: "fail", exa: "quota", kagi: "auth" },
    options: { provider: "all" },
  },
  {
    name: "selected providers",
    modes: { openai: "ok", exa: "ok", kagi: "fail" },
    options: { provider: ["exa", "kagi"] },
  },
  { name: "auto openai", modes: { openai: "ok", exa: "ok", kagi: "ok" }, options: {} },
  { name: "auto exa", modes: { openai: "fail", exa: "ok", kagi: "ok" }, options: {} },
  { name: "auto kagi", modes: { openai: "fail", exa: "fail", kagi: "ok" }, options: {} },
  { name: "auto failed", modes: { openai: "fail", exa: "fail", kagi: "down" }, options: {} },
  {
    name: "auto recency skips openai",
    modes: { openai: "ok", exa: "ok", kagi: "ok" },
    options: { recencyFilter: "week" },
  },
  {
    name: "auto without kagi or openai keys",
    modes: { openai: "ok", exa: "fail", kagi: "ok" },
    options: {},
    withoutKeys: ["OPENAI_API_KEY", "KAGI_API_KEY"],
  },
  {
    name: "explicit kagi",
    modes: { openai: "ok", exa: "ok", kagi: "ok" },
    options: { provider: "kagi" },
  },
  {
    name: "routing falls back on quota",
    modes: { openai: "quota", exa: "ok", kagi: "ok" },
    options: {},
    config: { searchRouting: { providers: ["openai", "kagi", "exa"] } },
  },
  {
    name: "routing stops on auth",
    modes: { openai: "auth", exa: "ok", kagi: "ok" },
    options: {},
    config: { searchRouting: { providers: ["openai", "kagi"] } },
  },
  {
    name: "priority continues past auth",
    modes: { openai: "auth", exa: "ok", kagi: "ok" },
    options: {},
    config: { priority: ["openai", "kagi"] },
  },
  {
    name: "routing exhausted",
    modes: { openai: "down", exa: "fail", kagi: "down" },
    options: {},
    config: { searchRouting: { providers: ["synthetic", "openai", "kagi"] } },
    withoutKeys: ["OPENAI_API_KEY"],
  },
  {
    name: "routing restricted fallback kinds",
    modes: { openai: "down", exa: "ok", kagi: "ok" },
    options: {},
    config: { searchRouting: { providers: ["openai", "kagi"], fallbackOn: ["quota"] } },
  },
];

async function runScenario(scenario: Scenario): Promise<string> {
  process.env.OPENAI_API_KEY = "sk-legacy-test";
  process.env.EXA_API_KEY = "exa-legacy-test";
  process.env.KAGI_API_KEY = "kagi-legacy-test";
  for (const name of scenario.withoutKeys ?? []) delete process.env[name];
  await saveWebSearchConfig(scenario.config ?? {}, ["searchRouting", "priority"]);
  if (scenario.config) await saveWebSearchConfig(scenario.config);
  globalThis.fetch = (input) =>
    settle(() => {
      const provider = providerFor(requestUrl(input));
      if (!provider) return new Response("unexpected", { status: 418 });
      return respond(provider, scenario.modes[provider]);
    });
  try {
    return JSON.stringify(await search("legacy query", scenario.options));
  } catch (cause) {
    return "error: " + (cause instanceof Error ? cause.name + ": " + cause.message : String(cause));
  }
}

test("legacy search routing without a host session", async (t) => {
  const outcomes = new Map<string, string>();
  for (const scenario of SCENARIOS) outcomes.set(scenario.name, await runScenario(scenario));
  t.assert.snapshot(Object.fromEntries(outcomes));
});
