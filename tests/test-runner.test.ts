import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { glob, mkdir, mkdtemp, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  assertProcessIsolation,
  callerAgentDir,
  DEFAULT_TESTS,
  FORMAL_FLAG,
  FORMAL_NOTICE,
  FORMAL_TESTS,
  hostCacheRelativePath,
  isolatedProfileArgs,
  isolatedProfileEnv,
  NICENESS_ENV,
  PROFILE_ISOLATION_MODULE,
  PROFILE_ROOT_ENV,
  shareHostCache,
  SHARED_HOST_CACHE_DIR,
  SYNTHETIC_LIVE_NOTICE,
  testCommand,
  testLanes,
  testNiceness,
  TEST_NICENESS,
  VITEST_PACKAGE,
  VITEST_TESTS,
} from "../scripts/test.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const execFileAsync = promisify(execFile);

async function matched(patterns: readonly string[]): Promise<string[]> {
  const files: string[] = [];
  for (const pattern of patterns) {
    for await (const file of glob(pattern, { cwd: ROOT, exclude: ["**/node_modules/**"] }))
      files.push(file.split(path.sep).join("/"));
  }
  return files.sort();
}

test("pnpm test leaves the formal validation tests out unless --formal is passed", () => {
  assert.deepEqual(testCommand([]), { formal: false, args: ["--test", ...DEFAULT_TESTS] });
  assert.deepEqual(testCommand([FORMAL_FLAG]), {
    formal: true,
    args: ["--test", ...DEFAULT_TESTS, ...FORMAL_TESTS],
  });
  assert.deepEqual(testCommand(["--test-name-pattern=x", FORMAL_FLAG, "--test-timeout=5"]).args, [
    "--test",
    "--test-name-pattern=x",
    "--test-timeout=5",
    ...DEFAULT_TESTS,
    ...FORMAL_TESTS,
  ]);
  assert.match(FORMAL_NOTICE, /pnpm test --formal/);
});

test("a named test file is the only pattern run, with or without --formal", () => {
  assert.deepEqual(testCommand(["tests/x.test.ts"]).args, ["--test", "tests/x.test.ts"]);
  assert.deepEqual(testCommand([FORMAL_FLAG, "tests/x.test.ts", "tests/y.test.ts"]).args, [
    "--test",
    "tests/x.test.ts",
    "tests/y.test.ts",
  ]);
  assert.deepEqual(testCommand(["--", "tests/x.test.ts"]).args, ["--test", "tests/x.test.ts"]);
});

test("the value of a flag is not a pattern, and flags reach node ahead of the patterns", () => {
  const flags = [
    "--test-name-pattern",
    "alpha",
    "--test-reporter",
    "spec",
    "--test-reporter-destination",
    "stdout",
    "--test-timeout",
    "5",
    "--test-concurrency",
    "2",
    "--test-isolation",
    "process",
    "--experimental-test-isolation",
    "process",
    "--import",
    "./hook.ts",
    "--test-shard",
    "1/2",
    "--test-only",
  ];
  assert.deepEqual(testCommand(flags).args, ["--test", ...flags, ...DEFAULT_TESTS]);
  assert.deepEqual(testCommand(["tests/x.test.ts", ...flags]).args, [
    "--test",
    ...flags,
    "tests/x.test.ts",
  ]);
});

test("every test file is run by the default patterns, by Vitest or by --formal, and by one of them only", async () => {
  const standard = await matched(DEFAULT_TESTS);
  const formal = await matched(FORMAL_TESTS);
  const vitest = await matched(VITEST_TESTS);
  assert.deepEqual(formal, [
    "tests/formal/formal-check-all.test.ts",
    "tests/formal/formal-drift.test.ts",
    "tests/formal/tlc-output.test.ts",
    "tests/formal/tlc-run.test.ts",
  ]);
  assert.deepEqual(
    standard.filter((file) => file.startsWith("tests/formal/")),
    [],
    "the default run starts no formal test",
  );
  assert.ok(standard.includes("tests/test-runner.test.ts"));
  assert.ok(standard.some((file) => file.startsWith("packages/")));
  const all = await matched(["tests/**/*.test.ts", "packages/**/*.test.ts"]);
  const run = [...standard, ...formal, ...vitest];
  assert.equal(new Set(run).size, run.length);
  assert.deepEqual(
    all.filter((file) => !run.includes(file)),
    [],
  );
});

