import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import test from "node:test";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  PI_SDK_MINIMUM,
  checkHarness,
  parseCliArgs,
  type HarnessOptions,
} from "../profile/skills/check/scripts/check-harness.ts";

const root = "/fixture/profile";
const projectSettings = path.join("/fixture", ".pi", "settings.json");
const execFileAsync = promisify(execFile);

function fixture(overrides: Partial<HarnessOptions> = {}) {
  const reads: string[] = [];
  const files = new Map<string, string>([
    [projectSettings, JSON.stringify({ packages: [], tuiMode: "inline" })],
  ]);
  return {
    reads,
    options: {
      configRoot: root,
      mode: "automatic" as const,
      nodeVersion: "v24.0.0",
      runtimeIdentity: {
        source: "active-host" as const,
        version: PI_SDK_MINIMUM,
        path: "/active/pi-sdk",
        authoritative: true,
      },
      readImportedRuntime: () =>
        Promise.resolve({
          source: "imported-sdk" as const,
          version: PI_SDK_MINIMUM,
          path: "/checkout/pi-sdk",
          authoritative: true,
        }),
      readText: (target: string) => {
        reads.push(target);
        const value = files.get(target);
        if (value === undefined) return Promise.reject(new Error(`missing fixture: ${target}`));
        return Promise.resolve(value);
      },
      pathExists: () => Promise.resolve(true),
      runCommand: () => Promise.resolve({ status: 0, stdout: `${PI_SDK_MINIMUM}\n`, stderr: "" }),
      env: {},
      homeDir: "/fixture/home",
      ...overrides,
    },
  };
}

const standaloneEnv = {
  CHOCO_PI_STANDALONE: "1",
  CHOCO_PI_HOME: "/choco",
  CHOCO_PI_LAUNCHER: "/choco/app/bin/choco-pi",
  PI_CODING_AGENT_DIR: "/choco/agent",
};

test("full check probes the choco-pi launcher instead of a PATH pi and compares its version", async () => {
  const executables: string[] = [];
  for (const [stdout, status] of [
    [PI_SDK_MINIMUM, "pass"],
    ["0.85.1", "warn"],
  ] as const) {
    const { options } = fixture({
      mode: "full",
      env: standaloneEnv,
      runCommand: (executable) => {
        executables.push(executable);
        return Promise.resolve({ status: 0, stdout: `${stdout}\n`, stderr: "" });
      },
    });
    const launcher = (await checkHarness(options)).checks.find((check) => check.id === "launcher");
    assert.equal(launcher?.status, status);
    assert.match(
      launcher?.detail ?? "",
      /^choco-pi launcher \/choco\/app\/bin\/choco-pi resolves Pi/,
    );
  }
  assert.deepEqual(executables, [standaloneEnv.CHOCO_PI_LAUNCHER, standaloneEnv.CHOCO_PI_LAUNCHER]);
});

test("standalone mode never warns about a missing PATH pi", async () => {
  const executables: string[] = [];
  const { options } = fixture({
    mode: "full",
    env: standaloneEnv,
    runCommand: (executable) => {
      executables.push(executable);
      return Promise.resolve(
        executable === "pi"
          ? { status: 127, stdout: "", stderr: "pi: command not found" }
          : { status: 0, stdout: `${PI_SDK_MINIMUM}\n`, stderr: "" },
      );
    },
  });
  const report = await checkHarness(options);
  assert.equal(report.checks.find((check) => check.id === "launcher")?.status, "pass");
  assert.ok(!executables.includes("pi"));
  assert.ok(report.checks.every((check) => !check.detail.includes("PATH")));
});

test("legacy full check still probes the PATH pi", async () => {
  const executables: string[] = [];
  const { options } = fixture({
    mode: "full",
    runCommand: (executable) => {
      executables.push(executable);
      return Promise.resolve({ status: 0, stdout: `${PI_SDK_MINIMUM}\n`, stderr: "" });
    },
  });
  const launcher = (await checkHarness(options)).checks.find((check) => check.id === "launcher");
  assert.deepEqual(executables, ["pi"]);
  assert.match(launcher?.detail ?? "", /^direct PATH resolves Pi/);
});

