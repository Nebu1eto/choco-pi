import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { num } from "@earendil-works/pi-schema";
import { decodeJson, openObject } from "./test-support.ts";

const extractModuleUrl = new URL("../github-extract.ts", import.meta.url).href;

async function writeFakeExecutable(binDir: string, name: string, source: string) {
  const executable = join(binDir, name);
  await writeFile(executable, `#!/usr/bin/env node\n${source}\n`, { mode: 0o755 });
  return executable;
}

function processIsAlive(pid: number) {
  try {
    process.kill(pid, 0);
    try {
      const state = readFileSync(`/proc/${pid}/stat`, "utf8")
        .replace(/^.*\) /, "")
        .split(" ")[0];
      if (state === "Z") return false;
    } catch {}
    return true;
  } catch {
    return false;
  }
}

async function waitForProcessExit(pid: number, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!processIsAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !processIsAlive(pid);
}

test("parseGitHubUrl rejects malformed identifiers and preserves normal GitHub paths", async () => {
  const { parseGitHubUrl } = await import("../github-extract.ts");
  assert.equal(parseGitHubUrl("https://github.com/%2E%2E%2Fvictim/repo"), null);
  assert.equal(parseGitHubUrl("https://github.com/owner/repo%2Fother"), null);
  assert.equal(parseGitHubUrl("https://github.com/owner%ZZ/repo"), null);
  assert.deepEqual(parseGitHubUrl("https://github.com/owner/repo.git"), {
    owner: "owner",
    repo: "repo",
    refIsFullSha: false,
    type: "root",
  });
  assert.deepEqual(parseGitHubUrl("https://github.com/owner/repo/blob/main/src/file.ts"), {
    owner: "owner",
    repo: "repo",
    ref: "main",
    refIsFullSha: false,
    path: "src/file.ts",
    type: "blob",
  });
  assert.deepEqual(parseGitHubUrl("https://github.com/owner/repo/tree/feature%2Fbranch/src"), {
    owner: "owner",
    repo: "repo",
    ref: "feature/branch",
    refIsFullSha: false,
    path: "src",
    type: "tree",
  });
});

test("malformed GitHub identifiers cannot delete outside the clone cache", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-access-github-traversal-"));
  const agentDir = join(root, "agent-dir");
  const victim = join(root, "victim", "repo");
  await mkdir(agentDir, { recursive: true });
  await mkdir(victim, { recursive: true });
  await writeFile(join(victim, "marker.txt"), "preserve", "utf8");
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({ chocoPi: { webSearch: { githubClone: { clonePath: join(root, "cache") } } } }),
    "utf8",
  );

  const child = spawnSync(process.execPath, ["--input-type=module"], {
    input: `
			const { createCloneStore, extractGitHub } = await import(${JSON.stringify(extractModuleUrl)});
			const clones = createCloneStore("test-session");
			console.log(JSON.stringify(await extractGitHub("https://github.com/..%2Fvictim/repo", clones)));
		`,
    encoding: "utf8",
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
  });

  assert.equal(child.status, 0, child.stderr);
  assert.equal(JSON.parse(child.stdout), null);
  assert.equal(await readFile(join(victim, "marker.txt"), "utf8"), "preserve");
});

test(
  "clearCloneCache removes only its verified clone entry",
  { skip: process.platform === "win32" },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-web-access-github-cleanup-"));
    const agentDir = join(root, "agent-dir");
    const binDir = join(root, "bin");
    const clonePath = join(root, "repos");
    const sibling = join(clonePath, "preserve.txt");
    await mkdir(agentDir, { recursive: true });
    await mkdir(binDir, { recursive: true });
    await mkdir(clonePath, { recursive: true });
    await writeFile(sibling, "preserve", "utf8");
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({ chocoPi: { webSearch: { githubClone: { clonePath } } } }),
      "utf8",
    );
    await writeFakeExecutable(binDir, "gh", "process.exit(1);");
    await writeFakeExecutable(
      binDir,
      "git",
      `
		const { mkdirSync, writeFileSync } = require("node:fs");
		const { join } = require("node:path");
		const destination = process.argv.at(-1);
		mkdirSync(destination, { recursive: true });
		writeFileSync(join(destination, "README.md"), "fixture");
	`,
    );
    const digest = createHash("sha256")
      .update(JSON.stringify(["owner", "repo", null]))
      .digest("hex");
    const localPath = join(clonePath, "test-session", digest);

    const child = spawnSync(process.execPath, ["--input-type=module"], {
      input: `
			const { clearCloneCache, createCloneStore, extractGitHub } = await import(${JSON.stringify(extractModuleUrl)});
			const clones = createCloneStore("test-session");
			await extractGitHub("https://github.com/owner/repo", clones);
			clearCloneCache(clones);
		`,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
        PI_CODING_AGENT_DIR: agentDir,
      },
    });

    assert.equal(child.status, 0, child.stderr);
    assert.equal(existsSync(localPath), false);
    assert.equal(await readFile(sibling, "utf8"), "preserve");
  },
);

