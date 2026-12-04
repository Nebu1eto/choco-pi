import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import {
  PI_SDK_MINIMUM,
  PI_SDK_REQUIREMENT,
  checkHarness,
  type HarnessOptions,
} from "../profile/skills/check/scripts/check-harness.ts";

const fixtureRoot = "/fixture";
const configRoot = path.join(fixtureRoot, "profile");
const projectSettingsPath = path.join(fixtureRoot, ".pi", "settings.json");
const roles = ["general", "planner", "implementer", "reviewer", "verifier", "handoff"];

type FixtureEntry = readonly [path: string, content: string | Error];

type Observation = Awaited<ReturnType<typeof observe>>;

type Scenario = { name: string; run: () => Promise<Observation> };

function missingFile(target: string): Error {
  return Object.assign(new Error("ENOENT: no such file " + target), { code: "ENOENT" });
}

function roleFiles(lockedRole: string | undefined): FixtureEntry[] {
  return roles.map((role) => {
    const locked = role === lockedRole ? "model_locked: true\n" : "";
    return [
      path.join(configRoot, "agents", role + ".md"),
      "---\nmodel: test/model\nthinking: low\n" + locked + "---\nbody\n",
    ];
  });
}

function runtime(
  source: "active-host" | "imported-sdk",
  version: string | undefined,
  authoritative = true,
) {
  return {
    source,
    version,
    path: "/runtime/" + source,
    authoritative,
    error: version ? undefined : source + " exploded",
  };
}

function harness(
  entries: readonly FixtureEntry[],
  missingPaths: readonly string[],
  overrides: Partial<HarnessOptions>,
) {
  const files = new Map(entries);
  const reads: string[] = [];
  const probes: string[] = [];
  const options: HarnessOptions = {
    configRoot,
    mode: "automatic",
    nodeVersion: "v24.0.0",
    runtimeIdentity: runtime("active-host", PI_SDK_MINIMUM),
    readImportedRuntime: () => Promise.resolve(runtime("imported-sdk", PI_SDK_MINIMUM)),
    readText: (target) => {
      reads.push(target);
      const value = files.get(target);
      if (value === undefined) return Promise.reject(missingFile(target));
      if (value instanceof Error) return Promise.reject(value);
      return Promise.resolve(value);
    },
    pathExists: (target) => Promise.resolve(!missingPaths.some((entry) => target.endsWith(entry))),
    runCommand: (executable) => {
      probes.push(executable);
      return Promise.resolve({ status: 0, stdout: PI_SDK_MINIMUM + "\n", stderr: "" });
    },
    env: {},
    homeDir: path.join(fixtureRoot, "home"),
    ...overrides,
  };
  return { options, reads, probes };
}

function withoutPins(text: string): string {
  return text
    .replaceAll(PI_SDK_REQUIREMENT, "<requirement>")
    .replaceAll(PI_SDK_MINIMUM, "<minimum>");
}

async function observe(
  entries: readonly FixtureEntry[],
  missingPaths: readonly string[],
  overrides: Partial<HarnessOptions>,
) {
  const { options, reads, probes } = harness(entries, missingPaths, overrides);
  const report = await checkHarness(options);
  return {
    status: report.status,
    mode: report.mode,
    requiredCapabilities: report.requiredCapabilities,
    checks: report.checks.map((check) =>
      withoutPins(check.id + " | " + check.status + " | " + check.detail),
    ),
    reads,
    probes,
  };
}

function lspFiles(rootVersion: string | undefined, lspVersion: string): FixtureEntry[] {
  return [
    [
      path.join(fixtureRoot, "package.json"),
      JSON.stringify(rootVersion === undefined ? {} : { version: rootVersion }),
    ],
    [
      path.join(fixtureRoot, "packages", "choco-pi-lsp", "package.json"),
      JSON.stringify({ version: lspVersion }),
    ],
  ];
}

function packageManifest(name: string, content: string): FixtureEntry {
  return [path.join(fixtureRoot, "packages", name, "package.json"), content];
}