test("agent settings default under CHOCO_PI_HOME in standalone mode and ~/.pi in legacy mode", async () => {
  const missingProject = Object.assign(new Error("missing project settings"), { code: "ENOENT" });
  for (const [env, expected] of [
    [
      { CHOCO_PI_STANDALONE: "1", CHOCO_PI_HOME: "/choco" },
      path.join("/choco", "agent", "settings.json"),
    ],
    [{}, path.join("/home/user", ".pi", "agent", "settings.json")],
  ] as const) {
    const reads: string[] = [];
    const { options } = fixture({
      env,
      homeDir: "/home/user",
      readText: (target) => {
        reads.push(target);
        if (target === projectSettings) return Promise.reject(missingProject);
        if (target === expected)
          return Promise.resolve(JSON.stringify({ packages: [], tuiMode: "fullscreen" }));
        return Promise.reject(new Error(`missing fixture: ${target}`));
      },
    });
    const settings = (await checkHarness(options)).checks.find((check) => check.id === "settings");
    assert.equal(settings?.status, "pass");
    assert.ok(reads.includes(expected));
    if ("CHOCO_PI_HOME" in env)
      assert.ok(reads.every((target) => !target.startsWith(path.join("/home/user", ".pi"))));
  }
});

test("active host readiness accepts only stable releases in the supported patch line", async () => {
  const supported = new Set(["1.11.0", "1.11.1", "1.11.10"]);
  for (const version of [
    "1.0.4",
    "1.4.0",
    "1.5.0",
    "1.5.1",
    "1.5.10",
    "1.6.0",
    "1.6.1",
    "1.6.10",
    "1.7.0",
    "1.7.1",
    "1.7.10",
    "1.8.0",
    "1.8.1",
    "1.8.10",
    "1.9.0",
    "1.9.1",
    "1.9.10",
    "1.10.0",
    "1.10.1",
    "1.10.10",
    "1.11.0",
    "1.11.1",
    "1.11.10",
    "1.12.0",
    "2.0.0",
    "1.11.1-rc.1",
    "1.11.0+local",
    "1.011.0",
    "1.11.01",
    "garbage",
  ]) {
    const { options } = fixture({
      runtimeIdentity: {
        source: "active-host",
        version,
        authoritative: true,
      },
    });
    const report = await checkHarness(options);
    assert.equal(
      report.checks.find((check) => check.id === "active-host")?.status,
      supported.has(version) ? "pass" : "fail",
      version,
    );
  }
});

test("compatible active host ignores an old or missing PATH launcher automatically", async () => {
  for (const launcher of [
    { status: 0, stdout: "0.85.1\n", stderr: "" },
    { status: 1, stdout: "", stderr: "not found" },
  ]) {
    let launches = 0;
    const { options } = fixture({
      runCommand: () => {
        launches += 1;
        return Promise.resolve(launcher);
      },
    });
    const report = await checkHarness(options);
    assert.equal(report.checks.find((check) => check.id === "active-host")?.status, "pass");
    assert.equal(
      report.checks.some((check) => check.id === "launcher"),
      false,
    );
    assert.equal(launches, 0);
  }
});

test("incompatible active host fails despite a correct PATH launcher", async () => {
  const { options } = fixture({
    runtimeIdentity: { source: "active-host", version: "0.85.1", authoritative: true },
    runCommand: () => Promise.resolve({ status: 0, stdout: `${PI_SDK_MINIMUM}\n`, stderr: "" }),
  });
  const report = await checkHarness(options);
  assert.equal(report.status, "fail");
  assert.equal(report.checks.find((check) => check.id === "active-host")?.status, "fail");
});

test("local SDK drift is reported separately from a compatible host", async () => {
  const { options } = fixture({
    readImportedRuntime: () =>
      Promise.resolve({
        source: "imported-sdk",
        version: "0.85.1",
        authoritative: true,
      }),
  });
  const report = await checkHarness(options);
  assert.equal(report.checks.find((check) => check.id === "active-host")?.status, "pass");
  assert.equal(report.checks.find((check) => check.id === "imported-sdk")?.status, "fail");
});

test("full diagnostics make launcher drift advisory", async () => {
  const { options } = fixture({
    mode: "full",
    runCommand: () => Promise.resolve({ status: 0, stdout: "0.85.1\n", stderr: "" }),
  });
  const report = await checkHarness(options);
  const launcher = report.checks.find((check) => check.id === "launcher");
  assert.equal(launcher?.status, "warn");
  assert.match(launcher?.detail ?? "", /not used for active-host validation/);
});

