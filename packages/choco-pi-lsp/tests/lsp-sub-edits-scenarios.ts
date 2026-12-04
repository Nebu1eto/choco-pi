import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  applyWorkspaceEdit,
  mergeWorkspaceTextEditsByPriority,
  normalizeWorkspaceEditToUtf16,
  partialAppliedWorkspaceEdit,
  validateWorkspaceEdit,
  type AppliedWorkspaceEdit,
  type LSPTextEdit,
} from "../clients/lsp/edits.ts";

type WorkspaceEditInput = { changes?: Record<string, LSPTextEdit[]>; documentChanges?: object[] };
type UriFor = (relativePath: string) => string;

export interface EditScenario {
  label: string;
  mode?: "apply" | "validate" | "normalize";
  edit: (uri: UriFor) => WorkspaceEditInput;
  documentVersions?: Array<[string, number]>;
  positionEncoding?: "utf-8" | "utf-16" | "utf-32";
  readOnlyDir?: string;
}

export interface EditScenarioOutcome {
  result?: AppliedWorkspaceEdit;
  error?: string;
  partial?: AppliedWorkspaceEdit;
  normalized?: string;
  tree: Array<[string, string]>;
}

function edit(
  startLine: number,
  startChar: number,
  endLine: number,
  endChar: number,
  newText: string,
): LSPTextEdit {
  return {
    range: {
      start: { line: startLine, character: startChar },
      end: { line: endLine, character: endChar },
    },
    newText,
  };
}

interface TextDocumentChange {
  textDocument: { uri: string; version: number | null };
  edits: LSPTextEdit[];
}

function textDoc(uri: string, version: number | null, edits: LSPTextEdit[]): TextDocumentChange {
  return { textDocument: { uri, version }, edits };
}

