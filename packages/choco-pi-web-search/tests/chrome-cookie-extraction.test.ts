import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createCipheriv, createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { map, nul, str, union } from "@earendil-works/pi-schema";
import { decodeJson, openObject } from "./test-support.ts";

const moduleUrl = new URL("../chrome-cookies.ts", import.meta.url).href;
const python = process.platform === "win32" ? null : "python3";

type CookieRow = readonly [string, string, string, string | null, number];

interface FixtureOptions {
  browser?: "Chrome" | "Brave" | "Edge";
  targetPlatform?: NodeJS.Platform;
  windowsKey?: Buffer;
}

const CookieResultSchema = union([nul(), openObject({ cookies: map(str()) })]);
const CookieRunSchema = openObject({
  result: CookieResultSchema,
  diagnostic: union([str(), nul()]),
});

function fixtureBrowserBase(
  home: string,
  browser: FixtureOptions["browser"],
  targetPlatform: NodeJS.Platform,
): string {
  if (targetPlatform === "darwin") {
    const appDir = browser === "Brave" ? ["BraveSoftware", "Brave-Browser"] : ["Google", "Chrome"];
    return join(home, "Library", "Application Support", ...appDir);
  }
  if (targetPlatform === "win32") {
    const appDir = browser === "Edge" ? ["Microsoft", "Edge"] : ["Google", "Chrome"];
    return join(home, "AppData", "Local", ...appDir, "User Data");
  }
  return join(home, ".config", "google-chrome");
}

function createFixture(
  home: string,
  profile: string,
  rows: readonly CookieRow[] = [],
  options: FixtureOptions = {},
) {
  if (!python) return;
  const { browser = "Chrome", targetPlatform = process.platform } = options;
  const base = fixtureBrowserBase(home, browser, targetPlatform);
  const dbPath =
    targetPlatform === "win32"
      ? join(base, profile, "Network", "Cookies")
      : join(base, profile, "Cookies");
  mkdirSync(dirname(dbPath), { recursive: true });
  execFileSync(
    python,
    [
      "-c",
      `
import json, sqlite3, sys
c = sqlite3.connect(sys.argv[1])
c.execute("create table meta (key text, value integer)")
c.execute("insert into meta values ('version', 24)")
c.execute("create table cookies (name text, value text, host_key text, encrypted_value blob, expires_utc integer)")
for row in json.loads(sys.argv[2]):
    encrypted = bytes.fromhex(row[3][4:]) if isinstance(row[3], str) and row[3].startswith('hex:') else row[3]
    c.execute("insert into cookies values (?, ?, ?, ?, ?)", [row[0], row[1], row[2], encrypted, row[4]])
c.commit()
c.close()
`,
      dbPath,
      JSON.stringify(rows),
    ],
    { stdio: "ignore" },
  );
  if (options.windowsKey) {
    writeFileSync(
      join(base, "Local State"),
      JSON.stringify({
        os_crypt: {
          encrypted_key: Buffer.concat([Buffer.from("DPAPI"), Buffer.from("protected")]).toString(
            "base64",
          ),
        },
      }),
    );
  }
}

function encryptWindowsCookie(value: string, key: Buffer, version = "v10", hostKey?: string) {
  const nonce = Buffer.alloc(12, 7);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const plaintext = hostKey
    ? Buffer.concat([createHash("sha256").update(hostKey).digest(), Buffer.from(value)])
    : Buffer.from(value);
  return Buffer.concat([
    Buffer.from(version),
    nonce,
    cipher.update(plaintext),
    cipher.final(),
    cipher.getAuthTag(),
  ]).toString("hex");
}

function writeWindowsDpapiCommand(bin: string) {
  const script =
    '#!/bin/sh\nlast=\nfor arg do last=$arg; done\n[ "$last" = "$DPAPI_PROTECTED" ] || exit 1\nprintf \'%s\' "$DPAPI_KEY"\n';
  writeFileSync(join(bin, "powershell.exe"), script);
  chmodSync(join(bin, "powershell.exe"), 0o755);
}

function makeEnvironment(
  home: string,
  bin: string,
  extra: Readonly<Record<string, string>> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    PI_ALLOW_BROWSER_COOKIES: "1",
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    ...extra,
  };
  delete env.PI_CODING_AGENT_DIR;
  delete env.XDG_CONFIG_HOME;
  return env;
}