test("malformed host metadata is not guessed from a valid launcher", async () => {
  const { options } = fixture({
    runtimeIdentity: {
      source: "active-host",
      authoritative: true,
      error: "host metadata malformed",
    },
    runCommand: () => Promise.resolve({ status: 0, stdout: `${PI_SDK_MINIMUM}\n`, stderr: "" }),
  });
  const report = await checkHarness(options);
  assert.equal(report.checks.find((check) => check.id === "active-host")?.status, "fail");
});

test("standalone fallback labels imported SDK without claiming an active host", async () => {
  const { options } = fixture({ runtimeIdentity: undefined });
  const report = await checkHarness(options);
  assert.equal(report.checks.find((check) => check.id === "imported-sdk")?.status, "pass");
  assert.equal(
    report.checks.some((check) => check.id === "active-host"),
    false,
  );
});

test("matching launcher evidence cannot impersonate an active host", async () => {
  const { options } = fixture({
    runtimeIdentity: {
      source: "launcher",
      version: PI_SDK_MINIMUM,
      authoritative: false,
    },
  });
  const report = await checkHarness(options);
  assert.equal(report.status, "fail");
  assert.equal(report.checks.find((check) => check.id === "active-host")?.status, "fail");
  assert.match(
    report.checks.find((check) => check.id === "active-host")?.detail ?? "",
    /invalid primary runtime provenance/,
  );
});

test("non-authoritative imported SDK evidence cannot pass standalone readiness", async () => {
  const { options } = fixture({
    runtimeIdentity: undefined,
    readImportedRuntime: () =>
      Promise.resolve({
        source: "imported-sdk",
        version: PI_SDK_MINIMUM,
        authoritative: false,
      }),
  });
  const report = await checkHarness(options);
  assert.equal(report.status, "fail");
  assert.match(
    report.checks.find((check) => check.id === "imported-sdk")?.detail ?? "",
    /invalid primary runtime provenance/,
  );
});

test("automatic core readiness warns for irrelevant optional failures", async () => {
  const { options } = fixture();
  const report = await checkHarness(options);

  assert.equal(report.status, "warn");
  assert.equal(report.mode, "automatic");
  assert.deepEqual(report.requiredCapabilities, []);
  assert.equal(report.checks.find((check) => check.id === "tui-mode")?.status, "warn");
  assert.equal(report.checks.find((check) => check.id === "choco-pi-lsp")?.status, "warn");
  assert.equal(report.checks.find((check) => check.id === "settings")?.status, "pass");
});

test("a requested unavailable capability fails closed", async () => {
  const { options } = fixture({ requiredCapabilities: ["lsp"] });
  const report = await checkHarness(options);

  assert.equal(report.status, "fail");
  assert.equal(report.checks.find((check) => check.id === "choco-pi-lsp")?.status, "fail");
  assert.equal(report.checks.find((check) => check.id === "tui-mode")?.status, "warn");
});

test("full check preserves every capability failure", async () => {
  const { options } = fixture({ mode: "full", pathExists: () => Promise.resolve(false) });
  const report = await checkHarness(options);

  assert.equal(report.status, "fail");
  assert.equal(report.requiredCapabilities, "all");
  for (const id of ["tui-mode", "subagents", "resources", "choco-pi-lsp"]) {
    assert.equal(report.checks.find((check) => check.id === id)?.status, "fail");
  }
});

test("choco-pi-lsp readiness requires the checkout's lockstep version", async () => {
  for (const [lspVersion, expected] of [
    ["1.0.0-alpha.1", "pass"],
    ["0.1.0", "fail"],
  ] as const) {
    const manifests = new Map<string, string>([
      [path.join("/fixture", "package.json"), JSON.stringify({ version: "1.0.0-alpha.1" })],
      [
        path.join("/fixture", "packages", "choco-pi-lsp", "package.json"),
        JSON.stringify({ version: lspVersion }),
      ],
    ]);
    const { options } = fixture({ mode: "full" });
    const fallbackRead = options.readText;
    const report = await checkHarness({
      ...options,
      readText: async (target: string) => manifests.get(target) ?? fallbackRead(target),
    });
    const check = report.checks.find((entry) => entry.id === "choco-pi-lsp");
    assert.equal(check?.status, expected, lspVersion);
    if (expected === "fail") {
      assert.equal(check?.detail, "expected checkout version 1.0.0-alpha.1, found 0.1.0");
    }
  }
});