test("a run without files covers both lanes and names what it leaves out", async () => {
  const lanes = await testLanes(ROOT, ["--test-timeout=5"], {});
  assert.deepEqual(lanes.node, ["--test", "--test-timeout=5", ...DEFAULT_TESTS]);
  assert.deepEqual(lanes.vitest, ["run", "--testTimeout=5"]);
  assert.deepEqual(lanes.notices, [FORMAL_NOTICE, SYNTHETIC_LIVE_NOTICE]);
  const everything = await testLanes(ROOT, [FORMAL_FLAG], { SYNTHETIC_LIVE: "1" });
  assert.deepEqual(everything.notices, []);
});

test("named files go only to the lane that owns them", async () => {
  const vitestFile = `${VITEST_PACKAGE}/src/utils/quotas.test.ts`;
  const absolute = path.join(ROOT, vitestFile);
  for (const name of [vitestFile, `./${vitestFile}`, absolute]) {
    const lanes = await testLanes(ROOT, [name, "--test-name-pattern", "/quota/i"], {});
    assert.deepEqual(lanes, {
      node: undefined,
      vitest: ["run", "--testNamePattern=(?i:quota)", absolute],
      notices: [],
    });
  }
  const nodeFile = `${VITEST_PACKAGE}/tests/settings-migration.test.ts`;
  assert.deepEqual(await testLanes(ROOT, [nodeFile], {}), {
    node: ["--test", nodeFile],
    vitest: undefined,
    notices: [],
  });
  const mixed = await testLanes(
    ROOT,
    [`${VITEST_PACKAGE}/**/{quotas,settings-migration}.test.ts`],
    {},
  );
  assert.deepEqual(mixed.node, ["--test", nodeFile]);
  assert.deepEqual(
    mixed.vitest?.slice(1).sort(),
    [path.join(ROOT, VITEST_PACKAGE, "src/types/quotas.test.ts"), absolute].sort(),
  );
});

test("a failure in either lane fails the run, and the other lane still runs", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "choco-pi-test-lanes-"));
  try {
    const vitestFile = `${VITEST_PACKAGE}/src/x.test.ts`;
    const fakeVitest = path.join(root, VITEST_PACKAGE, "node_modules/vitest/vitest.mjs");
    const isolation = path.join(root, PROFILE_ISOLATION_MODULE);
    const cli = path.join(root, "cli.mjs");
    await Promise.all(
      [fakeVitest, isolation].map((file) => mkdir(path.dirname(file), { recursive: true })),
    );
    const runner = JSON.stringify(new URL("../scripts/test.ts", import.meta.url).href);
    await Promise.all([
      writeFile(isolation, ""),
      writeFile(
        fakeVitest,
        'console.log("VITEST"); process.exitCode = Number(process.env.FAKE_VITEST_EXIT);',
      ),
      writeFile(
        cli,
        `import { runTests } from ${runner}; process.exitCode = await runTests(${JSON.stringify(root)}, process.argv.slice(2));`,
      ),
      writeFile(path.join(root, "pass.test.mjs"), ""),
      writeFile(path.join(root, "fail.test.mjs"), "process.exitCode = 1;"),
    ]);
    const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
    const run = async (file: string, vitestExit: string) =>
      new Promise<{ code: number; stdout: string }>((resolve) => {
        const child = execFile(
          process.execPath,
          [cli, file, vitestFile],
          {
            env: {
              ...env,
              PI_CODING_AGENT_DIR: path.join(root, "agent"),
              FAKE_VITEST_EXIT: vitestExit,
            },
          },
          (_error, stdout) => {
            resolve({ code: child.exitCode ?? -1, stdout });
          },
        );
      });
    for (const [file, vitestExit, expected] of [
      ["pass.test.mjs", "0", 0],
      ["pass.test.mjs", "3", 3],
      ["fail.test.mjs", "0", 1],
    ] as const) {
      const { code, stdout } = await run(file, vitestExit);
      assert.equal(code, expected, stdout);
      assert.match(stdout, /VITEST/);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a test run lowers its CPU priority and never raises it", () => {
  assert.equal(testNiceness(0, undefined), TEST_NICENESS);
  assert.equal(testNiceness(0, ""), TEST_NICENESS);
  assert.equal(testNiceness(0, "15"), 15);
  assert.equal(testNiceness(TEST_NICENESS, undefined), undefined);
  assert.equal(testNiceness(15, "10"), undefined);
  assert.equal(testNiceness(0, "0"), undefined);
  for (const bad of ["-1", "20", "1.5", "low"]) {
    assert.throws(() => testNiceness(0, bad), new RegExp(NICENESS_ENV));
  }
});