export const EDIT_SCENARIOS: EditScenario[] = [
  {
    label: "changes-edit",
    edit: (u) => ({ changes: { [u("a.ts")]: [edit(0, 0, 0, 5, "first")] } }),
  },
  {
    label: "multi-edit-imports",
    edit: (u) => ({
      changes: {
        [u("b.ts")]: [edit(0, 7, 0, 8, "z"), edit(1, 6, 1, 7, "w")],
        [u("a.ts")]: [edit(1, 0, 1, 0, "inserted\n")],
      },
    }),
  },
  {
    label: "versioned-current",
    documentVersions: [["a.ts", 3]],
    edit: (u) => ({ documentChanges: [textDoc(u("a.ts"), 3, [edit(0, 0, 0, 1, "L")])] }),
  },
  {
    label: "versioned-stale",
    documentVersions: [["a.ts", 4]],
    edit: (u) => ({ documentChanges: [textDoc(u("a.ts"), 3, [edit(0, 0, 0, 1, "L")])] }),
  },
  {
    label: "versioned-unknown",
    edit: (u) => ({ documentChanges: [textDoc(u("a.ts"), 3, [edit(0, 0, 0, 1, "L")])] }),
  },
  {
    label: "conflicting-versions",
    edit: (u) => ({
      documentChanges: [
        textDoc(u("a.ts"), 1, [edit(0, 0, 0, 1, "L")]),
        textDoc(u("a.ts"), 2, [edit(1, 0, 1, 1, "M")]),
      ],
    }),
  },
  {
    label: "merged-version",
    documentVersions: [["a.ts", 2]],
    edit: (u) => ({
      changes: { [u("a.ts")]: [edit(1, 0, 1, 1, "M")] },
      documentChanges: [textDoc(u("a.ts"), 2, [edit(0, 0, 0, 1, "L")])],
    }),
  },
  {
    label: "overlapping-edits",
    edit: (u) => ({ changes: { [u("a.ts")]: [edit(0, 0, 0, 3, "x"), edit(0, 2, 0, 4, "y")] } }),
  },
  {
    label: "create-then-edit",
    edit: (u) => ({
      documentChanges: [
        { kind: "create", uri: u("new.ts") },
        textDoc(u("new.ts"), null, [edit(0, 0, 0, 0, "hello")]),
      ],
    }),
  },
  {
    label: "create-existing",
    edit: (u) => ({ documentChanges: [{ kind: "create", uri: u("a.ts") }] }),
  },
  {
    label: "create-ignore-existing",
    edit: (u) => ({
      documentChanges: [{ kind: "create", uri: u("a.ts"), options: { ignoreIfExists: true } }],
    }),
  },
  {
    label: "create-overwrite",
    edit: (u) => ({
      documentChanges: [{ kind: "create", uri: u("a.ts"), options: { overwrite: true } }],
    }),
  },
  {
    label: "create-overwrite-directory",
    edit: (u) => ({
      documentChanges: [{ kind: "create", uri: u("dir"), options: { overwrite: true } }],
    }),
  },
  {
    label: "create-nested-missing-parent",
    edit: (u) => ({ documentChanges: [{ kind: "create", uri: u("deep/er/new.ts") }] }),
  },
  {
    label: "create-under-file",
    edit: (u) => ({ documentChanges: [{ kind: "create", uri: u("a.ts/child.ts") }] }),
  },
  {
    label: "rename-then-edit",
    edit: (u) => ({
      documentChanges: [
        textDoc(u("a.ts"), null, [edit(0, 0, 0, 1, "Q")]),
        { kind: "rename", oldUri: u("a.ts"), newUri: u("renamed.ts") },
        textDoc(u("renamed.ts"), null, [edit(1, 0, 1, 1, "R")]),
      ],
    }),
  },
  {
    label: "rename-directory",
    edit: (u) => ({
      changes: { [u("sub/c.ts")]: [edit(0, 0, 0, 1, "C")] },
      documentChanges: [
        { kind: "rename", oldUri: u("sub"), newUri: u("sub2") },
        textDoc(u("sub2/d.ts"), null, [edit(0, 0, 0, 1, "D")]),
      ],
    }),
  },
  {
    label: "rename-onto-existing",
    edit: (u) => ({ documentChanges: [{ kind: "rename", oldUri: u("a.ts"), newUri: u("b.ts") }] }),
  },
  {
    label: "rename-ignore-existing",
    edit: (u) => ({
      documentChanges: [
        { kind: "rename", oldUri: u("a.ts"), newUri: u("b.ts"), options: { ignoreIfExists: true } },
      ],
    }),
  },
  {
    label: "rename-overwrite",
    edit: (u) => ({
      documentChanges: [
        { kind: "rename", oldUri: u("a.ts"), newUri: u("b.ts"), options: { overwrite: true } },
      ],
    }),
  },
  {
    label: "rename-same-path",
    edit: (u) => ({ documentChanges: [{ kind: "rename", oldUri: u("a.ts"), newUri: u("a.ts") }] }),
  },
  {
    label: "rename-missing-source",
    edit: (u) => ({
      documentChanges: [{ kind: "rename", oldUri: u("nope.ts"), newUri: u("x.ts") }],
    }),
  },
  {
    label: "edit-after-rename-away",
    edit: (u) => ({
      documentChanges: [
        { kind: "rename", oldUri: u("a.ts"), newUri: u("moved.ts") },
        textDoc(u("a.ts"), null, [edit(0, 0, 0, 1, "Z")]),
      ],
    }),
  },
  {
    label: "create-in-moved-dir-then-rename",
    edit: (u) => ({
      documentChanges: [
        { kind: "rename", oldUri: u("sub"), newUri: u("sub2") },
        { kind: "create", uri: u("sub/new.ts") },
        { kind: "rename", oldUri: u("sub/new.ts"), newUri: u("other.ts") },
        textDoc(u("other.ts"), null, [edit(0, 0, 0, 0, "fresh")]),
      ],
    }),
  },
  {
    label: "delete-file",
    edit: (u) => ({ documentChanges: [{ kind: "delete", uri: u("a.ts") }] }),
  },
  {
    label: "delete-missing",
    edit: (u) => ({ documentChanges: [{ kind: "delete", uri: u("nope.ts") }] }),
  },
  {
    label: "delete-missing-ignored",
    edit: (u) => ({
      documentChanges: [
        { kind: "delete", uri: u("nope.ts"), options: { ignoreIfNotExists: true } },
      ],
    }),
  },
  {
    label: "delete-dir-flat",
    edit: (u) => ({ documentChanges: [{ kind: "delete", uri: u("dir") }] }),
  },
  {
    label: "delete-dir-recursive",
    edit: (u) => ({
      documentChanges: [{ kind: "delete", uri: u("dir"), options: { recursive: true } }],
    }),
  },
  {
    label: "delete-then-recreate",
    edit: (u) => ({
      documentChanges: [
        { kind: "delete", uri: u("dir"), options: { recursive: true } },
        { kind: "create", uri: u("dir/e.txt") },
        textDoc(u("dir/e.txt"), null, [edit(0, 0, 0, 0, "again")]),
      ],
    }),
  },
  {
    label: "edit-deleted",
    edit: (u) => ({
      documentChanges: [
        { kind: "delete", uri: u("a.ts") },
        textDoc(u("a.ts"), null, [edit(0, 0, 0, 1, "Z")]),
      ],
    }),
  },
  {
    label: "duplicate-resource",
    edit: (u) => ({
      documentChanges: [
        { kind: "create", uri: u("n.ts") },
        { kind: "create", uri: u("n.ts") },
      ],
    }),
  },
  {
    label: "edit-missing-file",
    edit: (u) => ({ changes: { [u("missing.ts")]: [edit(0, 0, 0, 0, "x")] } }),
  },
  {
    label: "outside-workspace",
    edit: () => ({ changes: { "file:///etc/hosts": [edit(0, 0, 0, 0, "x")] } }),
  },
  {
    label: "non-file-uri",
    edit: () => ({ changes: { "https://example.com/a.ts": [edit(0, 0, 0, 0, "x")] } }),
  },
  {
    label: "unsupported-resource",
    edit: (u) => ({ documentChanges: [{ kind: "move", uri: u("a.ts") }] }),
  },
  {
    label: "utf8-encoding",
    positionEncoding: "utf-8",
    edit: (u) => ({ changes: { [u("u.ts")]: [edit(0, 6, 0, 9, "X")] } }),
  },
  {
    label: "utf8-encoding-valid",
    positionEncoding: "utf-8",
    edit: (u) => ({ changes: { [u("u.ts")]: [edit(0, 6, 0, 10, "X"), edit(1, 0, 1, 2, "LI")] } }),
  },
  {
    label: "create-in-read-only-dir",
    readOnlyDir: "ro",
    edit: (u) => ({
      documentChanges: [
        textDoc(u("a.ts"), null, [edit(0, 0, 0, 1, "W")]),
        { kind: "create", uri: u("ro/blocked.ts") },
      ],
    }),
  },
  {
    label: "mid-application-failure",
    readOnlyDir: "ro",
    edit: (u) => ({
      documentChanges: [
        textDoc(u("a.ts"), null, [edit(0, 0, 0, 1, "W")]),
        { kind: "rename", oldUri: u("a.ts"), newUri: u("ro/moved.ts") },
      ],
    }),
  },
  {
    label: "validate-only",
    mode: "validate",
    edit: (u) => ({ documentChanges: [{ kind: "delete", uri: u("a.ts") }] }),
  },
  {
    label: "validate-invalid",
    mode: "validate",
    edit: (u) => ({ documentChanges: [{ kind: "delete", uri: u("nope.ts") }] }),
  },
  {
    label: "normalize-utf8",
    mode: "normalize",
    positionEncoding: "utf-8",
    edit: (u) => ({
      changes: { [u("u.ts")]: [edit(0, 6, 0, 10, "X")] },
      documentChanges: [
        textDoc(u("u.ts"), null, [edit(1, 0, 1, 1, "Y")]),
        { kind: "create", uri: u("z.ts") },
      ],
    }),
  },
  {
    label: "normalize-utf16-passthrough",
    mode: "normalize",
    positionEncoding: "utf-16",
    edit: (u) => ({ changes: { [u("a.ts")]: [edit(0, 0, 0, 1, "N")] } }),
  },
];

