import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { arr, nul, str, union, type Schema } from "@earendil-works/pi-schema";
import { decodeJson, openObject } from "./test-support.ts";

const authFetchUrl = new URL("../auth-fetch.ts", import.meta.url).href;
const extractUrl = new URL("../extract.ts", import.meta.url).href;
const python = process.platform === "win32" ? null : "python3";

const PolicySchema = openObject({
  work: openObject({ cache: str() }),
  trueError: str(),
  insecureError: str(),
  disallowedError: str(),
  allowed: str(),
});
const ProfileSchema = openObject({ name: str(), hosts: arr(str()) });
const FetchResultSchema = openObject({ content: str(), error: union([str(), nul()]) });
const CookieCallsSchema = openObject({
  calls: arr(openObject({ url: str(), cookie: str(), redirect: str() })),
  result: FetchResultSchema,
});
const HostedCallsSchema = openObject({ calls: arr(str()), result: FetchResultSchema });

function createCookieFixture(
  home: string,
  rows: ReadonlyArray<ReadonlyArray<string | number | null>>,
) {
  if (!python) return;
  const profileDir =
    process.platform === "darwin"
      ? join(home, "Library", "Application Support", "Google", "Chrome", "Default")
      : join(home, ".config", "google-chrome", "Default");
  const dbPath = join(profileDir, "Cookies");
  mkdirSync(profileDir, { recursive: true });
  execFileSync(python, [
    "-c",
    `
import json, sqlite3, sys
c = sqlite3.connect(sys.argv[1])
c.execute("create table meta (key text, value integer)")
c.execute("insert into meta values ('version', 24)")
c.execute("create table cookies (name text, value text, host_key text, path text, encrypted_value blob, expires_utc integer, top_frame_site_key text)")
for row in json.loads(sys.argv[2]):
    c.execute("insert into cookies values (?, ?, ?, ?, ?, ?, ?)", row)
c.commit()
c.close()
`,
    dbPath,
    JSON.stringify(rows),
  ]);
}

function writePasswordCommand(bin: string) {
  const command = process.platform === "darwin" ? "security" : "secret-tool";
  writeFileSync(join(bin, command), "#!/bin/sh\nprintf peanuts\n");
  chmodSync(join(bin, command), 0o755);
}

function runModule<Value>(
  schema: Schema<Value>,
  root: string,
  script: string,
  extraEnv: Readonly<Record<string, string>> = {},
): Value {
  const env = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    PI_CODING_AGENT_DIR: root,
    PI_ALLOW_BROWSER_COOKIES: "1",
    ...extraEnv,
  };
  const child = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module"], {
    input: script,
    encoding: "utf8",
    env,
    maxBuffer: 2 * 1024 * 1024,
  });
  assert.equal(child.status, 0, child.stderr);
  return decodeJson(schema, child.stdout.trim());
}