function writePasswordCommand(
  bin: string,
  countPath: string,
  targetPlatform: NodeJS.Platform = process.platform,
  argsPath?: string,
): NodeJS.ProcessEnv {
  const command = targetPlatform === "darwin" ? "security" : "secret-tool";
  const script = `#!/bin/sh\nn=0\n[ -f "$COUNT_FILE" ] && n=$(cat "$COUNT_FILE")\nprintf '%s' $((n + 1)) > "$COUNT_FILE"\n[ -n "$ARGS_FILE" ] && printf '%s\\n' "$@" > "$ARGS_FILE"\nprintf peanuts\n`;
  writeFileSync(join(bin, command), script);
  chmodSync(join(bin, command), 0o755);
  const environment: NodeJS.ProcessEnv = { COUNT_FILE: countPath };
  if (argsPath) environment.ARGS_FILE = argsPath;
  return environment;
}

function writeFailThenSucceedPasswordCommand(bin: string, countPath: string): NodeJS.ProcessEnv {
  const command = process.platform === "darwin" ? "security" : "secret-tool";
  const script = `#!/bin/sh\nn=0\n[ -f "$COUNT_FILE" ] && n=$(cat "$COUNT_FILE")\nn=$((n + 1))\nprintf '%s' $n > "$COUNT_FILE"\n[ "$n" = 1 ] && exit 1\nprintf peanuts\n`;
  writeFileSync(join(bin, command), script);
  chmodSync(join(bin, command), 0o755);
  return { COUNT_FILE: countPath };
}

function runCookies(
  home: string,
  env: NodeJS.ProcessEnv,
  options = "{ hosts: ['example.com'], requiredCookies: ['session', 'session_ts'], cookieNames: ['session', 'session_ts'] }",
  platformOverride?: NodeJS.Platform,
) {
  const override = platformOverride
    ? `Object.defineProperty(process, "platform", { value: ${JSON.stringify(platformOverride)} }); `
    : "";
  const child = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module"], {
    encoding: "utf8",
    env,
    input: `${override}const m = await import(${JSON.stringify(moduleUrl)}); const r = await m.getBrowserCookiesForHosts(${options}); console.log(JSON.stringify({ result: r, diagnostic: m.getLastBrowserCookieDiagnostic() }));`,
  });
  assert.equal(child.status, 0, child.stderr);
  return decodeJson(CookieRunSchema, child.stdout);
}

function skipWithoutPython(t: TestContext) {
  if (!python) t.skip("fixture creation requires Python on macOS/Linux");
}

test("cookie extraction remains opt-in even when a browser database exists", (t) => {
  skipWithoutPython(t);
  const home = mkdtempSync(join(tmpdir(), "pi-cookie-opt-out-"));
  const bin = mkdtempSync(join(tmpdir(), "pi-cookie-bin-"));
  createFixture(home, "Default", [["session", "one", ".example.com", null, 1]]);
  const env = makeEnvironment(home, bin);
  delete env.PI_ALLOW_BROWSER_COOKIES;
  const result = runCookies(home, env);
  assert.equal(result.result, null);
  assert.match(result.diagnostic ?? "", /disabled/);
  rmSync(home, { recursive: true, force: true });
  rmSync(bin, { recursive: true, force: true });
});

test("auto-discovery finds a non-default Chromium profile", (t) => {
  skipWithoutPython(t);
  const home = mkdtempSync(join(tmpdir(), "pi-cookie-profile-"));
  const bin = mkdtempSync(join(tmpdir(), "pi-cookie-bin-"));
  createFixture(home, "Profile 2", [
    ["session", "one", ".example.com", null, 1],
    ["session_ts", "two", ".example.com", null, 2],
  ]);
  const env = makeEnvironment(home, bin);
  Object.assign(env, writePasswordCommand(bin, join(home, "password-count")));
  const result = runCookies(home, env);
  assert.deepEqual(result.result?.cookies, { session_ts: "two", session: "one" });
  rmSync(home, { recursive: true, force: true });
  rmSync(bin, { recursive: true, force: true });
});