const LIVE_ROOT = "/live";

const LIVE_SESSION_VARIABLES = [
  "PILENS_DATA_DIR",
  "PI_SESSION_ID",
  "PI_ROOT_SESSION_ID",
  "PI_SCRATCH_DIR",
  "PI_PREVIOUS_SCRATCH_DIR",
  "PI_SESSION_FILE",
  "PI_CODING_AGENT_SESSION_DIR",
  "PI_SUBAGENT_CHILD",
  "PI_SUBAGENT_CHILD_AGENT",
  "PI_SUBAGENT_PARENT_PID",
  "PI_SUBAGENT_RUN_ID",
  "CHOCO_PI_STANDALONE",
  "CHOCO_PI_LAUNCHER",
  "PI_ACP_PI_COMMAND",
  "CHOCO_PI_HOOKS_PI_BIN",
  "CHOCO_PI_LEASE_DIR",
  "CHOCO_PI_SESSION_BRIDGE_LIVE_DIR",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
];

function liveCallerEnv(): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key !== "NODE_TEST_CONTEXT"),
    ),
    ...Object.fromEntries(LIVE_SESSION_VARIABLES.map((name) => [name, `${LIVE_ROOT}/${name}`])),
    PI_CODING_AGENT_DIR: `${LIVE_ROOT}/agent`,
    CHOCO_PI_HOME: LIVE_ROOT,
    HOME: `${LIVE_ROOT}/home`,
    CHOCO_PI_LSP_HOME: `${LIVE_ROOT}/lsp`,
  };
}

function profileProbeSource(): string {
  return [
    'import { homedir } from "node:os";',
    'import { access } from "node:fs/promises";',
    'import test from "node:test";',
    'test("probe", async () => {',
    "  await access(homedir());",
    `  const live = Object.entries(process.env).filter(([, value]) => value?.startsWith(${JSON.stringify(LIVE_ROOT)})).map(([name]) => name);`,
    `  console.log(["PROFILE", process.env.PI_CODING_AGENT_DIR, process.env.CHOCO_PI_HOME, process.env.CHOCO_PI_LSP_HOME, process.env.${PROFILE_ROOT_ENV} ?? "unset", live.join(","), homedir()].join("\\t"));`,
    "});",
    "",
  ].join("\n");
}

type ProbedProfile = {
  agentDir: string;
  home: string;
  lspHome: string;
  root: string;
  live: string;
  userHome: string;
};

function probedProfiles(stdout: string): ProbedProfile[] {
  return stdout
    .split("\n")
    .filter((line) => line.startsWith("PROFILE\t"))
    .map((line) => {
      const [, agentDir = "", home = "", lspHome = "", root = "", live = "", userHome = ""] =
        line.split("\t");
      return { agentDir, home, lspHome, root, live, userHome };
    });
}