function healthyProjectFiles(): FixtureEntry[] {
  return [
    [
      projectSettingsPath,
      JSON.stringify({
        packages: ["../packages/good", "../packages/array", "../packages/plain", 42],
        tuiMode: "fullscreen",
        extensions: [
          "-builtin:codemode",
          "+builtin:codemode",
          "-builtin:tool-search",
          "!builtin:mcp",
        ],
      }),
    ],
    packageManifest("good", JSON.stringify({ pi: { extensions: ["./index.ts"] } })),
    packageManifest("array", "[]"),
    packageManifest("plain", JSON.stringify({ pi: { extensions: [""] } })),
    [
      path.join(configRoot, "subagents.json"),
      JSON.stringify({ disableDefaultAgents: true, fallbackSubagent: "general" }),
    ],
    ...roleFiles("verifier"),
    ...lspFiles("1.0.0", "1.0.0"),
  ];
}

const scenarios: readonly Scenario[] = [
  {
    name: "automatic defaults with an inline project",
    run: () =>
      observe([[projectSettingsPath, JSON.stringify({ packages: [], tuiMode: "inline" })]], [], {}),
  },
  {
    name: "full legacy check with mixed package, extension, role, and resource findings",
    run: () =>
      observe(
        healthyProjectFiles(),
        ["SYSTEM.md", "prompts/task.md", "tree-sitter-typescript.wasm"],
        {
          mode: "full",
          runCommand: () => Promise.resolve({ status: 0, stdout: "0.1.0\n", stderr: "" }),
          activeHostTools: { chocoToolSearch: false, adapterTools: ["mcp_adapter"] },
          loadedBuiltinExtensions: ["codemode", "unrelated"],
        },
      ),
  },
  {
    name: "full check with clean settings and a healthy host",
    run: () =>
      observe(
        [
          ...healthyProjectFiles(),
          [
            projectSettingsPath,
            JSON.stringify({
              packages: ["../packages/good"],
              tuiMode: "fullscreen",
              extensions: ["-builtin:codemode", "-builtin:tool-search"],
            }),
          ],
          ...roleFiles(undefined),
        ],
        [],
        {
          mode: "full",
          activeHostTools: { chocoToolSearch: true, adapterTools: [] },
          loadedBuiltinExtensions: [],
        },
      ),
  },
  {
    name: "full check with standalone-style paths but no standalone marker",
    run: () =>
      observe(
        [
          [
            path.join("/choco", "agent", "settings.json"),
            JSON.stringify({
              packages: [path.join(fixtureRoot, "packages", "abs"), "../packages/rel", "elsewhere"],
              tuiMode: "fullscreen",
              extensions: "not-an-array",
            }),
          ],
          packageManifest("abs", JSON.stringify({ pi: { skills: ["s"] } })),
          [
            path.join(configRoot, "subagents.json"),
            JSON.stringify({ disableDefaultAgents: false }),
          ],
          ...roleFiles(undefined),
          ...lspFiles(undefined, "1.0.0"),
        ],
        [],
        {
          mode: "full",
          env: { CHOCO_PI_HOME: "/choco", PI_CODING_AGENT_DIR: "/choco/agent" },
          runtimeIdentity: undefined,
          readImportedRuntime: () => Promise.resolve(runtime("imported-sdk", undefined)),
        },
      ),
  },
  {
    name: "standalone agent settings without bundled packages or a launcher",
    run: () =>
      observe(
        [
          [
            path.join("/choco", "agent", "settings.json"),
            JSON.stringify({ packages: ["elsewhere"], tuiMode: "inline" }),
          ],
        ],
        [],
        {
          env: {
            CHOCO_PI_STANDALONE: "1",
            CHOCO_PI_HOME: "/choco",
            PI_CODING_AGENT_DIR: "/choco/agent",
            CHOCO_PI_LAUNCHER: "",
          },
          mode: "full",
        },
      ),
  },
  {
    name: "automatic check with invalid provenance and unreadable settings",
    run: () =>
      observe([[projectSettingsPath, new Error("permission denied")]], ["agents"], {
        nodeVersion: "v22.9.1",
        requiredCapabilities: ["lsp"],
        runtimeIdentity: runtime("active-host", PI_SDK_MINIMUM, false),
        readImportedRuntime: () => Promise.resolve(runtime("imported-sdk", PI_SDK_MINIMUM, false)),
      }),
  },
  {
    name: "automatic check with unsupported versions and malformed documents",
    run: () =>
      observe(
        [
          [projectSettingsPath, "[1]"],
          [path.join(configRoot, "subagents.json"), "[]"],
          ...lspFiles("2.0.0", "1.0.0"),
        ],
        [],
        {
          requiredCapabilities: ["subagents", "tui"],
          runtimeIdentity: runtime("active-host", "0.1.0"),
          readImportedRuntime: () => Promise.resolve(runtime("imported-sdk", "0.2.0")),
        },
      ),
  },
  {
    name: "imported primary with missing settings everywhere",
    run: () =>
      observe([], [], {
        runtimeIdentity: undefined,
        readImportedRuntime: () => Promise.resolve(runtime("active-host", PI_SDK_MINIMUM)),
        mode: "full",
        env: { CHOCO_PI_LAUNCHER: "/opt/choco-pi" },
        runCommand: () => Promise.resolve({ status: 1, stdout: "", stderr: "boom" }),
      }),
  },
];