test("subagent readiness accepts only supported fallback roles", async () => {
  for (const [fallbackSubagent, expected] of [
    ["general", "pass"],
    ["other", "fail"],
  ] as const) {
    const { options } = fixture({
      requiredCapabilities: ["subagents"],
      readText: (target) => {
        if (target === projectSettings) {
          return Promise.resolve(JSON.stringify({ packages: [], tuiMode: "inline" }));
        }
        if (target === path.join(root, "subagents.json")) {
          return Promise.resolve(JSON.stringify({ disableDefaultAgents: true, fallbackSubagent }));
        }
        if (target.startsWith(path.join(root, "agents"))) {
          return Promise.resolve("---\nmodel: test/model\nthinking: medium\n---\n");
        }
        return Promise.reject(new Error(`missing fixture: ${target}`));
      },
    });
    const report = await checkHarness(options);

    assert.equal(report.checks.find((check) => check.id === "subagents")?.status, expected);
  }
});

test("subagent readiness overlays chocoPi.subagents from the agent settings on the bundled defaults", async () => {
  const agentDir = await mkdtemp(path.join(tmpdir(), "check-harness-subagents-"));
  try {
    for (const [bundledFallback, configuredFallback, expected] of [
      ["general", "other", "fail"],
      ["other", "general", "pass"],
      ["general", undefined, "pass"],
    ] as const) {
      await writeFile(
        path.join(agentDir, "settings.json"),
        JSON.stringify({
          chocoPi:
            configuredFallback === undefined
              ? {}
              : { subagents: { fallbackSubagent: configuredFallback } },
        }),
      );
      const { options } = fixture({
        agentDir,
        requiredCapabilities: ["subagents"],
        readText: (target) =>
          Promise.resolve().then(() => {
            if (target === projectSettings) {
              return JSON.stringify({ packages: [], tuiMode: "inline" });
            }
            if (target === path.join(root, "subagents.json")) {
              return JSON.stringify({
                disableDefaultAgents: true,
                fallbackSubagent: bundledFallback,
              });
            }
            if (target.startsWith(path.join(root, "agents"))) {
              return "---\nmodel: test/model\nthinking: medium\n---\n";
            }
            throw new Error(`missing fixture: ${target}`);
          }),
      });
      const report = await checkHarness(options);
      assert.equal(
        report.checks.find((check) => check.id === "subagents")?.status,
        expected,
        `${bundledFallback} overlaid with ${String(configuredFallback)}`,
      );
    }
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("subagent readiness requires overridable model and thinking on every role", async () => {
  for (const [role, expected] of [
    ["---\nmodel: test/model\nthinking: medium\n---\n", "pass"],
    ["---\nmodel: test/model\n---\n", "fail"],
    ["---\ndefault_model: test/model\ndefault_thinking: medium\n---\n", "fail"],
    ["---\nmodel: test/model\nthinking: medium\nmodel_locked: true\n---\n", "fail"],
  ] as const) {
    const { options } = fixture({
      requiredCapabilities: ["subagents"],
      readText: (target) => {
        if (target === projectSettings) {
          return Promise.resolve(JSON.stringify({ packages: [], tuiMode: "inline" }));
        }
        if (target === path.join(root, "subagents.json")) {
          return Promise.resolve(
            JSON.stringify({ disableDefaultAgents: true, fallbackSubagent: "general" }),
          );
        }
        if (target.startsWith(path.join(root, "agents"))) return Promise.resolve(role);
        return Promise.reject(new Error(`missing fixture: ${target}`));
      },
    });
    const report = await checkHarness(options);
    const check = report.checks.find((candidate) => candidate.id === "subagents");
    assert.equal(check?.status, expected, role);
    if (expected === "fail") {
      assert.match(check?.detail ?? "", /locked or missing role defaults: general, planner/);
    }
  }
});

for (const missing of ["SYSTEM.md", "scripts/checkout-mutation-lease.ts"]) {
  test(`automatic readiness blocks missing ${missing}`, async () => {
    const { options } = fixture({
      pathExists: (target) => Promise.resolve(target !== path.join(root, missing)),
    });
    const report = await checkHarness(options);
    assert.equal(report.status, "fail");
    assert.equal(report.checks.find((check) => check.id === "core-resources")?.status, "fail");
  });
}

test("optional resources block only when requested", async () => {
  for (const required of [false, true]) {
    const { options } = fixture({
      requiredCapabilities: required ? ["resources"] : [],
      pathExists: (target) =>
        Promise.resolve(target !== path.join(root, "extensions/apex-provider.ts")),
    });
    const report = await checkHarness(options);
    assert.equal(report.status, required ? "fail" : "warn");
    assert.equal(report.checks.find((check) => check.id === "core-resources")?.status, "pass");
    assert.equal(
      report.checks.find((check) => check.id === "resources")?.status,
      required ? "fail" : "warn",
    );
  }
});

test("invalid CLI input is rejected before a check can run", () => {
  assert.throws(() => parseCliArgs(["--automatic", "--require", "shell"]), /unknown capability/);
  assert.throws(() => parseCliArgs(["--execute", "anything"]), /unknown argument/);
  assert.throws(() => parseCliArgs(["--automatic", "--require"]), /needs a capability/);
});

test("direct and symlink CLI entries reject invalid input", async () => {
  const scriptPath = fileURLToPath(
    new URL("../profile/skills/check/scripts/check-harness.ts", import.meta.url),
  );
  const executable = process.execPath;
  const tempRoot = await mkdtemp(path.join(tmpdir(), "choco-pi-check-"));
  const symlinkPath = path.join(tempRoot, "check-entry.ts");

  try {
    await symlink(scriptPath, symlinkPath);
    for (const entry of [scriptPath, symlinkPath]) {
      await assert.rejects(execFileAsync(executable, [entry, "--invalid"]), {
        code: 2,
        stdout: "",
        stderr: "unknown argument: --invalid\n",
      });
    }
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("importing the harness does not run the CLI with absent or unrelated entry paths", async () => {
  const scriptUrl = new URL("../profile/skills/check/scripts/check-harness.ts", import.meta.url)
    .href;
  const executable = process.execPath;
  for (const entry of [
    undefined,
    "/nonexistent/choco-pi-entry.ts",
    fileURLToPath(import.meta.url),
  ]) {
    const source = `process.argv[1] = ${JSON.stringify(entry)}; await import(${JSON.stringify(scriptUrl)});`;
    const result = await execFileAsync(executable, ["--input-type=module", "--eval", source]);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "");
  }
});

test("malformed core settings cannot be downgraded", async () => {
  const { options } = fixture({ readText: () => Promise.resolve("not-json") });
  const report = await checkHarness(options);

  assert.equal(report.status, "fail");
  assert.equal(report.checks.find((check) => check.id === "settings")?.status, "fail");
});

test("checks never read credential files", async () => {
  const { options, reads } = fixture();
  await checkHarness(options);

  assert.equal(
    reads.some((target) => /(?:auth\.json|credential|token|secret)/i.test(target)),
    false,
  );
});

test("built-in policy keeps codemode and tool search disabled and MCP enabled", async () => {
  const noneLoaded: string[] = [];
  const cases = [
    {
      extensions: ["-builtin:codemode", "-builtin:tool-search"],
      loaded: noneLoaded,
      status: "pass",
      detail:
        /project settings disable builtin:codemode and builtin:tool-search and enable built-in MCP/,
    },
    {
      extensions: ["-builtin:codemode"],
      loaded: noneLoaded,
      status: "warn",
      detail: /does not disable builtin:tool-search/,
    },
    {
      extensions: [
        "-builtin:codemode",
        "-builtin:tool-search",
        "+builtin:tool-search",
        "-builtin:mcp",
      ],
      loaded: noneLoaded,
      status: "warn",
      detail:
        /does not disable builtin:tool-search; settings\.extensions must not exclude builtin:mcp/,
    },
    {
      extensions: ["!builtin:codemode"],
      loaded: noneLoaded,
      status: "warn",
      detail: /does not disable builtin:codemode/,
    },
    {
      extensions: ["-builtin:codemode", "+builtin:codemode"],
      loaded: noneLoaded,
      status: "warn",
      detail: /does not disable builtin:codemode/,
    },
    {
      extensions: undefined,
      loaded: noneLoaded,
      status: "warn",
      detail: /does not disable builtin:codemode/,
    },
    {
      extensions: ["-builtin:codemode", "-builtin:tool-search"],
      loaded: ["codemode"],
      status: "warn",
      detail: /active host registered tools or commands from builtin:codemode/,
    },
  ];
  for (const testCase of cases) {
    const { options } = fixture({
      loadedBuiltinExtensions: testCase.loaded,
      readText: (target) => {
        if (target === projectSettings) {
          return Promise.resolve(
            JSON.stringify({
              packages: [],
              tuiMode: "fullscreen",
              extensions: testCase.extensions,
            }),
          );
        }
        return Promise.reject(new Error(`missing fixture: ${target}`));
      },
    });
    const report = await checkHarness(options);
    const check = report.checks.find((entry) => entry.id === "builtin-extensions");
    assert.equal(check?.status, testCase.status, JSON.stringify(testCase.extensions));
    assert.match(check?.detail ?? "", testCase.detail);
    assert.match(check?.detail ?? "", /does not expose extension load warnings/);
  }
});

test("standalone built-in extension check states that no host was observed", async () => {
  const { options } = fixture({
    runtimeIdentity: undefined,
    readText: (target) => {
      if (target === projectSettings) {
        return Promise.resolve(
          JSON.stringify({
            packages: [],
            extensions: ["-builtin:codemode", "-builtin:tool-search"],
          }),
        );
      }
      return Promise.reject(new Error(`missing fixture: ${target}`));
    },
  });
  const report = await checkHarness(options);
  const check = report.checks.find((entry) => entry.id === "builtin-extensions");
  assert.equal(check?.status, "pass");
  assert.match(check?.detail ?? "", /active host not observed/);
});

test("active host must register choco-pi tool_search without custom MCP adapters", async () => {
  for (const tools of [
    { chocoToolSearch: true, adapterTools: [] },
    { chocoToolSearch: false, adapterTools: [] },
    { chocoToolSearch: true, adapterTools: ["mcp", "mcpScript"] },
  ]) {
    const { options } = fixture({
      activeHostTools: tools,
      loadedBuiltinExtensions: [],
      readText: () =>
        Promise.resolve(
          JSON.stringify({
            packages: [],
            extensions: ["-builtin:codemode", "-builtin:tool-search"],
          }),
        ),
    });
    const result = (await checkHarness(options)).checks.find(
      (check) => check.id === "builtin-extensions",
    );
    assert.equal(
      result?.status,
      tools.chocoToolSearch && tools.adapterTools.length === 0 ? "pass" : "warn",
    );
  }
});

test("without project settings, the agent settings supply the profile policy", async (context) => {
  const configRoot = fileURLToPath(new URL("../profile", import.meta.url));
  const agentDir = await mkdtemp(path.join(tmpdir(), "choco-pi-check-agent-"));
  context.after(() => rm(agentDir, { recursive: true, force: true }));
  const settingsPath = path.join(agentDir, "settings.json");
  type AgentSettings = { packages: string[]; extensions: string[]; tuiMode?: string };
  const write = (settings: AgentSettings) =>
    writeFile(settingsPath, JSON.stringify(settings), "utf8");
  const status = async (id: string) =>
    (
      await checkHarness({ mode: "automatic", configRoot, agentDir, nodeVersion: "v24.0.0" })
    ).checks.find((entry) => entry.id === id);

  await write({
    packages: [path.join(configRoot, "..", "packages", "choco-pi-lsp"), "npm:user-package@1.0.0"],
    extensions: [path.join(configRoot, "extensions"), "-builtin:codemode", "-builtin:tool-search"],
    tuiMode: "fullscreen",
  });
  assert.equal((await status("settings"))?.status, "pass");
  assert.match((await status("settings"))?.detail ?? "", /no .*settings\.json/);
  assert.equal((await status("packages"))?.status, "pass");
  assert.equal((await status("builtin-extensions"))?.status, "pass");
  assert.match((await status("builtin-extensions"))?.detail ?? "", /^agent settings disable/);

  await write({ packages: ["npm:user-package@1.0.0"], extensions: ["-builtin:codemode"] });
  assert.equal((await status("packages"))?.status, "fail");
  assert.match((await status("packages"))?.detail ?? "", /lists no packages under/);
});
