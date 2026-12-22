import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { filesUnder, shellTool, startReleaseServer, tarGz } from "./installer-release-support.ts";

const scratch = await realpath(await mkdtemp(path.join(tmpdir(), "lsp-installer-lock-")));
const home = path.join(scratch, "lsp-home");
process.env.CHOCO_PI_LSP_HOME = home;
const systemPath = process.env.PATH ?? "";
const fakeBin = path.join(scratch, "fake-bin");
await mkdir(fakeBin, { recursive: true });
await writeFile(path.join(fakeBin, "java"), shellTool("openjdk 25"), { mode: 0o755 });
process.env.PATH = `${fakeBin}${path.delimiter}/usr/bin${path.delimiter}/bin`;

const {
  ensureTool,
  getInstallFailureReason,
  resetProbeCacheStateForTesting,
  resolveArchiveUrl,
  TOOLS,
} = await import("../clients/installer/index.ts");
const { runManagedToolRefresh } = await import("../clients/installer/managed-tool-refresh.ts");
const { resetManagedToolRefreshSession } =
  await import("../clients/installer/managed-tool-refresh-session.ts");
const { readInstalledRelease } = await import("../clients/installer/staged-install.ts");
const {
  _setToolsLockForTests,
  assetQueries,
  lockedInstallFrom,
  parseToolsLock,
  selectAsset,
  sha256Digest,
  TOOLS_LOCK_PATH,
} = await import("../clients/installer/tools-lock.ts");
const { LOCK_TARGETS, updateToolsLock } = await import("../scripts/update-tools-lock.ts");
const { setProjectTrustState } = await import("../clients/project-trust.ts");
setProjectTrustState("trusted");
const releases = await startReleaseServer();

test.after(async () => {
  process.env.PATH = systemPath;
  await releases.close();
  await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
});

test.beforeEach(async () => {
  releases.reset();
  _setToolsLockForTests(undefined);
  resetProbeCacheStateForTesting();
  await rm(home, { recursive: true, force: true, maxRetries: 5 });
});

function toolById(toolId: string) {
  const tool = TOOLS.find((candidate) => candidate.id === toolId);
  assert.ok(tool, toolId);
  return tool;
}