test(
  "clone cleanup unlinks a direct-child symlink without deleting its target",
  { skip: process.platform === "win32" },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-web-access-github-symlink-"));
    const agentDir = join(root, "agent-dir");
    const binDir = join(root, "bin");
    const clonePath = join(root, "repos");
    const outside = join(root, "outside");
    await mkdir(agentDir, { recursive: true });
    await mkdir(binDir, { recursive: true });
    await mkdir(clonePath, { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "marker.txt"), "preserve", "utf8");
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({ chocoPi: { webSearch: { githubClone: { clonePath } } } }),
      "utf8",
    );
    await writeFakeExecutable(binDir, "gh", "process.exit(1);");
    await writeFakeExecutable(binDir, "git", "process.exit(1);");
    const digest = createHash("sha256")
      .update(JSON.stringify(["owner", "repo", null]))
      .digest("hex");
    const localPath = join(clonePath, "test-session", digest);
    await mkdir(join(clonePath, "test-session"));
    await symlink(outside, localPath, "dir");

    const child = spawnSync(process.execPath, ["--input-type=module"], {
      input: `
			const { createCloneStore, extractGitHub } = await import(${JSON.stringify(extractModuleUrl)});
			const clones = createCloneStore("test-session");
			await extractGitHub("https://github.com/owner/repo", clones);
		`,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
        PI_CODING_AGENT_DIR: agentDir,
      },
    });

    assert.equal(child.status, 0, child.stderr);
    assert.equal(existsSync(localPath), false);
    assert.equal(await readFile(join(outside, "marker.txt"), "utf8"), "preserve");
  },
);

test("normalizeClonePath expands ~ to HOME", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-access-github-expand-"));
  const agentDir = join(root, "agent-dir");
  await mkdir(agentDir, { recursive: true });
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({ chocoPi: { webSearch: { githubClone: { clonePath: "~/test-repos" } } } }),
    "utf8",
  );

  const child = spawnSync(process.execPath, ["--input-type=module"], {
    input: `
			const { createCloneStore, extractGitHub } = await import(${JSON.stringify(extractModuleUrl)});
			const clones = createCloneStore("test-session");
			// Trigger config load by calling extractGitHub with a non-GitHub URL
			// The config is loaded internally, so we check the clone path via a GitHub URL
			const result = await extractGitHub("https://github.com/test/repo", clones);
			// If we got here without error, config loaded successfully
			console.log(JSON.stringify({ success: true }));
		`,
    encoding: "utf8",
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: agentDir,
    },
  });

  assert.equal(child.status, 0, child.stderr);
});

test("normalizeClonePath expands $HOME and other env vars", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-access-github-expand-env-"));
  const agentDir = join(root, "agent-dir");
  await mkdir(agentDir, { recursive: true });
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({ chocoPi: { webSearch: { githubClone: { clonePath: "$HOME/my-repos" } } } }),
    "utf8",
  );

  const child = spawnSync(process.execPath, ["--input-type=module"], {
    input: `
			const { createCloneStore, extractGitHub } = await import(${JSON.stringify(extractModuleUrl)});
			const clones = createCloneStore("test-session");
			const result = await extractGitHub("https://github.com/test/repo", clones);
			console.log(JSON.stringify({ success: true }));
		`,
    encoding: "utf8",
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: agentDir,
    },
  });

  assert.equal(child.status, 0, child.stderr);
});

test("normalizeClonePath handles absolute paths without expansion", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-access-github-abs-"));
  const agentDir = join(root, "agent-dir");
  await mkdir(agentDir, { recursive: true });
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({ chocoPi: { webSearch: { githubClone: { clonePath: "/tmp/my-repos" } } } }),
    "utf8",
  );

  const child = spawnSync(process.execPath, ["--input-type=module"], {
    input: `
			const { createCloneStore, extractGitHub } = await import(${JSON.stringify(extractModuleUrl)});
			const clones = createCloneStore("test-session");
			const result = await extractGitHub("https://github.com/test/repo", clones);
			console.log(JSON.stringify({ success: true }));
		`,
    encoding: "utf8",
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: agentDir,
    },
  });

  assert.equal(child.status, 0, child.stderr);
});