test("auto-discovery finds a Brave profile on macOS", (t) => {
  skipWithoutPython(t);
  const home = mkdtempSync(join(tmpdir(), "pi-cookie-brave-profile-"));
  const bin = mkdtempSync(join(tmpdir(), "pi-cookie-bin-"));
  createFixture(
    home,
    "Default",
    [
      ["session", "one", ".example.com", null, 1],
      ["session_ts", "two", ".example.com", null, 2],
    ],
    { browser: "Brave", targetPlatform: "darwin" },
  );
  const env = makeEnvironment(home, bin);
  const argsPath = join(home, "password-args");
  Object.assign(env, writePasswordCommand(bin, join(home, "password-count"), "darwin", argsPath));
  const result = runCookies(home, env, undefined, "darwin");
  assert.deepEqual(result.result?.cookies, { session_ts: "two", session: "one" });
  assert.deepEqual(readFileSync(argsPath, "utf8").trim().split("\n"), [
    "find-generic-password",
    "-w",
    "-a",
    "Brave",
    "-s",
    "Brave Safe Storage",
  ]);
  rmSync(home, { recursive: true, force: true });
  rmSync(bin, { recursive: true, force: true });
});

test("Windows Chrome profiles decrypt v10 cookies with DPAPI keys", (t) => {
  skipWithoutPython(t);
  const home = mkdtempSync(join(tmpdir(), "pi-cookie-windows-"));
  const bin = mkdtempSync(join(tmpdir(), "pi-cookie-bin-"));
  const key = Buffer.alloc(32, 3);
  createFixture(
    home,
    "Default",
    [
      [
        "session",
        "",
        ".example.com",
        `hex:${encryptWindowsCookie("one", key, "v10", ".example.com")}`,
        1,
      ],
      [
        "session_ts",
        "",
        ".example.com",
        `hex:${encryptWindowsCookie("two", key, "v10", ".example.com")}`,
        2,
      ],
    ],
    { targetPlatform: "win32", windowsKey: key },
  );
  const env = makeEnvironment(home, bin, {
    LOCALAPPDATA: join(home, "AppData", "Local"),
    DPAPI_KEY: key.toString("base64"),
    DPAPI_PROTECTED: Buffer.from("protected").toString("base64"),
    TEMP: tmpdir(),
    TMP: tmpdir(),
  });
  writeWindowsDpapiCommand(bin);
  const result = runCookies(home, env, undefined, "win32");
  assert.deepEqual(result.result?.cookies, { session_ts: "two", session: "one" });
  rmSync(home, { recursive: true, force: true });
  rmSync(bin, { recursive: true, force: true });
});

test("Windows Edge uses the USERPROFILE AppData fallback and reports unsupported v20 cookies", (t) => {
  skipWithoutPython(t);
  const home = mkdtempSync(join(tmpdir(), "pi-cookie-windows-edge-"));
  const bin = mkdtempSync(join(tmpdir(), "pi-cookie-bin-"));
  const key = Buffer.alloc(32, 4);
  createFixture(
    home,
    "Default",
    [
      ["session", "", ".example.com", `hex:${encryptWindowsCookie("one", key, "v20")}`, 1],
      ["session_ts", "", ".example.com", `hex:${encryptWindowsCookie("two", key, "v20")}`, 2],
    ],
    { browser: "Edge", targetPlatform: "win32", windowsKey: key },
  );
  const env = makeEnvironment(home, bin, {
    DPAPI_KEY: key.toString("base64"),
    DPAPI_PROTECTED: Buffer.from("protected").toString("base64"),
    TEMP: tmpdir(),
    TMP: tmpdir(),
  });
  delete env.LOCALAPPDATA;
  writeWindowsDpapiCommand(bin);
  const result = runCookies(home, env, undefined, "win32");
  assert.equal(result.result, null);
  assert.match(result.diagnostic ?? "", /v20 app-bound cookies are not supported/);
  rmSync(home, { recursive: true, force: true });
  rmSync(bin, { recursive: true, force: true });
});