const FIXTURE: Array<[string, string]> = [
  ["a.ts", "line1\nline2\n"],
  ["b.ts", "import x from './x'\nconst y = 1\n"],
  ["sub/c.ts", "c\n"],
  ["sub/d.ts", "d\n"],
  ["dir/e.txt", "e\n"],
  ["u.ts", "const \u00e9\u00e9 = 1;\nline\n"],
  ["ro/keep.txt", "k\n"],
];

async function createFixture(): Promise<string> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "lsp-sub-edits-")));
  for (const [relativePath, content] of FIXTURE) {
    await mkdir(path.dirname(path.join(root, relativePath)), { recursive: true });
    await writeFile(path.join(root, relativePath), content);
  }
  return root;
}

async function snapshotTree(root: string, relativeDir = ""): Promise<Array<[string, string]>> {
  const entries = await readdir(path.join(root, relativeDir), { withFileTypes: true });
  const tree: Array<[string, string]> = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const relativePath = path.posix.join(relativeDir, entry.name);
    if (entry.isDirectory()) {
      tree.push([relativePath, "<dir>"]);
      tree.push(...(await snapshotTree(root, relativePath)));
    } else {
      tree.push([relativePath, await readFile(path.join(root, relativePath), "utf8")]);
    }
  }
  return tree;
}

