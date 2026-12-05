import { arr, compile, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import { finite, isString, type LspDictionaryValue } from "./runtime-guards.ts";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type ResolvedOpengrepConfig, resolveOpengrepConfigAsync } from "./opengrep-config.ts";
import { buildOpengrepScanArgs } from "./opengrep-runtime.ts";
import { pathExists } from "./path-exists.ts";
import { getScratchTreeDirNames } from "./scratch-tree-policy.ts";
import { safeSpawnAsync } from "./safe-spawn.ts";
import { SecurityScanClient } from "./security-scan-client.ts";

export interface OpengrepPosition {
  line: number;
  col: number;
}

export interface OpengrepFinding {
  checkId: string;
  path: string;
  startLine: number;
  startCol: number;
  endLine: number;
  endCol: number;
  message: string;
  severity: string;
  cwe?: string[];
}

export interface OpengrepResult {
  success: boolean;
  findings: OpengrepFinding[];
  scannedAt: string;
  summary?: string;
}

const EMPTY_RESULT: Omit<OpengrepResult, "scannedAt"> = {
  success: false,
  findings: [],
};

const SCAN_TIMEOUT_MS = 180_000;

const isOpengrepReportEnvelope = compile(obj({ results: arr(unknown()) }, { open: true })).check;

const isOpengrepResultEntry = compile(
  obj(
    {
      check_id: str({ minLength: 1 }),
      path: str({ minLength: 1 }),
      start: obj({ line: finite() }, { open: true }),
      end: opt(unknown()),
      extra: opt(unknown()),
    },
    { open: true },
  ),
).check;

const hasFiniteLine = compile(obj({ line: finite() }, { open: true })).check;
const hasFiniteColumn = compile(obj({ col: finite() }, { open: true })).check;
const hasMessage = compile(obj({ message: str() }, { open: true })).check;
const hasSeverity = compile(obj({ severity: str() }, { open: true })).check;
const hasCweList = compile(
  obj({ metadata: obj({ cwe: arr(unknown()) }, { open: true }) }, { open: true }),
).check;

export class OpengrepClient extends SecurityScanClient<OpengrepResult> {
  constructor(verbose = false) {
    super("opengrep", verbose);
  }

  static resolveConfig(cwd: string): Promise<ResolvedOpengrepConfig> {
    return resolveOpengrepConfigAsync(cwd, { enabled: true });
  }

  protected doEnsureAvailable(): Promise<boolean> {
    return this.ensureViaInstaller(["--version"]);
  }

  async scan(cwd: string): Promise<OpengrepResult> {
    const targetDir = path.resolve(cwd);
    const scannedAt = new Date().toISOString();

    if (!(await this.ensureAvailable())) {
      return {
        ...EMPTY_RESULT,
        scannedAt,
        summary: "opengrep not installed",
      };
    }

    return this.dedupeScan(targetDir, () => this.runScan(targetDir));
  }

  private async runScan(cwd: string): Promise<OpengrepResult> {
    const scannedAt = new Date().toISOString();
    const bin = this.binaryPath ?? "opengrep";
    const resolved = await OpengrepClient.resolveConfig(cwd);
    const outDir = await mkdtemp(path.join(os.tmpdir(), "choco-pi-lsp-opengrep-"));
    const reportPath = path.join(outDir, "opengrep-report.json");
    try {
      const result = await safeSpawnAsync(
        bin,
        buildOpengrepScanArgs({
          configArg: resolved.configArg ?? "auto",
          reportPath,
          cwd,
          excludeNames: getScratchTreeDirNames(),
        }),
        { cwd, timeout: SCAN_TIMEOUT_MS },
      );

      if (result.error) {
        this.log(`Scan error: ${result.error.message}`);
        return {
          ...EMPTY_RESULT,
          scannedAt,
          summary: result.error.message.slice(0, 200),
        };
      }

      if (!(await pathExists(reportPath))) {
        return {
          ...EMPTY_RESULT,
          scannedAt,
          summary: (result.stderr ?? "").trim().split("\n")[0] || "no report produced",
        };
      }

      const findings = parseOpengrepReport(await readFile(reportPath, "utf-8"));
      return {
        success: true,
        findings,
        scannedAt,
      };
    } catch (err) {
      return {
        ...EMPTY_RESULT,
        scannedAt,
        summary: err instanceof Error ? err.message.slice(0, 200) : String(err),
      };
    } finally {
      try {
        await rm(outDir, { recursive: true, force: true });
      } catch {}
    }
  }
}

export function parseOpengrepReport(raw: string): OpengrepFinding[] {
  if (!raw.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }

  if (!isOpengrepReportEnvelope(parsed)) return [];
  return parsed.results.flatMap(parseOpengrepResult);
}

function parseOpengrepResult(entry: LspDictionaryValue): OpengrepFinding[] {
  if (!isOpengrepResultEntry(entry)) return [];
  const { start, end, extra } = entry;
  const startLine = start.line;
  return [
    {
      checkId: entry.check_id,
      path: entry.path,
      startLine,
      startCol: hasFiniteColumn(start) ? start.col : 1,
      endLine: hasFiniteLine(end) ? end.line : startLine,
      endCol: hasFiniteColumn(end) ? end.col : 1,
      message: hasMessage(extra) ? extra.message : "opengrep finding",
      severity: hasSeverity(extra) ? extra.severity : "WARNING",
      cwe: hasCweList(extra) ? extra.metadata.cwe.filter((cwe) => isString(cwe)) : undefined,
    },
  ];
}