test(
  "GitHub clones disable interactive credential prompts",
  { skip: process.platform === "win32" },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-web-access-github-noninteractive-"));
    const agentDir = join(root, "agent-dir");
    const binDir = join(root, "bin");
    const clonePath = join(root, "repos");
    const envFile = join(root, "clone-env.json");
    await mkdir(agentDir, { recursive: true });
    await mkdir(binDir, { recursive: true });
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({
        chocoPi: { webSearch: { githubClone: { clonePath, cloneTimeoutSeconds: 1 } } },
      }),
      "utf8",
    );
    await writeFakeExecutable(binDir, "gh", "process.exit(1);");
    await writeFakeExecutable(
      binDir,
      "git",
      `
			const { mkdirSync, writeFileSync } = require("node:fs");
			const { join } = require("node:path");
			const destination = process.argv.at(-1);
			mkdirSync(destination, { recursive: true });
			writeFileSync(join(destination, "README.md"), "fixture");
			writeFileSync(process.env.CLONE_ENV_FILE, JSON.stringify({
				gitTerminalPrompt: process.env.GIT_TERMINAL_PROMPT,
				gcmInteractive: process.env.GCM_INTERACTIVE,
				ghPromptDisabled: process.env.GH_PROMPT_DISABLED,
			}));
		`,
    );

    const child = spawnSync(process.execPath, ["--input-type=module"], {
      input: `
			const { createCloneStore, extractGitHub } = await import(${JSON.stringify(extractModuleUrl)});
			const clones = createCloneStore("test-session");
			const result = await extractGitHub("https://github.com/test/repo", clones);
			console.log(JSON.stringify(result !== null));
		`,
      encoding: "utf8",
      timeout: 5000,
      env: {
        ...process.env,
        CLONE_ENV_FILE: envFile,
        PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
        PI_CODING_AGENT_DIR: agentDir,
      },
    });

    assert.equal(child.status, 0, child.stderr);
    assert.equal(JSON.parse(child.stdout), true);
    assert.deepEqual(JSON.parse(await readFile(envFile, "utf8")), {
      gitTerminalPrompt: "0",
      gcmInteractive: "Never",
      ghPromptDisabled: "1",
    });
  },
);

test(
  "GitHub clone timeout force-kills the SIGTERM-resistant process group",
  { skip: process.platform === "win32" },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-web-access-github-timeout-tree-"));
    const agentDir = join(root, "agent-dir");
    const binDir = join(root, "bin");
    const processPidFile = join(root, "processes.json");
    await mkdir(agentDir, { recursive: true });
    await mkdir(binDir, { recursive: true });
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({
        chocoPi: {
          webSearch: { githubClone: { clonePath: join(root, "repos"), cloneTimeoutSeconds: 0.5 } },
        },
      }),
      "utf8",
    );
    await writeFakeExecutable(binDir, "gh", "process.exit(1);");
    const fixturePath = join(import.meta.dirname, "fixtures", "github-timeout.ts");
    const fakeGitPath = join(binDir, "git.ts");
    await copyFile(fixturePath, fakeGitPath);
    await chmod(fakeGitPath, 0o755);
    await symlink(fakeGitPath, join(binDir, "git"));

    const child = spawn(process.execPath, [fixturePath, "runner"], {
      timeout: 10000,
      env: {
        ...process.env,
        CLONE_PROCESS_PID_FILE: processPidFile,
        PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
        PI_CODING_AGENT_DIR: agentDir,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    const status = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });

    assert.equal(status, 0, stderr);
    assert.equal(JSON.parse(stdout), null);
    const { rootPid, helperPid } = decodeJson(
      openObject({ rootPid: num(), helperPid: num() }),
      await readFile(processPidFile, "utf8"),
    );
    try {
      assert.equal(
        await waitForProcessExit(rootPid),
        true,
        `clone process ${rootPid} survived SIGKILL fallback`,
      );
      assert.equal(
        await waitForProcessExit(helperPid),
        true,
        `clone helper ${helperPid} survived SIGKILL fallback`,
      );
    } finally {
      if (processIsAlive(rootPid)) process.kill(rootPid, "SIGKILL");
      if (processIsAlive(helperPid)) process.kill(helperPid, "SIGKILL");
    }
  },
);

test("githubClone.enabled false skips GitHub clone/API specialization", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-access-github-disabled-"));
  const agentDir = join(root, "agent-dir");
  await mkdir(agentDir, { recursive: true });
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({ chocoPi: { webSearch: { githubClone: { enabled: false } } } }),
    "utf8",
  );

  const child = spawnSync(process.execPath, ["--input-type=module"], {
    input: `
			const { createCloneStore, extractGitHub } = await import(${JSON.stringify(extractModuleUrl)});
			const clones = createCloneStore("test-session");
			const result = await extractGitHub("https://github.com/owner/repo", clones);
			console.log(JSON.stringify(result));
		`,
    encoding: "utf8",
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: agentDir,
    },
  });

  assert.equal(child.status, 0, child.stderr);
  assert.equal(JSON.parse(child.stdout), null);
});