function relativizeResult(result: AppliedWorkspaceEdit, root: string): AppliedWorkspaceEdit {
  const relative = (filePath: string): string => path.relative(root, filePath);
  return {
    ...result,
    files: result.files.map(relative),
    fileDetails: result.fileDetails.map((detail) => ({
      ...detail,
      filePath: relative(detail.filePath),
    })),
  };
}

async function runScenarioEdit(
  scenario: EditScenario,
  root: string,
  outcome: EditScenarioOutcome,
): Promise<void> {
  const uri: UriFor = (relativePath) => pathToFileURL(path.join(root, relativePath)).href;
  const input = scenario.edit(uri);
  if (scenario.mode === "validate") {
    await validateWorkspaceEdit(input, root);
    return;
  }
  if (scenario.mode === "normalize") {
    const normalized = await normalizeWorkspaceEditToUtf16(
      input,
      scenario.positionEncoding ?? "utf-16",
      root,
    );
    outcome.normalized = JSON.stringify(normalized).replaceAll(pathToFileURL(root).href, "<root>");
    return;
  }
  const documentVersions = new Map(
    (scenario.documentVersions ?? []).map(([relativePath, version]): [string, number] => [
      path.join(root, relativePath),
      version,
    ]),
  );
  const result = await applyWorkspaceEdit(input, root, {
    documentVersions,
    positionEncoding: scenario.positionEncoding,
  });
  outcome.result = relativizeResult(result, root);
}

export async function runEditScenario(scenario: EditScenario): Promise<EditScenarioOutcome> {
  const root = await createFixture();
  if (scenario.readOnlyDir) await chmod(path.join(root, scenario.readOnlyDir), 0o555);
  const outcome: EditScenarioOutcome = { tree: [] };
  try {
    await runScenarioEdit(scenario, root, outcome);
  } catch (error) {
    outcome.error = (error instanceof Error ? error.message : String(error)).replaceAll(
      root,
      "<root>",
    );
    const partial = partialAppliedWorkspaceEdit(error);
    if (partial) outcome.partial = relativizeResult(partial, root);
  }
  if (scenario.readOnlyDir) await chmod(path.join(root, scenario.readOnlyDir), 0o755);
  outcome.tree = await snapshotTree(root);
  await rm(root, { recursive: true, force: true });
  return outcome;
}

export function mergeScenarioOutcome(): ReturnType<typeof mergeWorkspaceTextEditsByPriority> {
  const uri = "file:///workspace/a.ts";
  return mergeWorkspaceTextEditsByPriority([
    {
      serverId: "first",
      edit: { changes: { [uri]: [edit(0, 0, 0, 3, "a"), edit(2, 0, 2, 0, "ins")] } },
    },
    { serverId: "empty", edit: null },
    {
      serverId: "second",
      edit: {
        changes: {
          [uri]: [edit(0, 0, 0, 3, "a"), edit(0, 1, 0, 2, "conflict"), edit(5, 0, 5, 1, "b")],
        },
        documentChanges: [
          {
            textDocument: { uri: "file:///workspace/b.ts", version: 1 },
            edits: [edit(0, 0, 0, 0, "z")],
          },
        ],
      },
    },
  ]);
}
