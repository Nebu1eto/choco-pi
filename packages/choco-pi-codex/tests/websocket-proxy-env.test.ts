import assert from "node:assert/strict";
import test from "node:test";
import { resolveWebSocketProxyForTarget } from "../src/providers/openai-codex/websocket-connection.ts";

const PROXY_NAMES = [
  "all_proxy",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "npm_config_http_proxy",
  "npm_config_https_proxy",
  "npm_config_no_proxy",
  "npm_config_proxy",
].flatMap((name) => [name, name.toUpperCase()]);

interface ProxyCase {
  name: string;
  url: string;
  providerEnv?: Record<string, string>;
  processEnv?: Record<string, string>;
  expected: string | undefined;
}

const CASES: readonly ProxyCase[] = [
  { name: "no proxy configured", url: "wss://chatgpt.com/x", expected: undefined },
  {
    name: "npm_config_https_proxy alone",
    url: "wss://chatgpt.com/x",
    providerEnv: { npm_config_https_proxy: "http://npm-https:1" },
    expected: "http://npm-https:1",
  },
  {
    name: "npm_config_https_proxy wins over https_proxy",
    url: "wss://chatgpt.com/x",
    providerEnv: { https_proxy: "http://https:1", npm_config_https_proxy: "http://npm-https:1" },
    expected: "http://npm-https:1",
  },
  {
    name: "https_proxy wins over npm_config_proxy",
    url: "wss://chatgpt.com/x",
    providerEnv: { https_proxy: "http://https:1", npm_config_proxy: "http://npm:1" },
    expected: "http://https:1",
  },
  {
    name: "npm_config_proxy wins over all_proxy",
    url: "wss://chatgpt.com/x",
    providerEnv: { all_proxy: "http://all:1", npm_config_proxy: "http://npm:1" },
    expected: "http://npm:1",
  },
  {
    name: "npm_config_http_proxy for ws",
    url: "ws://chatgpt.com/x",
    providerEnv: { NPM_CONFIG_HTTP_PROXY: "http://npm-http:1" },
    expected: "http://npm-http:1",
  },
  {
    name: "npm_config_no_proxy excludes the host",
    url: "wss://chatgpt.com/x",
    providerEnv: { https_proxy: "http://https:1", npm_config_no_proxy: "chatgpt.com" },
    expected: undefined,
  },
  {
    name: "npm_config_no_proxy wins over no_proxy",
    url: "wss://chatgpt.com/x",
    providerEnv: {
      https_proxy: "http://https:1",
      no_proxy: "chatgpt.com",
      npm_config_no_proxy: "example.com",
    },
    expected: "http://https:1",
  },
  {
    name: "no_proxy wildcard suffix",
    url: "wss://api.chatgpt.com/x",
    providerEnv: { https_proxy: "http://https:1", no_proxy: ".chatgpt.com" },
    expected: undefined,
  },
  {
    name: "process npm_config_https_proxy without provider env",
    url: "wss://chatgpt.com/x",
    processEnv: { npm_config_https_proxy: "http://process-npm:1" },
    expected: "http://process-npm:1",
  },
  {
    name: "provider env overrides process env of the same name",
    url: "wss://chatgpt.com/x",
    providerEnv: { https_proxy: "http://provider:1" },
    processEnv: { HTTPS_PROXY: "http://process:1" },
    expected: "http://provider:1",
  },
];

function snapshotProxyEnv(): Map<string, string | undefined> {
  return new Map(PROXY_NAMES.map((name) => [name, process.env[name]]));
}

function restoreProxyEnv(snapshot: Map<string, string | undefined>): void {
  for (const [name, value] of snapshot) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

for (const proxyCase of CASES) {
  test(`websocket proxy resolution: ${proxyCase.name}`, async () => {
    const original = snapshotProxyEnv();
    try {
      for (const name of PROXY_NAMES) delete process.env[name];
      Object.assign(process.env, proxyCase.processEnv);
      const configured = snapshotProxyEnv();
      const proxy = await resolveWebSocketProxyForTarget(proxyCase.url, proxyCase.providerEnv);
      assert.equal(proxy, proxyCase.expected);
      assert.deepEqual(snapshotProxyEnv(), configured, "process.env is restored");
    } finally {
      restoreProxyEnv(original);
    }
  });
}