const expectedObservations = new Map<string, Observation>([
  [
    "automatic defaults with an inline project",
    {
      status: "warn",
      mode: "automatic",
      requiredCapabilities: [],
      checks: [
        "node | pass | v24.0.0; required >=24",
        "active-host | pass | Pi <minimum>; required <requirement>; /runtime/active-host",
        "imported-sdk | pass | Pi <minimum>; required <requirement>; /runtime/imported-sdk",
        "settings | pass | /fixture/.pi/settings.json",
        "tui-mode | warn | expected tuiMode=fullscreen for stable multiplexed-terminal scrolling",
        "packages | pass | all configured local packages have valid Pi manifests",
        "builtin-extensions | warn | settings.extensions does not disable builtin:codemode, builtin:tool-search; Pi does not expose extension load warnings to extensions; check [Extension issues] at startup",
        "subagents | warn | ENOENT: no such file /fixture/profile/subagents.json",
        "core-resources | pass | shared instructions and mutation-ownership resources present",
        "resources | pass | system prompt, agents, workflows, and command aliases present",
        "choco-pi-lsp | warn | ENOENT: no such file /fixture/package.json",
      ],
      reads: [
        "/fixture/.pi/settings.json",
        "/fixture/profile/subagents.json",
        "/fixture/package.json",
      ],
      probes: [],
    },
  ],
  [
    "full legacy check with mixed package, extension, role, and resource findings",
    {
      status: "fail",
      mode: "full",
      requiredCapabilities: "all",
      checks: [
        "node | pass | v24.0.0; required >=24",
        "active-host | pass | Pi <minimum>; required <requirement>; /runtime/active-host",
        "imported-sdk | pass | Pi <minimum>; required <requirement>; /runtime/imported-sdk",
        "launcher | warn | direct PATH resolves Pi 0.1.0; not used for active-host validation",
        "settings | pass | /fixture/.pi/settings.json",
        "tui-mode | pass | fullscreen application-owned scrolling enabled",
        "packages | fail | ../packages/array: package.json must contain an object; ../packages/plain: package.json has no pi entry point; 42: expected ../packages/<name>",
        "builtin-extensions | warn | settings.extensions does not disable builtin:codemode; settings.extensions must not exclude builtin:mcp; active host has not registered choco-pi's tool_search; active host registered custom MCP adapter tools: mcp_adapter; active host registered tools or commands from builtin:codemode; Pi does not expose extension load warnings to extensions; check [Extension issues] at startup",
        "subagents | fail | locked or missing role defaults: verifier",
        "core-resources | fail | missing: SYSTEM.md",
        "resources | fail | missing: SYSTEM.md, prompts/task.md",
        "choco-pi-lsp | fail | tree-sitter-typescript.wasm is missing",
      ],
      reads: [
        "/fixture/.pi/settings.json",
        "/fixture/packages/good/package.json",
        "/fixture/packages/array/package.json",
        "/fixture/packages/plain/package.json",
        "/fixture/profile/subagents.json",
        "/fixture/profile/agents/general.md",
        "/fixture/profile/agents/planner.md",
        "/fixture/profile/agents/implementer.md",
        "/fixture/profile/agents/reviewer.md",
        "/fixture/profile/agents/verifier.md",
        "/fixture/profile/agents/handoff.md",
        "/fixture/package.json",
        "/fixture/packages/choco-pi-lsp/package.json",
      ],
      probes: [],
    },
  ],
  [
    "full check with clean settings and a healthy host",
    {
      status: "pass",
      mode: "full",
      requiredCapabilities: "all",
      checks: [
        "node | pass | v24.0.0; required >=24",
        "active-host | pass | Pi <minimum>; required <requirement>; /runtime/active-host",
        "imported-sdk | pass | Pi <minimum>; required <requirement>; /runtime/imported-sdk",
        "launcher | pass | direct PATH resolves Pi <minimum>; not used for active-host validation",
        "settings | pass | /fixture/.pi/settings.json",
        "tui-mode | pass | fullscreen application-owned scrolling enabled",
        "packages | pass | all configured local packages have valid Pi manifests",
        "builtin-extensions | pass | project settings disable builtin:codemode and builtin:tool-search and enable built-in MCP; active host registers no built-in codemode or tool-search tools or commands; Pi does not expose extension load warnings to extensions; check [Extension issues] at startup",
        "subagents | pass | custom roles fail closed or fall back to general; model and thinking defaults remain spawn-overridable",
        "core-resources | pass | shared instructions and mutation-ownership resources present",
        "resources | pass | system prompt, agents, workflows, and command aliases present",
        "choco-pi-lsp | pass | choco-pi-lsp 1.0.0; semantic tools available",
      ],
      reads: [
        "/fixture/.pi/settings.json",
        "/fixture/packages/good/package.json",
        "/fixture/profile/subagents.json",
        "/fixture/profile/agents/general.md",
        "/fixture/profile/agents/planner.md",
        "/fixture/profile/agents/implementer.md",
        "/fixture/profile/agents/reviewer.md",
        "/fixture/profile/agents/verifier.md",
        "/fixture/profile/agents/handoff.md",
        "/fixture/package.json",
        "/fixture/packages/choco-pi-lsp/package.json",
      ],
      probes: ["pi"],
    },
  ],
  [
    "full check with standalone-style paths but no standalone marker",
    {
      status: "fail",
      mode: "full",
      requiredCapabilities: "all",
      checks: [
        "node | pass | v24.0.0; required >=24",
        "imported-sdk | fail | imported-sdk exploded",
        "launcher | warn | direct PATH resolves Pi <minimum>; not used for imported-sdk validation",
        "settings | pass | /choco/agent/settings.json (no /fixture/.pi/settings.json)",
        "tui-mode | pass | fullscreen application-owned scrolling enabled",
        "packages | fail | ../packages/rel: ENOENT: no such file /fixture/packages/rel/package.json",
        "builtin-extensions | warn | settings.extensions must be an array; settings.extensions does not disable builtin:codemode, builtin:tool-search; Pi does not expose extension load warnings to extensions; check [Extension issues] at startup",
        "subagents | fail | expected disableDefaultAgents=true and fallbackSubagent=none|general",
        "core-resources | pass | shared instructions and mutation-ownership resources present",
        "resources | pass | system prompt, agents, workflows, and command aliases present",
        "choco-pi-lsp | fail | expected checkout version unknown, found 1.0.0",
      ],
      reads: [
        "/fixture/.pi/settings.json",
        "/choco/agent/settings.json",
        "/fixture/packages/abs/package.json",
        "/fixture/packages/rel/package.json",
        "/fixture/profile/subagents.json",
        "/fixture/profile/agents/general.md",
        "/fixture/profile/agents/planner.md",
        "/fixture/profile/agents/implementer.md",
        "/fixture/profile/agents/reviewer.md",
        "/fixture/profile/agents/verifier.md",
        "/fixture/profile/agents/handoff.md",
        "/fixture/package.json",
        "/fixture/packages/choco-pi-lsp/package.json",
      ],
      probes: ["pi"],
    },
  ],
  [
    "standalone agent settings without bundled packages or a launcher",
    {
      status: "fail",
      mode: "full",
      requiredCapabilities: "all",
      checks: [
        "node | pass | v24.0.0; required >=24",
        "active-host | pass | Pi <minimum>; required <requirement>; /runtime/active-host",
        "imported-sdk | pass | Pi <minimum>; required <requirement>; /runtime/imported-sdk",
        "launcher | warn | standalone mode without CHOCO_PI_LAUNCHER; start Pi through the choco-pi launcher; not used for active-host validation",
        "settings | pass | /choco/agent/settings.json (no /fixture/.pi/settings.json)",
        "tui-mode | fail | expected tuiMode=fullscreen for stable multiplexed-terminal scrolling",
        "packages | fail | /choco/agent/settings.json lists no packages under /fixture/packages; run pnpm install:profile",
        "builtin-extensions | warn | settings.extensions does not disable builtin:codemode, builtin:tool-search; Pi does not expose extension load warnings to extensions; check [Extension issues] at startup",
        "subagents | fail | ENOENT: no such file /fixture/profile/subagents.json",
        "core-resources | pass | shared instructions and mutation-ownership resources present",
        "resources | pass | system prompt, agents, workflows, and command aliases present",
        "choco-pi-lsp | fail | ENOENT: no such file /fixture/package.json",
      ],
      reads: [
        "/fixture/.pi/settings.json",
        "/choco/agent/settings.json",
        "/fixture/profile/subagents.json",
        "/fixture/package.json",
      ],
      probes: [],
    },
  ],
  [
    "automatic check with invalid provenance and unreadable settings",
    {
      status: "fail",
      mode: "automatic",
      requiredCapabilities: ["lsp"],
      checks: [
        "node | fail | v22.9.1; required >=24",
        "active-host | fail | invalid primary runtime provenance: received active-host (non-authoritative); expected authoritative active-host evidence",
        "imported-sdk | fail | invalid imported SDK provenance",
        "settings | fail | permission denied",
        "subagents | warn | ENOENT: no such file /fixture/profile/subagents.json",
        "core-resources | pass | shared instructions and mutation-ownership resources present",
        "resources | pass | system prompt, agents, workflows, and command aliases present",
        "choco-pi-lsp | fail | ENOENT: no such file /fixture/package.json",
      ],
      reads: [
        "/fixture/.pi/settings.json",
        "/fixture/profile/subagents.json",
        "/fixture/package.json",
      ],
      probes: [],
    },
  ],
  [
    "automatic check with unsupported versions and malformed documents",
    {
      status: "fail",
      mode: "automatic",
      requiredCapabilities: ["subagents", "tui"],
      checks: [
        "node | pass | v24.0.0; required >=24",
        "active-host | fail | Pi 0.1.0; required <requirement>; /runtime/active-host",
        "imported-sdk | fail | Pi 0.2.0; required <requirement>; /runtime/imported-sdk",
        "settings | fail | settings.json must contain an object",
        "subagents | fail | subagents.json must contain an object",
        "core-resources | pass | shared instructions and mutation-ownership resources present",
        "resources | pass | system prompt, agents, workflows, and command aliases present",
        "choco-pi-lsp | warn | expected checkout version 2.0.0, found 1.0.0",
      ],
      reads: [
        "/fixture/.pi/settings.json",
        "/fixture/profile/subagents.json",
        "/fixture/package.json",
        "/fixture/packages/choco-pi-lsp/package.json",
      ],
      probes: [],
    },
  ],
  [
    "imported primary with missing settings everywhere",
    {
      status: "fail",
      mode: "full",
      requiredCapabilities: "all",
      checks: [
        "node | pass | v24.0.0; required >=24",
        "imported-sdk | fail | invalid primary runtime provenance: received active-host (authoritative); expected authoritative imported-sdk evidence",
        "imported-sdk | fail | invalid imported SDK provenance",
        "launcher | warn | choco-pi launcher /opt/choco-pi: boom; not used for imported-sdk validation",
        "settings | fail | ENOENT: no such file /fixture/home/.pi/agent/settings.json",
        "subagents | fail | ENOENT: no such file /fixture/profile/subagents.json",
        "core-resources | pass | shared instructions and mutation-ownership resources present",
        "resources | pass | system prompt, agents, workflows, and command aliases present",
        "choco-pi-lsp | fail | ENOENT: no such file /fixture/package.json",
      ],
      reads: [
        "/fixture/.pi/settings.json",
        "/fixture/home/.pi/agent/settings.json",
        "/fixture/profile/subagents.json",
        "/fixture/package.json",
      ],
      probes: [],
    },
  ],
]);

for (const scenario of scenarios) {
  test(`harness report: ${scenario.name}`, async () => {
    assert.deepEqual(await scenario.run(), expectedObservations.get(scenario.name));
  });
}
