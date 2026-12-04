import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import type { LSPClientInfo } from "../clients/lsp/client.ts";
import type { LspMutationContext } from "../clients/lsp-mutation.ts";
import { renameFile } from "../clients/lsp/service-rename.ts";
import type { LSPServiceInternals } from "../clients/lsp/service-internals.ts";
import type { LSPRenameFileResult } from "../clients/lsp/service-types.ts";
import { normalizeMapKey } from "../clients/path-utils.ts";
import { latencyRecords, type LatencyRecord } from "./lsp-client-fake-server.ts";
import { createFakeClient, createFakeLspCore } from "./lsp-sub-lsp-fakes.ts";

type NotifyPlan = "resolve" | "reject";

interface RenameClientPlan {
  id: string;
  will?: "edit" | "none" | "reject";
  open?: boolean;
  close?: NotifyPlan | "create-destination";
  resync?: NotifyPlan;
  did?: NotifyPlan;
}

interface RenameScenario {
  label: string;
  apply: boolean;
  clients: RenameClientPlan[];
  withMutationContext?: boolean;
}

interface RenameWorkspace {
  cwd: string;
  oldFile: string;
  newFile: string;
  otherFile: string;
  events: string[];
}

interface RenameOutcome {
  result: LSPRenameFileResult | undefined;
  error: string | undefined;
  events: string[];
  disk: { oldExists: boolean; newExists: boolean; other: string };
  published: string[][];
  summaryCount: number | undefined;
  resyncFailures: Array<LatencyRecord["metadata"]>;
}

type WillRenameEdit = Awaited<ReturnType<LSPClientInfo["willRenameFiles"]>>;

function notifyResult(plan: NotifyPlan | undefined, what: string): Promise<void> {
  if (plan === "reject") return Promise.reject(new Error(`${what} refused`));
  return Promise.resolve();
}

function willRenameEdit(
  workspace: RenameWorkspace,
  plan: RenameClientPlan,
): Promise<WillRenameEdit> {
  if (plan.will === "reject") return Promise.reject(new Error("will refused"));
  if (plan.will === "none") return Promise.resolve(null);
  const start = { line: 0, character: 0 };
  return Promise.resolve({
    changes: {
      [pathToFileURL(workspace.otherFile).href]: [
        { range: { start, end: start }, newText: `// ${plan.id}\n` },
      ],
    },
  });
}

async function closeDocument(workspace: RenameWorkspace, plan: RenameClientPlan): Promise<void> {
  workspace.events.push(`${plan.id}:close`);
  if (plan.close === "create-destination") {
    await writeFile(workspace.newFile, "squatter");
    return;
  }
  await notifyResult(plan.close, "close");
}

function renameClient(workspace: RenameWorkspace, plan: RenameClientPlan): LSPClientInfo {
  const base = createFakeClient({ serverId: plan.id, root: workspace.cwd }).entry.client;
  const oldUri = `${pathToFileURL(workspace.oldFile).href}?spelling=${plan.id}`;
  return {
    ...base,
    willRenameFiles: () => {
      workspace.events.push(`${plan.id}:will`);
      return willRenameEdit(workspace, plan);
    },
    isDocumentOpen: () => plan.open === true,
    getDocumentUri: () => (plan.open ? oldUri : undefined),
    closeDocument: () => closeDocument(workspace, plan),
    notify: {
      ...base.notify,
      open: (_filePath, content, languageId, preserve, silent) => {
        workspace.events.push(`${plan.id}:resync ${languageId} ${content} ${preserve} ${silent}`);
        return notifyResult(plan.resync, "resync");
      },
    },
    didRenameFiles: (...args: string[]) => {
      workspace.events.push(
        `${plan.id}:did ${args.map((arg) => normalizePaths(workspace, arg)).join(" ")}`,
      );
      return notifyResult(plan.did, "did");
    },
  };
}

function normalizePaths(workspace: RenameWorkspace, text: string): string {
  return text
    .replaceAll(pathToFileURL(workspace.cwd).href, "<cwd-uri>")
    .replaceAll(workspace.cwd, "<cwd>");
}

function normalizedResult(
  workspace: RenameWorkspace,
  result: LSPRenameFileResult,
): LSPRenameFileResult {
  if (!result.files) return result;
  return { ...result, files: result.files.map((filePath) => normalizePaths(workspace, filePath)) };
}

