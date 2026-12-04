import assert from "node:assert/strict";
import { test } from "node:test";
import { withNpmConfigProxyAliases, type ProxyEnvironment } from "../src/proxy-env.ts";

const STANDARD_NAMES = [
  "http_proxy",
  "HTTP_PROXY",
  "https_proxy",
  "HTTPS_PROXY",
  "all_proxy",
  "ALL_PROXY",
  "no_proxy",
  "NO_PROXY",
] as const;

type StandardName = (typeof STANDARD_NAMES)[number];

interface AliasCase {
  name: string;
  env: ProxyEnvironment;
  expected: Partial<Record<StandardName, string>>;
}

const CASES: readonly AliasCase[] = [
  { name: "no proxy variables", env: { PATH: "/bin" }, expected: {} },
  {
    name: "npm_config_<proto>_proxy beats <proto>_proxy",
    env: { npm_config_https_proxy: "http://npm-https:1", HTTPS_PROXY: "http://std-https:2" },
    expected: { https_proxy: "http://npm-https:1", HTTPS_PROXY: "http://npm-https:1" },
  },
  {
    name: "<proto>_proxy beats npm_config_proxy",
    env: { HTTP_PROXY: "http://std-http:1", npm_config_proxy: "http://npm:2" },
    expected: {
      http_proxy: "http://std-http:1",
      HTTP_PROXY: "http://std-http:1",
      https_proxy: "http://npm:2",
      HTTPS_PROXY: "http://npm:2",
      all_proxy: "http://npm:2",
      ALL_PROXY: "http://npm:2",
    },
  },
  {
    name: "npm_config_proxy beats all_proxy",
    env: { npm_config_proxy: "http://npm:2", all_proxy: "socks5://all:3" },
    expected: {
      http_proxy: "http://npm:2",
      HTTP_PROXY: "http://npm:2",
      https_proxy: "http://npm:2",
      HTTPS_PROXY: "http://npm:2",
      all_proxy: "http://npm:2",
      ALL_PROXY: "http://npm:2",
    },
  },
  {
    name: "all_proxy alone covers http and https",
    env: { ALL_PROXY: "socks5://all:3" },
    expected: {
      http_proxy: "socks5://all:3",
      HTTP_PROXY: "socks5://all:3",
      https_proxy: "socks5://all:3",
      HTTPS_PROXY: "socks5://all:3",
      all_proxy: "socks5://all:3",
      ALL_PROXY: "socks5://all:3",
    },
  },
  {
    name: "lower case is read before upper case",
    env: { https_proxy: "http://lower:1", HTTPS_PROXY: "http://upper:2" },
    expected: { https_proxy: "http://lower:1", HTTPS_PROXY: "http://lower:1" },
  },
  {
    name: "an empty lower-case value falls through to upper case",
    env: { http_proxy: "", HTTP_PROXY: "http://upper:2" },
    expected: { http_proxy: "http://upper:2", HTTP_PROXY: "http://upper:2" },
  },
  {
    name: "upper-case npm_config alias",
    env: { NPM_CONFIG_HTTPS_PROXY: "http://npm-upper:4", https_proxy: "http://std:5" },
    expected: { https_proxy: "http://npm-upper:4", HTTPS_PROXY: "http://npm-upper:4" },
  },
  {
    name: "npm_config_no_proxy beats no_proxy",
    env: { npm_config_no_proxy: "internal.example", NO_PROXY: "other.example" },
    expected: { no_proxy: "internal.example", NO_PROXY: "internal.example" },
  },
  {
    name: "no_proxy alone is mirrored to both cases",
    env: { NO_PROXY: "*" },
    expected: { no_proxy: "*", NO_PROXY: "*" },
  },
];

for (const aliasCase of CASES) {
  test(`proxy aliases: ${aliasCase.name}`, () => {
    const before = { ...aliasCase.env };
    const aliased = withNpmConfigProxyAliases(aliasCase.env);
    for (const name of STANDARD_NAMES) {
      assert.equal(aliased[name], aliasCase.expected[name] ?? aliasCase.env[name], name);
    }
    for (const [name, value] of Object.entries(aliasCase.env)) {
      if (!STANDARD_NAMES.some((standard) => standard === name))
        assert.equal(aliased[name], value, name);
    }
    assert.deepEqual(aliasCase.env, before);
    assert.notEqual(aliased, aliasCase.env);
  });
}