test("every test file runs against its own temporary profile and none of the caller's live state", async () => {
  const scratch = await mkdtemp(path.join(tmpdir(), "choco-pi-test-runner-"));
  try {
    const profileRoot = path.join(scratch, "profiles");
    const files = [path.join(scratch, "a.test.mjs"), path.join(scratch, "b.test.mjs")];
    const probe = profileProbeSource();
    await Promise.all([...files.map((file) => writeFile(file, probe)), mkdir(profileRoot)]);
    const { stdout } = await execFileAsync(
      process.execPath,
      isolatedProfileArgs(ROOT, ["--test", "--test-reporter=spec", ...files]),
      { cwd: ROOT, env: isolatedProfileEnv(liveCallerEnv(), profileRoot) },
    );
    const seen = probedProfiles(stdout);
    assert.equal(seen.length, 2, stdout);
    for (const profile of seen) {
      assert.equal(profile.root, "unset");
      assert.equal(path.dirname(profile.home), profileRoot);
      assert.equal(profile.agentDir, path.join(profile.home, "agent"));
      assert.equal(profile.lspHome, path.join(profile.home, "lsp"));
      assert.equal(profile.userHome, path.join(profile.home, "user"));
      assert.equal(profile.live, "", "no variable points at the caller's live state");
    }
    assert.notEqual(seen[0]?.home, seen[1]?.home);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("a quoted NODE_OPTIONS isolation override cannot put the test files on one profile", async () => {
  const scratch = await mkdtemp(path.join(tmpdir(), "choco-pi-test-runner-quoted-"));
  try {
    const profileRoot = path.join(scratch, "profiles");
    const files = [path.join(scratch, "a.test.mjs"), path.join(scratch, "b.test.mjs")];
    const probe = profileProbeSource();
    await Promise.all([...files.map((file) => writeFile(file, probe)), mkdir(profileRoot)]);
    const { stdout } = await execFileAsync(
      process.execPath,
      isolatedProfileArgs(ROOT, ["--test", "--test-reporter=spec", ...files]),
      {
        cwd: ROOT,
        env: {
          ...isolatedProfileEnv(liveCallerEnv(), profileRoot),
          NODE_OPTIONS: '"--test-isolation=none"',
        },
      },
    );
    const seen = probedProfiles(stdout);
    assert.equal(seen.length, 2, stdout);
    for (const profile of seen) assert.equal(profile.root, "unset");
    assert.notEqual(seen[0]?.home, seen[1]?.home);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("the runner refuses a test isolation mode that would put every file on one profile", () => {
  for (const args of [
    ["--test-isolation=none"],
    ["--test-isolation", "none"],
    ["--experimental-test-isolation=none"],
    ["--test-isolation"],
  ]) {
    assert.throws(() => testCommand(args), /test isolation mode/, args.join(" "));
  }
  assert.throws(() => {
    assertProcessIsolation(["--max-old-space-size=4096", "--test-isolation=none"]);
  });
  assert.deepEqual(testCommand(["--test-isolation=process"]).args, [
    "--test",
    "--test-isolation=process",
    ...DEFAULT_TESTS,
  ]);
});

test("each test profile sees the caller's code-mode host through a run-root copy, never the caller's file", async () => {
  const scratch = await mkdtemp(path.join(tmpdir(), "choco-pi-test-runner-"));
  try {
    const callerHome = path.join(scratch, "caller");
    const callerEnv = {
      ...Object.fromEntries(
        Object.entries(process.env).filter(
          ([key]) => key !== "NODE_TEST_CONTEXT" && key !== "PI_CODING_AGENT_DIR",
        ),
      ),
      CHOCO_PI_HOME: callerHome,
    };
    const callerAgent = callerAgentDir(callerEnv);
    assert.equal(callerAgent, path.join(callerHome, "agent"));
    const relative = hostCacheRelativePath();
    const callerHost = path.join(callerAgent, relative);
    const profileRoot = path.join(scratch, "profiles");
    const probeFile = path.join(scratch, "host.test.mjs");
    const probe = [
      'import { readFile, realpath, stat } from "node:fs/promises";',
      'import path from "node:path";',
      'import test from "node:test";',
      'test("probe", async () => {',
      `  const host = path.join(process.env.PI_CODING_AGENT_DIR, ${JSON.stringify(relative)});`,
      "  const mode = (await stat(host)).mode & 0o777;",
      '  console.log(["HOST", await realpath(host), await readFile(host, "utf8"), mode.toString(8)].join("\\t"));',
      "});",
      "",
    ].join("\n");
    await Promise.all([
      mkdir(path.dirname(callerHost), { recursive: true }),
      mkdir(profileRoot),
      writeFile(probeFile, probe),
    ]);
    await writeFile(callerHost, "fake-host", { mode: 0o755 });
    const callerTree = async () => (await readdir(callerHome, { recursive: true })).sort();
    const before = await stat(callerHost);
    const treeBefore = await callerTree();

    assert.equal(await shareHostCache(callerAgent, profileRoot), true);
    const { stdout } = await execFileAsync(
      process.execPath,
      isolatedProfileArgs(ROOT, ["--test", "--test-reporter=spec", probeFile]),
      { cwd: ROOT, env: isolatedProfileEnv(callerEnv, profileRoot) },
    );

    const line = stdout.split("\n").find((entry) => entry.startsWith("HOST\t"));
    assert.ok(line, stdout);
    const [, resolved = "", content = "", mode = ""] = line.split("\t");
    const sharedCopy = path.join(profileRoot, SHARED_HOST_CACHE_DIR, relative);
    assert.equal(resolved, await realpath(sharedCopy));
    assert.equal(content, "fake-host");
    assert.equal(mode, "755");
    const after = await stat(callerHost);
    assert.equal(after.ino, before.ino);
    assert.equal(after.mtimeMs, before.mtimeMs);
    assert.equal(after.mode, before.mode);
    assert.deepEqual(await callerTree(), treeBefore);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