test("required-cookie preflight avoids password invocation for unrelated profiles", (t) => {
  skipWithoutPython(t);
  const home = mkdtempSync(join(tmpdir(), "pi-cookie-preflight-"));
  const bin = mkdtempSync(join(tmpdir(), "pi-cookie-bin-"));
  createFixture(home, "Profile 1", [["NID", "unrelated", ".example.com", null, 1]]);
  const countPath = join(home, "password-count");
  const env = makeEnvironment(home, bin);
  Object.assign(env, writePasswordCommand(bin, countPath));
  const result = runCookies(home, env);
  assert.equal(result.result, null);
  assert.equal((result.diagnostic ?? "").includes("required browser cookies"), true);
  assert.equal(existsSync(countPath), false);
  rmSync(home, { recursive: true, force: true });
  rmSync(bin, { recursive: true, force: true });
});

test("browser encryption password is cached within a process", (t) => {
  skipWithoutPython(t);
  const home = mkdtempSync(join(tmpdir(), "pi-cookie-cache-"));
  const bin = mkdtempSync(join(tmpdir(), "pi-cookie-bin-"));
  createFixture(home, "Profile 2", [
    ["session", "one", ".example.com", null, 1],
    ["session_ts", "two", ".example.com", null, 2],
  ]);
  const countPath = join(home, "password-count");
  const env = makeEnvironment(home, bin);
  Object.assign(env, writePasswordCommand(bin, countPath));
  const child = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module"], {
    encoding: "utf8",
    env,
    input: `const { getBrowserCookiesForHosts } = await import(${JSON.stringify(moduleUrl)}); const options = { hosts: ['example.com'], profile: 'Profile 2', requiredCookies: ['session', 'session_ts'], cookieNames: ['session', 'session_ts'] }; await getBrowserCookiesForHosts(options); await getBrowserCookiesForHosts(options);`,
  });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(readFileSync(countPath, "utf8"), "1");
  rmSync(home, { recursive: true, force: true });
  rmSync(bin, { recursive: true, force: true });
});

test("failed password lookups are retried instead of cached", (t) => {
  skipWithoutPython(t);
  const home = mkdtempSync(join(tmpdir(), "pi-cookie-cache-failure-"));
  const bin = mkdtempSync(join(tmpdir(), "pi-cookie-bin-"));
  createFixture(home, "Profile 2", [
    ["session", "one", ".example.com", null, 1],
    ["session_ts", "two", ".example.com", null, 2],
  ]);
  const countPath = join(home, "password-count");
  const env = makeEnvironment(home, bin);
  Object.assign(env, writeFailThenSucceedPasswordCommand(bin, countPath));
  const child = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module"], {
    encoding: "utf8",
    env,
    input: `const { getBrowserCookiesForHosts } = await import(${JSON.stringify(moduleUrl)}); const options = { hosts: ['example.com'], profile: 'Profile 2', requiredCookies: ['session', 'session_ts'], cookieNames: ['session', 'session_ts'] }; const first = await getBrowserCookiesForHosts(options); const second = await getBrowserCookiesForHosts(options); console.log(JSON.stringify({ first, second }));`,
  });
  assert.equal(child.status, 0, child.stderr);
  const result = decodeJson(
    openObject({ first: CookieResultSchema, second: CookieResultSchema }),
    child.stdout,
  );
  assert.equal(result.first, null);
  assert.deepEqual(result.second?.cookies, { session_ts: "two", session: "one" });
  assert.equal(readFileSync(countPath, "utf8"), "2");
  rmSync(home, { recursive: true, force: true });
  rmSync(bin, { recursive: true, force: true });
});

test("configured profile names cannot escape the browser profile root", (t) => {
  skipWithoutPython(t);
  const home = mkdtempSync(join(tmpdir(), "pi-cookie-profile-traversal-"));
  const bin = mkdtempSync(join(tmpdir(), "pi-cookie-bin-"));
  const env = makeEnvironment(home, bin);
  const result = runCookies(
    home,
    env,
    "{ hosts: ['example.com'], profile: '../Profile 2', requiredCookies: ['session'], cookieNames: ['session'] }",
  );
  assert.equal(result.result, null);
  assert.match(result.diagnostic ?? "", /profile directory name/);
  rmSync(home, { recursive: true, force: true });
  rmSync(bin, { recursive: true, force: true });
});