async function createWorkspace(dir: string, label: string): Promise<RenameWorkspace> {
  const cwd = path.join(dir, label);
  await mkdir(cwd, { recursive: true });
  const workspace = {
    cwd,
    oldFile: path.join(cwd, "old.ts"),
    newFile: path.join(cwd, "new.ts"),
    otherFile: path.join(cwd, "other.ts"),
    events: [],
  };
  await writeFile(workspace.oldFile, "export const value = 1;\n");
  await writeFile(workspace.otherFile, 'import { value } from "./old.ts";\n');
  return workspace;
}

function registerClients(
  core: LSPServiceInternals,
  workspace: RenameWorkspace,
  plans: RenameClientPlan[],
): void {
  for (const plan of plans) {
    core.state.clients.set(
      `${plan.id}:${normalizeMapKey(workspace.cwd)}`,
      renameClient(workspace, plan),
    );
  }
}

async function exists(filePath: string): Promise<boolean> {
  return access(filePath).then(
    () => true,
    () => false,
  );
}

async function diskState(workspace: RenameWorkspace): Promise<RenameOutcome["disk"]> {
  return {
    oldExists: await exists(workspace.oldFile),
    newExists: await exists(workspace.newFile),
    other: await readFile(workspace.otherFile, "utf8"),
  };
}

function mutationContextFor(workspace: RenameWorkspace, published: string[][]): LspMutationContext {
  return {
    cwd: workspace.cwd,
    correlationId: "rename-characterization",
    tool: "lsp_rename_file",
    source: "lsp-edit",
    publishFilesTouched: (paths) => {
      published.push(paths.map((filePath) => normalizePaths(workspace, filePath)));
    },
  };
}

async function resyncFailuresFor(
  workspace: RenameWorkspace,
): Promise<Array<LatencyRecord["metadata"]>> {
  const records = await latencyRecords("lsp_rename_resync_failed");
  return records
    .filter((record) => record.filePath?.includes(workspace.cwd) === true)
    .map((record) => record.metadata);
}

async function attemptRename(
  core: LSPServiceInternals,
  workspace: RenameWorkspace,
  scenario: RenameScenario,
  mutationContext: LspMutationContext | undefined,
): Promise<Pick<RenameOutcome, "result" | "error">> {
  try {
    const result = await renameFile(core, workspace.oldFile, workspace.newFile, {
      cwd: workspace.cwd,
      apply: scenario.apply,
      mutationContext,
    });
    return { result: normalizedResult(workspace, result), error: undefined };
  } catch (err) {
    return {
      result: undefined,
      error: normalizePaths(workspace, err instanceof Error ? err.message : String(err)),
    };
  }
}

async function runRenameScenario(scenario: RenameScenario, dir: string): Promise<RenameOutcome> {
  const workspace = await createWorkspace(dir, scenario.label);
  const { core } = createFakeLspCore();
  registerClients(core, workspace, scenario.clients);
  const published: string[][] = [];
  const mutationContext = scenario.withMutationContext
    ? mutationContextFor(workspace, published)
    : undefined;
  const attempt = await attemptRename(core, workspace, scenario, mutationContext);
  return {
    ...attempt,
    events: workspace.events,
    disk: await diskState(workspace),
    published,
    summaryCount: mutationContext?.summaryCount,
    resyncFailures: await resyncFailuresFor(workspace),
  };
}

const RENAME_SCENARIOS: RenameScenario[] = [
  { label: "preview-no-clients", apply: false, clients: [] },
  { label: "preview-with-edits", apply: false, clients: [{ id: "alpha" }, { id: "beta" }] },
  { label: "will-fails-everywhere", apply: true, clients: [{ id: "alpha", will: "reject" }] },
  {
    label: "will-fails-once",
    apply: true,
    withMutationContext: true,
    clients: [{ id: "alpha", will: "reject" }, { id: "beta" }],
  },
  {
    label: "apply-open-document",
    apply: true,
    withMutationContext: true,
    clients: [
      { id: "alpha", open: true },
      { id: "beta", will: "none" },
    ],
  },
  { label: "apply-without-context", apply: true, clients: [{ id: "alpha" }] },
  {
    label: "did-rename-rejected",
    apply: true,
    withMutationContext: true,
    clients: [{ id: "alpha", did: "reject" }],
  },
  {
    label: "close-fails-resync-ok",
    apply: true,
    withMutationContext: true,
    clients: [
      { id: "alpha", open: true, close: "reject" },
      { id: "beta", open: true },
    ],
  },
  {
    label: "close-and-resync-fail",
    apply: true,
    withMutationContext: true,
    clients: [{ id: "alpha", open: true, close: "reject", resync: "reject" }],
  },
  {
    label: "rename-apply-fails",
    apply: true,
    withMutationContext: true,
    clients: [{ id: "alpha", open: true, close: "create-destination" }],
  },
  {
    label: "rename-apply-fails-without-context",
    apply: true,
    clients: [{ id: "alpha", open: true, close: "create-destination" }],
  },
];

