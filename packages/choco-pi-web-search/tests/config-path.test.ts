import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  getLegacyWebSearchConfigPaths,
  getWebSearchAgentDir,
  getWebSearchConfigDir,
} from "../utils.ts";

const exaUrl = new URL("../exa.ts", import.meta.url).href;
const kagiUrl = new URL("../kagi.ts", import.meta.url).href;

function run(script: string, env: Readonly<Record<string, string>>) {
  return spawnSync(process.execPath, ["--input-type=module"], {
    input: script,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

test("PI_CODING_AGENT_DIR owns settings and the only legacy web-search.json path", () => {
  const env = { PI_CODING_AGENT_DIR: "/agent", XDG_CONFIG_HOME: "/xdg" };
  assert.equal(getWebSearchAgentDir(env, "/home/user"), "/agent");
  assert.deepEqual(getLegacyWebSearchConfigPaths(env, "/home/user"), [
    join("/agent", "web-search.json"),
  ]);
});

test("retained providers read credentials from the shared config path", async () => {
  const root = await mkdtemp(join(tmpdir(), "choco-pi-config-providers-"));
  await writeFile(
    join(root, "settings.json"),
    JSON.stringify({
      chocoPi: { webSearch: { exaApiKey: "exa-config", kagiApiKey: "kagi-config" } },
    }),
  );
  const result = run(
    `
		let exaKey;
		globalThis.fetch = async (_url, init) => {
			exaKey = init.headers['x-api-key'];
			return new Response(JSON.stringify({ answer: 'ok', citations: [] }), { status: 200 });
		};
		const exa = await import(${JSON.stringify(exaUrl)});
		const kagi = await import(${JSON.stringify(kagiUrl)});
		await exa.searchWithExa('query');
		console.log(JSON.stringify({ exaKey, kagi: kagi.isKagiAvailable() }));
	`,
    { PI_CODING_AGENT_DIR: root, EXA_API_KEY: "", KAGI_API_KEY: "" },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.trim()), { exaKey: "exa-config", kagi: true });
});

test("legacy web-search.json paths follow the former resolution order", () => {
  assert.deepEqual(getLegacyWebSearchConfigPaths({ XDG_CONFIG_HOME: "/xdg" }, "/home/user"), [
    join("/xdg", "pi", "web-search.json"),
    join("/home/user", ".pi", "web-search.json"),
  ]);
  assert.deepEqual(getLegacyWebSearchConfigPaths({}, "/home/user"), [
    join("/home/user", ".pi", "web-search.json"),
  ]);
  assert.equal(getWebSearchAgentDir({}, "/home/user"), join("/home/user", ".pi", "agent"));
  const standalone = { CHOCO_PI_STANDALONE: "1", CHOCO_PI_HOME: "/choco", XDG_CONFIG_HOME: "/xdg" };
  assert.deepEqual(getLegacyWebSearchConfigPaths(standalone, "/home/user"), [
    join("/choco", "agent", "web-search.json"),
  ]);
  assert.equal(getWebSearchAgentDir(standalone, "/home/user"), join("/choco", "agent"));
});

test("standalone web-search config never falls back to XDG pi or ~/.pi", () => {
  const standalone = { CHOCO_PI_STANDALONE: "1", CHOCO_PI_HOME: "/choco", XDG_CONFIG_HOME: "/xdg" };
  assert.equal(getWebSearchConfigDir(standalone, "/home/user"), join("/choco", "agent"));
  assert.equal(
    getWebSearchConfigDir({ ...standalone, PI_CODING_AGENT_DIR: "/choco/agent" }, "/home/user"),
    "/choco/agent",
  );
});

test("legacy web-search config keeps the XDG pi and ~/.pi fallbacks", () => {
  assert.equal(
    getWebSearchConfigDir({ XDG_CONFIG_HOME: "/xdg" }, "/home/user"),
    join("/xdg", "pi"),
  );
  assert.equal(getWebSearchConfigDir({}, "/home/user"), join("/home/user", ".pi"));
  assert.equal(getWebSearchConfigDir({ PI_CODING_AGENT_DIR: "/agent" }, "/home/user"), "/agent");
});