test("explicit profile symlinks cannot escape the browser profile root", (t) => {
  skipWithoutPython(t);
  const home = mkdtempSync(join(tmpdir(), "pi-cookie-profile-symlink-"));
  const outsideHome = mkdtempSync(join(tmpdir(), "pi-cookie-outside-"));
  const bin = mkdtempSync(join(tmpdir(), "pi-cookie-bin-"));
  createFixture(outsideHome, "Outside", [
    ["session", "one", ".example.com", null, 1],
    ["session_ts", "two", ".example.com", null, 2],
  ]);
  const browserRoot =
    process.platform === "darwin"
      ? join(home, "Library", "Application Support", "Google", "Chrome")
      : join(home, ".config", "google-chrome");
  const outsideProfile =
    process.platform === "darwin"
      ? join(outsideHome, "Library", "Application Support", "Google", "Chrome", "Outside")
      : join(outsideHome, ".config", "google-chrome", "Outside");
  mkdirSync(browserRoot, { recursive: true });
  symlinkSync(outsideProfile, join(browserRoot, "link"), "dir");
  const env = makeEnvironment(home, bin);
  Object.assign(env, writePasswordCommand(bin, join(home, "password-count")));
  const result = runCookies(
    home,
    env,
    "{ hosts: ['example.com'], profile: 'link', requiredCookies: ['session', 'session_ts'], cookieNames: ['session', 'session_ts'] }",
  );
  assert.equal(result.result, null);
  assert.match(result.diagnostic ?? "", /inside the browser profile root/);
  rmSync(home, { recursive: true, force: true });
  rmSync(outsideHome, { recursive: true, force: true });
  rmSync(bin, { recursive: true, force: true });
});

test("sqlite3 CLI fallback reads a copied database when node sqlite is unavailable", (t) => {
  skipWithoutPython(t);
  const home = mkdtempSync(join(tmpdir(), "pi-cookie-fallback-"));
  const bin = mkdtempSync(join(tmpdir(), "pi-cookie-bin-"));
  createFixture(home, "Profile 2", [
    ["session", "one", ".example.com", null, 1],
    ["session_ts", "two", ".example.com", null, 2],
  ]);
  const env = makeEnvironment(home, bin, { PI_WEB_ACCESS_DISABLE_NODE_SQLITE: "1" });
  Object.assign(env, writePasswordCommand(bin, join(home, "password-count")));
  const result = runCookies(home, env);
  assert.deepEqual(result.result?.cookies, { session_ts: "two", session: "one" });
  rmSync(home, { recursive: true, force: true });
  rmSync(bin, { recursive: true, force: true });
});

test("node sqlite reads cookies with a browser expiry date without external tools", (t) => {
  skipWithoutPython(t);
  const home = mkdtempSync(join(tmpdir(), "pi-cookie-expiry-"));
  const bin = mkdtempSync(join(tmpdir(), "pi-cookie-bin-"));
  t.after(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  });
  const chromeExpiry = 16_000_000_000_000_000;
  createFixture(home, "Default", [
    ["session", "later", ".example.com", null, chromeExpiry],
    ["session", "sooner", ".example.com", null, chromeExpiry - 1_000_000],
    ["session_ts", "two", ".example.com", null, chromeExpiry],
  ]);
  const env = makeEnvironment(home, bin, { PATH: bin });
  Object.assign(env, writePasswordCommand(bin, join(home, "password-count")));
  const result = runCookies(home, env);
  assert.deepEqual(result.result?.cookies, { session: "sooner", session_ts: "two" });
});

test("unavailable SQLite backends produce actionable sanitized diagnostics", (t) => {
  skipWithoutPython(t);
  const home = mkdtempSync(join(tmpdir(), "pi-cookie-diagnostic-"));
  const bin = mkdtempSync(join(tmpdir(), "pi-cookie-bin-"));
  createFixture(home, "Profile 2", [["session", "one", ".example.com", null, 1]]);
  const env = makeEnvironment(home, bin, { PI_WEB_ACCESS_DISABLE_NODE_SQLITE: "1", PATH: bin });
  const result = runCookies(home, env);
  assert.equal(result.result, null);
  assert.match(result.diagnostic ?? "", /SQLite backend unavailable/);
  assert.doesNotMatch(result.diagnostic ?? "", /one|peanuts|stderr|password/i);
  rmSync(home, { recursive: true, force: true });
  rmSync(bin, { recursive: true, force: true });
});