async function installedFiles(): Promise<string[]> {
  return (await filesUnder(home)).filter((file) => /^(bin|tools)\//.test(file));
}

async function assertNothingInstalled(toolId: string): Promise<void> {
  assert.equal(await ensureTool(toolId), undefined);
  assert.deepEqual(await installedFiles(), []);
  assert.match(getInstallFailureReason(toolId) ?? "", new RegExp(`${toolId}.*sha256`, "s"));
}

test("a GitHub asset that differs from the shipped lock is not installed", async () => {
  const spec = toolById("actionlint").github;
  const suffix = spec?.assetMatch(process.platform, process.arch);
  assert.ok(spec && suffix);
  const name = `actionlint_1.7.12_${suffix}`;
  const url = `https://github.com/${spec.repo}/releases/download/v1.7.12/${name}`;
  releases.serve(url, await tarGz(scratch, { actionlint: shellTool("tampered") }));
  releases.serve(
    `https://api.github.com/repos/${spec.repo}/releases/latest`,
    JSON.stringify({ tag_name: "v1.7.12", assets: [{ name, browser_download_url: url }] }),
  );
  await assertNothingInstalled("actionlint");
  assert.deepEqual(releases.requests, [url]);
});

test("an archive that differs from the shipped lock is not installed", async () => {
  const spec = toolById("spotbugs").archive;
  const url = spec && resolveArchiveUrl(spec);
  assert.ok(url);
  releases.serve(
    url,
    await tarGz(scratch, { "spotbugs-4.10.2/bin/spotbugs": shellTool("tampered") }),
  );
  await assertNothingInstalled("spotbugs");
});

test("a Maven jar that differs from the shipped lock is not installed", async () => {
  releases.serve(
    "https://repo1.maven.org/maven2/com/facebook/ktfmt/0.63/ktfmt-0.63-with-dependencies.jar",
    "tampered",
  );
  await assertNothingInstalled("ktfmt");
});

function releaseTools() {
  return TOOLS.filter((tool) => tool.github ?? tool.maven ?? tool.archive);
}

test("the shipped lock covers every asset the selection table can choose", async () => {
  const lock = parseToolsLock(await readFile(TOOLS_LOCK_PATH, "utf8"));
  assert.deepEqual(
    Object.keys(lock.tools).sort(),
    releaseTools()
      .map((tool) => tool.id)
      .sort(),
  );
  for (const tool of releaseTools()) {
    for (const { platform, arch, label } of LOCK_TARGETS) {
      const queries = assetQueries(tool, platform, arch);
      const unpublished = lock.tools[tool.id]?.unpublished?.[label];
      if (unpublished === undefined) {
        const locked = lockedInstallFrom(lock, tool, platform, arch);
        assert.equal(locked && 1 + locked.extras.length, queries?.length, `${tool.id} ${label}`);
        continue;
      }
      assert.throws(
        () => lockedInstallFrom(lock, tool, platform, arch),
        /publishes no asset/,
        `${tool.id} ${label}`,
      );
    }
  }
});

test("hadolint and opengrep select the assets their pinned releases publish", async () => {
  const lock = parseToolsLock(await readFile(TOOLS_LOCK_PATH, "utf8"));
  const selected = (toolId: string) =>
    LOCK_TARGETS.map(({ platform, arch, label }) => [
      label,
      lockedInstallFrom(lock, toolById(toolId), platform, arch)?.main.name,
    ]);
  assert.deepEqual(selected("hadolint"), [
    ["darwin-arm64", "hadolint-macos-arm64"],
    ["darwin-x64", "hadolint-macos-x86_64"],
    ["linux-arm64", "hadolint-linux-arm64"],
    ["linux-x64", "hadolint-linux-x86_64"],
    ["win32-arm64", "hadolint-windows-x86_64.exe"],
    ["win32-x64", "hadolint-windows-x86_64.exe"],
  ]);
  assert.deepEqual(selected("opengrep"), [
    ["darwin-arm64", "opengrep_osx_arm64"],
    ["darwin-x64", "opengrep_osx_x86"],
    ["linux-arm64", "opengrep_linux_aarch64"],
    ["linux-x64", "opengrep_linux_x86"],
    ["win32-arm64", "opengrep_windows_x86.zip"],
    ["win32-x64", "opengrep_windows_x86.zip"],
  ]);
});

test("a tool without a lock entry is refused before any download", async () => {
  _setToolsLockForTests({ schema_version: 1, tools: {} });
  for (const toolId of ["actionlint", "spotbugs", "ktfmt"]) {
    assert.equal(await ensureTool(toolId), undefined);
    assert.match(
      getInstallFailureReason(toolId) ?? "",
      new RegExp(`^${toolId}: .*update-tools-lock\\.ts`),
    );
  }
  assert.deepEqual(releases.requests, []);
  assert.deepEqual(await installedFiles(), []);
});

interface PublishedRelease {
  version: string;
  output: string;
  exitCode?: number;
  tampered?: boolean;
  companions?: readonly string[];
}

async function publish(toolId: string, release: PublishedRelease): Promise<void> {
  const tool = toolById(toolId);
  const script = shellTool(release.output, release.exitCode);
  const body = await tarGz(
    scratch,
    tool.archive
      ? { [`bin/${toolId}`]: script }
      : {
          [toolId]: script,
          ...Object.fromEntries((release.companions ?? []).map((name) => [name, name])),
        },
  );
  const query = assetQueries(tool, process.platform, process.arch)?.[0];
  assert.ok(query);
  const name = tool.archive ? query.match : `${toolId}_${query.match}`;
  const asset = selectAsset(tool, release.version, query, [name]);
  assert.ok(asset);
  releases.serve(asset.url, release.tampered ? Buffer.concat([body, Buffer.from("x")]) : body);
  _setToolsLockForTests({
    schema_version: 1,
    tools: { [toolId]: { version: release.version, assets: { [name]: sha256Digest(body) } } },
  });
}

async function outputOf(command: string | undefined): Promise<string> {
  assert.ok(command);
  return (await promisify(execFile)(command, ["--version"])).stdout.trim();
}

function refreshInNewSession(now = Date.now()) {
  resetManagedToolRefreshSession();
  return runManagedToolRefresh(now);
}

test("a matching asset is installed and its version recorded", async () => {
  await publish("actionlint", { version: "v1", output: "one" });
  assert.equal(await outputOf(await ensureTool("actionlint")), "one");
  assert.deepEqual(await installedFiles(), ["bin/actionlint", "tools/.releases/actionlint.json"]);
  assert.equal((await readInstalledRelease("actionlint"))?.version, "v1");
  assert.deepEqual(await refreshInNewSession(), { skipped: "no-candidates", refreshed: [] });
});

test("the libraries an archive ships beside its binary are installed with it", async () => {
  const spec = toolById("actionlint").github;
  assert.ok(spec);
  spec.archiveCompanions = () => ["libone.dll", "libtwo.dll"];
  try {
    await publish("actionlint", { version: "v1", output: "one", companions: ["libone.dll"] });
    assert.equal(await ensureTool("actionlint"), undefined);
    assert.deepEqual(await installedFiles(), []);
    resetProbeCacheStateForTesting();
    await publish("actionlint", {
      version: "v1",
      output: "one",
      companions: ["libone.dll", "libtwo.dll"],
    });
    assert.equal(await outputOf(await ensureTool("actionlint")), "one");
    assert.deepEqual(await installedFiles(), [
      "bin/actionlint",
      "bin/libone.dll",
      "bin/libtwo.dll",
      "tools/.releases/actionlint.json",
    ]);
  } finally {
    delete spec.archiveCompanions;
  }
});

test("a refresh reinstalls when the lock moves and stops once it matches", async () => {
  await publish("actionlint", { version: "v1", output: "one" });
  const command = await ensureTool("actionlint");
  await publish("actionlint", { version: "v2", output: "two" });
  const { refreshed } = await refreshInNewSession();
  assert.deepEqual(
    refreshed.map(({ toolId, ok, previousVersion, currentVersion }) => [
      toolId,
      ok,
      previousVersion,
      currentVersion,
    ]),
    [["actionlint", true, "v1", "v2"]],
  );
  assert.equal(await outputOf(command), "two");
  assert.equal((await refreshInNewSession()).skipped, "no-candidates");
});

for (const [reason, rejected] of [
  ["tampered", { version: "v2", output: "two", tampered: true }],
  ["not runnable", { version: "v2", output: "two", exitCode: 1 }],
] satisfies Array<[string, PublishedRelease]>) {
  test(`a refresh to a ${reason} release keeps the old binary and waits before retrying`, async () => {
    await publish("actionlint", { version: "v1", output: "one" });
    const command = await ensureTool("actionlint");
    const before = await installedFiles();
    await publish("actionlint", rejected);
    const { refreshed } = await refreshInNewSession();
    assert.deepEqual(
      refreshed.map(({ toolId, ok }) => [toolId, ok]),
      [["actionlint", false]],
    );
    assert.equal(await outputOf(command), "one");
    assert.deepEqual(await installedFiles(), [...before, "tools/.refresh-state.json"].sort());
    assert.equal((await refreshInNewSession()).skipped, "nothing-due");
  });
}

test("a rejected archive refresh keeps the old directory", async () => {
  const toolId = "lua-language-server";
  const { version } = toolById(toolId).archive ?? {};
  assert.ok(version);
  await publish(toolId, { version, output: "one" });
  const directory = await ensureTool(toolId);
  assert.ok(directory);
  const binary = path.join(directory, "bin", toolId);
  await publish(toolId, { version, output: "two", tampered: true });
  assert.equal((await refreshInNewSession()).refreshed[0]?.ok, false);
  assert.equal(await outputOf(binary), "one");
  await publish(toolId, { version, output: "two" });
  const { refreshed } = await refreshInNewSession(Date.now() + 25 * 60 * 60 * 1000);
  assert.equal(refreshed[0]?.ok, true);
  assert.equal(await outputOf(binary), "two");
  assert.deepEqual(await installedFiles(), [
    "tools/.refresh-state.json",
    `tools/.releases/${toolId}.json`,
    `tools/${toolId}/bin/${toolId}`,
  ]);
});

for (const [state, record] of [
  ["no version record", undefined],
  ["an unparsable version record", "{"],
] satisfies Array<[string, string | undefined]>) {
  test(`a managed copy with ${state} is reinstalled once`, async () => {
    await mkdir(path.join(home, "bin"), { recursive: true });
    await writeFile(path.join(home, "bin", "actionlint"), shellTool("legacy"), { mode: 0o755 });
    if (record !== undefined) {
      await mkdir(path.join(home, "tools", ".releases"), { recursive: true });
      await writeFile(path.join(home, "tools", ".releases", "actionlint.json"), record);
    }
    await publish("actionlint", { version: "v1", output: "one" });
    assert.equal((await refreshInNewSession()).refreshed[0]?.ok, true);
    assert.equal((await refreshInNewSession()).skipped, "no-candidates");
    assert.equal(await outputOf(path.join(home, "bin", "actionlint")), "one");
  });
}

test("a refresh leaves PATH tools alone and obeys the install opt-out", async () => {
  const userCopy = path.join(fakeBin, "actionlint");
  await writeFile(userCopy, shellTool("user"), { mode: 0o755 });
  try {
    await publish("actionlint", { version: "v1", output: "one" });
    assert.equal(await ensureTool("actionlint"), "actionlint");
    assert.equal((await refreshInNewSession()).skipped, "no-candidates");
    assert.deepEqual(releases.requests, []);
  } finally {
    await rm(userCopy);
  }
  resetProbeCacheStateForTesting();
  const command = await ensureTool("actionlint");
  await publish("actionlint", { version: "v2", output: "two" });
  process.env.CHOCO_PI_LSP_DISABLE_TOOL_INSTALL = "1";
  try {
    assert.equal((await refreshInNewSession()).skipped, "no-candidates");
  } finally {
    delete process.env.CHOCO_PI_LSP_DISABLE_TOOL_INSTALL;
  }
  assert.equal(await outputOf(command), "one");
});

test("the lock generator keeps locked tags, prefers API digests and rejects replaced assets", async () => {
  const shipped = parseToolsLock(await readFile(TOOLS_LOCK_PATH, "utf8"));
  const tool = toolById("marksman");
  const asset = (name: string, digest: string | null) => ({
    name,
    browser_download_url: `https://github.com/artempyanykh/marksman/releases/download/v9/${name}`,
    digest,
  });
  const digest = sha256Digest(Buffer.from("from the API"));
  const serveRelease = (macos: string): void => {
    releases.serve(
      `https://api.github.com/repos/${tool.github?.repo}/releases/tags/v9`,
      JSON.stringify({
        tag_name: "v9",
        assets: [
          asset("marksman.exe", digest),
          asset("marksman-macos", macos),
          asset("marksman-linux-x64", null),
        ],
      }),
    );
  };
  serveRelease(digest);
  releases.serve(asset("marksman-linux-x64", null).browser_download_url, "hashed after download");
  const reports: string[] = [];
  const update = (tools: typeof shipped.tools) =>
    updateToolsLock(
      { schema_version: 1, tools },
      { latest: false, toolIds: ["marksman"], report: (line) => void reports.push(line) },
    );
  const first = await update({ ...shipped.tools, marksman: { version: "v9", assets: {} } });
  assert.deepEqual(first.tools.marksman, {
    version: "v9",
    assets: {
      "marksman-linux-x64": sha256Digest(Buffer.from("hashed after download")),
      "marksman-macos": digest,
      "marksman.exe": digest,
    },
    unpublished: { "linux-arm64": "marksman-linux-arm64" },
  });
  assert.match(reports.join("\n"), /marksman: v9 has no asset for linux-arm64/);
  assert.equal(JSON.stringify(await update(first.tools)), JSON.stringify(first));
  serveRelease(sha256Digest(Buffer.from("replaced")));
  await assert.rejects(update(first.tools), /^Error: marksman: marksman-macos of v9 changed/);
});