test("authFetch profiles resolve named, single true, and host policy", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-auth-fetch-policy-"));
  try {
    writeFileSync(
      join(root, "settings.json"),
      JSON.stringify({
        chocoPi: {
          webSearch: {
            authFetch: { social: ["x.com"], work: { hosts: ["docs.company.com"], cache: "off" } },
          },
        },
      }) + "\n",
    );
    const output = runModule(
      PolicySchema,
      root,
      `
			const { resolveAuthFetchProfile, assertAuthFetchUrl } = await import(${JSON.stringify(authFetchUrl)});
			const work = await resolveAuthFetchProfile("work");
			let trueError = "";
			try { await resolveAuthFetchProfile(true); } catch (err) { trueError = err instanceof Error ? err.message : String(err); }
			let insecureError = "";
			try { assertAuthFetchUrl(work, "http://docs.company.com/private"); } catch (err) { insecureError = err instanceof Error ? err.message : String(err); }
			let disallowedError = "";
			try { assertAuthFetchUrl(work, "https://evil.example/private"); } catch (err) { disallowedError = err instanceof Error ? err.message : String(err); }
			const allowed = assertAuthFetchUrl(work, "https://sub.docs.company.com/private").hostname;
			console.log(JSON.stringify({ work, trueError, insecureError, disallowedError, allowed }));
		`,
    );
    assert.equal(output.work.cache, "off");
    assert.match(output.trueError, /exactly one/);
    assert.match(output.insecureError, /HTTPS/);
    assert.match(output.disallowedError, /not allowed/);
    assert.equal(output.allowed, "sub.docs.company.com");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("authFetch true selects the only profile", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-auth-fetch-single-"));
  try {
    writeFileSync(
      join(root, "settings.json"),
      JSON.stringify({ chocoPi: { webSearch: { authFetch: { work: ["example.com"] } } } }) + "\n",
    );
    const output = runModule(
      ProfileSchema,
      root,
      `
			const { resolveAuthFetchProfile } = await import(${JSON.stringify(authFetchUrl)});
			console.log(JSON.stringify(await resolveAuthFetchProfile(true)));
		`,
    );
    assert.equal(output.name, "work");
    assert.deepEqual(output.hosts, ["example.com"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const SENT_COOKIE_PATTERNS = [
  /parentDomain=parent=a=b\/%/,
  /targetHost=host=a=b\/%/,
  /targetDomain=domain=a=b\/%/,
  /sessionCookie=session/,
];

const WITHHELD_COOKIE_PATTERNS = [
  /expired=expired/,
  /wrongPath=settings/,
  /parentHostOnly=parent-host/,
  /siblingDomain=sibling/,
  /childDomain=child/,
  /partitioned=partitioned/,
];

test("authenticated fetch sends only browser-scoped cookies with raw values", (t) => {
  if (!python) t.skip("fixture creation requires Python on macOS/Linux");
  const root = mkdtempSync(join(tmpdir(), "pi-auth-fetch-cookie-"));
  const bin = mkdtempSync(join(tmpdir(), "pi-auth-fetch-bin-"));
  try {
    writePasswordCommand(bin);
    createCookieFixture(root, [
      ["parentDomain", "parent=a=b/%", ".example.com", "/", null, "20000000000000000", ""],
      ["targetHost", "host=a=b/%", "app.example.com", "/", null, "20000000000000000", ""],
      [
        "targetDomain",
        "domain=a=b/%",
        ".app.example.com",
        "/private",
        null,
        "20000000000000000",
        "",
      ],
      ["sid", "root", ".app.example.com", "/", null, "20000000000000000", ""],
      ["sid", "private=a=b/%", ".app.example.com", "/private", null, "20000000000000000", ""],
      ["sessionCookie", "session", ".app.example.com", "/private", null, 0, ""],
      ["expired", "expired", ".app.example.com", "/private", null, 1, ""],
      ["wrongPath", "settings", ".app.example.com", "/settings", null, "20000000000000000", ""],
      ["parentHostOnly", "parent-host", "example.com", "/", null, "20000000000000000", ""],
      ["siblingDomain", "sibling", ".other.example.com", "/", null, "20000000000000000", ""],
      ["childDomain", "child", ".child.app.example.com", "/", null, "20000000000000000", ""],
      [
        "partitioned",
        "partitioned",
        ".app.example.com",
        "/private",
        null,
        "20000000000000000",
        "https://other.example",
      ],
    ]);
    writeFileSync(
      join(root, "settings.json"),
      JSON.stringify({ chocoPi: { webSearch: { authFetch: { work: ["example.com"] } } } }) + "\n",
    );
    const output = runModule(
      CookieCallsSchema,
      root,
      `
			const calls = [];
			globalThis.fetch = async (url, init = {}) => {
				calls.push({ url: String(url), cookie: new Headers(init.headers).get("cookie"), redirect: init.redirect });
				return new Response("private body", { status: 200, headers: { "content-type": "text/plain" } });
			};
			const { resolveAuthFetchProfile } = await import(${JSON.stringify(authFetchUrl)});
			const { extractContent } = await import(${JSON.stringify(extractUrl)});
			const result = await extractContent("https://app.example.com/private/page", undefined, { mode: "raw", authFetchProfile: await resolveAuthFetchProfile("work"), fetch: globalThis.fetch, lookup: async () => [{ address: "93.184.216.34", family: 4 }] });
			console.log(JSON.stringify({ calls, result }));
		`,
      { PATH: `${bin}:${process.env.PATH ?? ""}` },
    );
    assert.equal(output.calls.length, 1);
    const [call] = output.calls;
    assert.ok(call);
    assert.equal(call.url, "https://app.example.com/private/page");
    assert.equal(call.redirect, "manual");
    for (const pattern of SENT_COOKIE_PATTERNS) assert.match(call.cookie, pattern);
    assert.ok(call.cookie.indexOf("sid=private=a=b/%") < call.cookie.indexOf("sid=root"));
    for (const pattern of WITHHELD_COOKIE_PATTERNS) assert.doesNotMatch(call.cookie, pattern);
    assert.equal(output.result.content, "private body");
    assert.equal(output.result.error, null);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  }
});

test("authenticated same-origin redirects recompute path-scoped cookies", (t) => {
  if (!python) t.skip("fixture creation requires Python on macOS/Linux");
  const root = mkdtempSync(join(tmpdir(), "pi-auth-fetch-redirect-"));
  const bin = mkdtempSync(join(tmpdir(), "pi-auth-fetch-bin-"));
  try {
    writePasswordCommand(bin);
    createCookieFixture(root, [
      ["start", "start", ".example.com", "/start", null, "20000000000000000", ""],
      ["next", "next", ".example.com", "/next", null, "20000000000000000", ""],
    ]);
    writeFileSync(
      join(root, "settings.json"),
      JSON.stringify({ chocoPi: { webSearch: { authFetch: { work: ["example.com"] } } } }) + "\n",
    );
    const output = runModule(
      CookieCallsSchema,
      root,
      `
			const calls = [];
			globalThis.fetch = async (url, init = {}) => {
				calls.push({ url: String(url), cookie: new Headers(init.headers).get("cookie"), redirect: init.redirect });
				if (String(url) === "https://app.example.com/start/page") {
					return new Response("", { status: 302, headers: { location: "/next/page" } });
				}
				return new Response("redirected body", { status: 200, headers: { "content-type": "text/plain" } });
			};
			const { resolveAuthFetchProfile } = await import(${JSON.stringify(authFetchUrl)});
			const { extractContent } = await import(${JSON.stringify(extractUrl)});
			const result = await extractContent("https://app.example.com/start/page", undefined, { mode: "raw", authFetchProfile: await resolveAuthFetchProfile("work"), fetch: globalThis.fetch, lookup: async () => [{ address: "93.184.216.34", family: 4 }] });
			console.log(JSON.stringify({ calls, result }));
		`,
      { PATH: `${bin}:${process.env.PATH ?? ""}` },
    );
    assert.equal(output.calls.length, 2);
    assert.equal(output.calls[0]?.url, "https://app.example.com/start/page");
    assert.match(output.calls[0]?.cookie, /start=start/);
    assert.doesNotMatch(output.calls[0]?.cookie, /next=next/);
    assert.equal(output.calls[1]?.url, "https://app.example.com/next/page");
    assert.match(output.calls[1]?.cookie, /next=next/);
    assert.doesNotMatch(output.calls[1]?.cookie, /start=start/);
    assert.equal(output.result.content, "redirected body");
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  }
});

test("authenticated fetch failure does not fall through to hosted providers", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-auth-fetch-no-fallback-"));
  try {
    writeFileSync(
      join(root, "settings.json"),
      JSON.stringify({
        chocoPi: {
          webSearch: {
            authFetch: { work: ["example.com"] },
            fetchRouting: { providers: ["http", "jina"], allowRemoteHostedProviders: true },
          },
        },
      }) + "\n",
    );
    const output = runModule(
      HostedCallsSchema,
      root,
      `
			const calls = [];
			globalThis.fetch = async (url) => { calls.push(String(url)); return new Response("hosted", { status: 200 }); };
			const { resolveAuthFetchProfile } = await import(${JSON.stringify(authFetchUrl)});
			const { extractContent } = await import(${JSON.stringify(extractUrl)});
			const result = await extractContent("https://example.com/private", undefined, { authFetchProfile: await resolveAuthFetchProfile("work"), fetch: globalThis.fetch, lookup: async () => [{ address: "93.184.216.34", family: 4 }] });
			console.log(JSON.stringify({ calls, result }));
		`,
    );
    assert.deepEqual(output.calls, []);
    assert.match(
      output.result.error ?? "",
      /could not read browser cookies|No detected Chromium profile/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