const EXPECTED_OUTCOMES = new Map<string, RenameOutcome>(
  Object.entries({
    "preview-no-clients": {
      result: {
        applied: false,
        serverIds: [],
        willRenameFailures: [],
        didRenameFailures: [],
        droppedConflicts: 0,
        inputEditCount: 0,
        summary: [],
      },
      error: undefined,
      events: [],
      disk: { oldExists: true, newExists: false, other: 'import { value } from "./old.ts";\n' },
      published: [],
      summaryCount: undefined,
      resyncFailures: [],
    },
    "preview-with-edits": {
      result: {
        applied: false,
        serverIds: ["alpha", "beta"],
        willRenameFailures: [],
        didRenameFailures: [],
        droppedConflicts: 0,
        inputEditCount: 2,
        summary: ["Apply 2 edit(s) to other.ts"],
      },
      error: undefined,
      events: ["alpha:will", "beta:will"],
      disk: { oldExists: true, newExists: false, other: 'import { value } from "./old.ts";\n' },
      published: [],
      summaryCount: undefined,
      resyncFailures: [],
    },
    "will-fails-everywhere": {
      result: undefined,
      error: "workspace/willRenameFiles failed for all active LSP servers: alpha: will refused",
      events: ["alpha:will"],
      disk: { oldExists: true, newExists: false, other: 'import { value } from "./old.ts";\n' },
      published: [],
      summaryCount: undefined,
      resyncFailures: [],
    },
    "will-fails-once": {
      result: {
        applied: true,
        serverIds: ["alpha", "beta"],
        willRenameFailures: [{ serverId: "alpha", error: "will refused" }],
        didRenameFailures: [],
        droppedConflicts: 0,
        inputEditCount: 1,
        summary: ["Apply 1 edit(s) to other.ts"],
        descriptions: ["Applied 1 edit(s) to other.ts", "Renamed old.ts → new.ts"],
        files: ["<cwd>/other.ts", "<cwd>/old.ts", "<cwd>/new.ts"],
      },
      error: undefined,
      events: [
        "alpha:will",
        "beta:will",
        "alpha:did <cwd>/old.ts <cwd>/new.ts",
        "beta:did <cwd>/old.ts <cwd>/new.ts",
      ],
      disk: {
        oldExists: false,
        newExists: true,
        other: '// beta\nimport { value } from "./old.ts";\n',
      },
      published: [["<cwd>/other.ts", "<cwd>/old.ts", "<cwd>/new.ts"]],
      summaryCount: 1,
      resyncFailures: [],
    },
    "apply-open-document": {
      result: {
        applied: true,
        serverIds: ["alpha", "beta"],
        willRenameFailures: [],
        didRenameFailures: [],
        droppedConflicts: 0,
        inputEditCount: 1,
        summary: ["Apply 1 edit(s) to other.ts"],
        descriptions: ["Applied 1 edit(s) to other.ts", "Renamed old.ts → new.ts"],
        files: ["<cwd>/other.ts", "<cwd>/old.ts", "<cwd>/new.ts"],
      },
      error: undefined,
      events: [
        "alpha:will",
        "beta:will",
        "alpha:close",
        "alpha:did <cwd>/old.ts <cwd>/new.ts <cwd-uri>/old.ts?spelling=alpha <cwd-uri>/new.ts",
        "beta:did <cwd>/old.ts <cwd>/new.ts",
      ],
      disk: {
        oldExists: false,
        newExists: true,
        other: '// alpha\nimport { value } from "./old.ts";\n',
      },
      published: [["<cwd>/other.ts", "<cwd>/old.ts", "<cwd>/new.ts"]],
      summaryCount: 1,
      resyncFailures: [],
    },
    "apply-without-context": {
      result: {
        applied: true,
        serverIds: ["alpha"],
        willRenameFailures: [],
        didRenameFailures: [],
        droppedConflicts: 0,
        inputEditCount: 1,
        summary: ["Apply 1 edit(s) to other.ts"],
        descriptions: ["Applied 1 edit(s) to other.ts", "Renamed old.ts → new.ts"],
        files: ["<cwd>/other.ts", "<cwd>/old.ts", "<cwd>/new.ts"],
      },
      error: undefined,
      events: ["alpha:will", "alpha:did <cwd>/old.ts <cwd>/new.ts"],
      disk: {
        oldExists: false,
        newExists: true,
        other: '// alpha\nimport { value } from "./old.ts";\n',
      },
      published: [],
      summaryCount: undefined,
      resyncFailures: [],
    },
    "did-rename-rejected": {
      result: {
        applied: true,
        serverIds: ["alpha"],
        willRenameFailures: [],
        didRenameFailures: [{ serverId: "alpha", error: "did refused", disposition: "rejected" }],
        droppedConflicts: 0,
        inputEditCount: 1,
        summary: ["Apply 1 edit(s) to other.ts"],
        descriptions: ["Applied 1 edit(s) to other.ts", "Renamed old.ts → new.ts"],
        files: ["<cwd>/other.ts", "<cwd>/old.ts", "<cwd>/new.ts"],
      },
      error: undefined,
      events: ["alpha:will", "alpha:did <cwd>/old.ts <cwd>/new.ts"],
      disk: {
        oldExists: false,
        newExists: true,
        other: '// alpha\nimport { value } from "./old.ts";\n',
      },
      published: [["<cwd>/other.ts", "<cwd>/old.ts", "<cwd>/new.ts"]],
      summaryCount: 1,
      resyncFailures: [],
    },
    "close-fails-resync-ok": {
      result: undefined,
      error: "workspace/didClose failed; rename aborted: alpha (rejected): close refused",
      events: [
        "alpha:will",
        "beta:will",
        "alpha:close",
        "beta:close",
        "alpha:resync typescript export const value = 1;\n true true",
        "beta:resync typescript export const value = 1;\n true true",
      ],
      disk: {
        oldExists: true,
        newExists: false,
        other: '// alpha\n// beta\nimport { value } from "./old.ts";\n',
      },
      published: [["<cwd>/other.ts"]],
      summaryCount: 1,
      resyncFailures: [],
    },
    "close-and-resync-fail": {
      result: undefined,
      error:
        "workspace/didClose failed; rename aborted: alpha (rejected): close refused (resync also failed: alpha (rejected): resync refused)",
      events: [
        "alpha:will",
        "alpha:close",
        "alpha:resync typescript export const value = 1;\n true true",
      ],
      disk: {
        oldExists: true,
        newExists: false,
        other: '// alpha\nimport { value } from "./old.ts";\n',
      },
      published: [["<cwd>/other.ts"]],
      summaryCount: 1,
      resyncFailures: [
        { failures: [{ serverId: "alpha", disposition: "rejected", error: "resync refused" }] },
      ],
    },
    "rename-apply-fails": {
      result: undefined,
      error: "rename destination already exists: <cwd>/new.ts",
      events: ["alpha:will", "alpha:close"],
      disk: {
        oldExists: true,
        newExists: true,
        other: '// alpha\nimport { value } from "./old.ts";\n',
      },
      published: [["<cwd>/other.ts"]],
      summaryCount: 1,
      resyncFailures: [],
    },
    "rename-apply-fails-without-context": {
      result: undefined,
      error: "rename destination already exists: <cwd>/new.ts",
      events: ["alpha:will", "alpha:close"],
      disk: {
        oldExists: true,
        newExists: true,
        other: '// alpha\nimport { value } from "./old.ts";\n',
      },
      published: [],
      summaryCount: undefined,
      resyncFailures: [],
    },
  }),
);

test("renameFile keeps its notifications, edits, and failure reports per scenario", async (t) => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "lsp-service-rename-")));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  for (const scenario of RENAME_SCENARIOS) {
    await t.test(scenario.label, async () => {
      const outcome = await runRenameScenario(scenario, dir);
      assert.deepEqual(outcome, EXPECTED_OUTCOMES.get(scenario.label));
    });
  }
});
