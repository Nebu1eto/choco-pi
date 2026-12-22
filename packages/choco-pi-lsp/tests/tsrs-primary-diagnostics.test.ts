import assert from "node:assert/strict";
import {
  access,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
  mkdir,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { arr, compile, num, obj, opt, str, union } from "@earendil-works/pi-schema";
import { getLSPService, resetLSPService } from "../clients/lsp/index.ts";
import {
  resolveTsrsPlatformPackageName,
  resolveTypeScriptProtocolLaunch,
} from "../clients/lsp/typescript-launch.ts";
import { setProjectTrustState } from "../clients/project-trust.ts";
import { createLspDiagnosticsTool } from "../tools/lsp-diagnostics.ts";

setProjectTrustState("trusted");

const REPO_TSRS_PACKAGE = path.resolve(import.meta.dirname, "../../../node_modules/tsrs");
const EXE_NAME = process.platform === "win32" ? "tsrs.exe" : "tsrs";
const TYPE_ERROR_SOURCE = 'const x: number = "s";\nexport { x };\n';

const isFileDiagnosticsDetails = compile(
  obj(
    {
      primaryServerId: str(),
      primaryDiagnosticsCount: num(),
      diagnostics: arr(
        obj({ code: opt(union([str(), num()])), source: opt(str()) }, { open: true }),
      ),
    },
    { open: true },
  ),
).check;

async function exists(candidate: string): Promise<boolean> {
  try {
    await access(candidate);
    return true;
  } catch {
    return false;
  }
}

async function installedTsrsBinary(): Promise<string | undefined> {
  if (!(await exists(path.join(REPO_TSRS_PACKAGE, "package.json")))) return undefined;
  const platformPackage = await resolveTsrsPlatformPackageName();
  let dir = path.join(await realpath(REPO_TSRS_PACKAGE), "lib");
  while (path.dirname(dir) !== dir) {
    const binary = path.join(dir, "node_modules", platformPackage, EXE_NAME);
    if (path.basename(dir) !== "node_modules" && (await exists(binary))) return binary;
    dir = path.dirname(dir);
  }
  return undefined;
}

const tsrsBinary = await installedTsrsBinary();

test(
  "lsp_diagnostics reports a tsrs type error as a primary diagnostic",
  {
    skip: tsrsBinary === undefined && `tsrs binary is not installed at ${REPO_TSRS_PACKAGE}`,
    timeout: 60_000,
  },
  async (t) => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "choco-pi-tsrs-diag-")));
    t.after(async () => {
      await getLSPService().shutdown();
      resetLSPService();
      await rm(root, { recursive: true, force: true });
    });
    await mkdir(path.join(root, "node_modules"));
    await symlink(REPO_TSRS_PACKAGE, path.join(root, "node_modules", "tsrs"), "dir");
    await writeFile(path.join(root, "tsconfig.json"), '{"compilerOptions":{"strict":true}}');
    const file = path.join(root, "bad.ts");
    await writeFile(file, TYPE_ERROR_SOURCE);

    const launch = await resolveTypeScriptProtocolLaunch(root, process.env);
    assert.equal(launch?.backend, "tsrs");

    const result = await createLspDiagnosticsTool().execute(
      "tsrs-primary",
      { path: file, server_scope: "primary" },
      undefined,
      undefined,
      { cwd: root },
    );
    const text = result.content.map((part) => part.text).join("\n");
    const details: unknown = result.details;
    assert.ok(isFileDiagnosticsDetails(details), text);
    assert.equal(details.primaryServerId, "typescript", text);
    assert.ok(
      details.diagnostics.some((diagnostic) => String(diagnostic.code) === "2322"),
      text,
    );
    assert.equal(details.primaryDiagnosticsCount, 1, text);
    assert.doesNotMatch(text, /confirmed clean/, text);
    assert.equal(await readFile(file, "utf8"), TYPE_ERROR_SOURCE);
  },
);
