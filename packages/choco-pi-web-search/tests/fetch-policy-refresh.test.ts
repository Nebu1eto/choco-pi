import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { settle } from "./test-support.ts";

const ENV_KEYS = ["PI_CODING_AGENT_DIR", "XDG_CONFIG_HOME"] as const;
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
const root = await mkdtemp(join(tmpdir(), "pi-fetch-policy-refresh-"));
process.env.PI_CODING_AGENT_DIR = root;
delete process.env.XDG_CONFIG_HOME;
const settingsPath = join(root, "settings.json");

const { extractContent } = await import("../extract.ts");

after(async () => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(root, { recursive: true, force: true });
});

function writeDenyList(deny: string[]): Promise<void> {
  const settings = { chocoPi: { webSearch: { fetchContent: { domainPolicy: { deny } } } } };
  return writeFile(settingsPath, `${JSON.stringify(settings)}\n`, "utf8");
}

const lookup = () => settle(() => [{ address: "93.184.216.34", family: 4 }]);

test("fetch_content applies a deny list edited on disk to the next request", async () => {
  let requests = 0;
  const fetch = () =>
    settle(() => {
      requests += 1;
      return new Response("body", { headers: { "content-type": "text/plain" } });
    });
  await writeDenyList([]);
  const allowed = await extractContent("https://example.com/page", undefined, {
    mode: "raw",
    lookup,
    fetch,
  });
  assert.equal(allowed.error, null);
  assert.equal(requests, 1);

  await writeDenyList(["example.com"]);
  const denied = await extractContent("https://example.com/page", undefined, {
    mode: "raw",
    lookup,
    fetch,
  });
  assert.match(denied.error ?? "", /example\.com/);
  assert.equal(requests, 1);
});
