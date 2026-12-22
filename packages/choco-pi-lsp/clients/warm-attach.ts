import { assignOptionalProperties } from "./optional-properties.ts";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as path from "node:path";
import { type InstanceEntry, readInstanceRegistry } from "./instance-registry.ts";
import { realIsPidAlive, STALE_HEARTBEAT_MS } from "./instance-reaper.ts";
import { logLatency } from "./latency-logger.ts";
import { touchCoverageGap } from "./lsp/diagnostic-binding.ts";
import { loadLspService } from "./lsp-lazy.ts";
import {
  contentHash,
  createWarmIpcLineReader,
  isWarmLspRequest,
  requestWarmCodeActions,
  requestWarmDiagnostics,
  type WarmCodeActionRange,
  type WarmCodeActionsResult,
  type WarmCodeActionsRequest,
  type WarmCodeActionsResponse,
  type WarmDiagnosticsRequest,
  type WarmDiagnosticsResult,
  WARM_CODE_ACTION_LOOKUP_LIMIT,
  WARM_DIAGNOSTICS_SCHEMA_VERSION,
} from "./mcp/ipc.ts";
import { diagnosticsIpcEndpoint, preparePrivateSocketDirectory } from "./mcp/warm-socket-path.ts";
import { normalizeFilePathAsync } from "./path-utils.ts";
import { isProjectExecutionAllowed } from "./project-trust.ts";
import type { LspBoundaryValue } from "./runtime-guards.ts";

interface AttachState {
  cwd?: string;
  projectRoot?: string;
  generation: number;
  incumbentPid?: number;
  local: boolean;
  server?: net.Server;
  servedDiagnosticHashes: Map<string, string>;
}

const state: AttachState = { generation: 0, local: true, servedDiagnosticHashes: new Map() };

function record(
  event: string,
  cwd: string,
  reason?: string,
  pid?: number,
  source?: "per-edit" | "sweep",
): void {
  logLatency({
    type: "phase",
    phase: "lsp_warm_attach",
    filePath: cwd,
    durationMs: 0,
    metadata: { event, reason, incumbentPid: pid, source },
  });
}

export function selectWarmAttachIncumbent(
  entries: readonly InstanceEntry[],
  projectRoot: string,
  now = Date.now(),
  isPidAlive: (pid: number) => boolean = realIsPidAlive,
): InstanceEntry | undefined {
  return entries
    .filter(
      (entry) =>
        entry.pid !== process.pid &&
        entry.projectRoot === projectRoot &&
        isPidAlive(entry.pid) &&
        Number.isFinite(Date.parse(entry.heartbeatAt)) &&
        now - Date.parse(entry.heartbeatAt) <= STALE_HEARTBEAT_MS,
    )
    .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt))[0];
}

type LspTouchResult = Awaited<
  ReturnType<ReturnType<Awaited<ReturnType<typeof loadLspService>>["getLSPService"]>["touchFile"]>
>;

interface WarmServeOutcome {
  result?: unknown;
  error?: string;
}

async function isStaleCodeActionRequest(req: WarmCodeActionsRequest): Promise<boolean> {
  const fileKey = await normalizeFilePathAsync(req.file);
  return (
    req.version !== WARM_DIAGNOSTICS_SCHEMA_VERSION ||
    req.ranges.length > WARM_CODE_ACTION_LOOKUP_LIMIT ||
    Date.now() > req.deadlineAt ||
    state.servedDiagnosticHashes.get(fileKey) !== req.contentHash
  );
}

async function codeActionsForRange(req: WarmCodeActionsRequest, range: WarmCodeActionRange) {
  if (Date.now() > req.deadlineAt) {
    throw new Error("deadline exceeded");
  }
  return (await loadLspService())
    .getLSPService()
    .codeAction(
      req.file,
      range.start.line,
      range.start.character,
      range.end.line,
      range.end.character,
    );
}

async function serveCodeActions(req: WarmCodeActionsRequest): Promise<WarmServeOutcome> {
  if (await isStaleCodeActionRequest(req)) return { error: "stale request" };
  try {
    const actions = await Promise.all(req.ranges.map((range) => codeActionsForRange(req, range)));
    const servedAt = Date.now();
    if (servedAt > req.deadlineAt) return { error: "deadline exceeded" };
    return {
      result: {
        route: "code-actions",
        version: WARM_DIAGNOSTICS_SCHEMA_VERSION,
        contentHash: req.contentHash,
        servedAt,
        actions,
      } satisfies WarmCodeActionsResponse,
    };
  } catch (error) {
    return { error: String(error) };
  }
}

function diagnosticsResult(req: WarmDiagnosticsRequest, touched: LspTouchResult, servedAt: number) {
  const coverageGap = touchCoverageGap(touched);
  return assignOptionalProperties(
    assignOptionalProperties(
      {
        route: "diagnostics",
        version: WARM_DIAGNOSTICS_SCHEMA_VERSION,
        diagnostics: touched?.diags ?? [],
        contentHash: req.contentHash,
        servedAt,
        fresh: servedAt <= req.deadlineAt && touched !== undefined,
        inconclusive: touched?.inconclusive === true,
      },
      touched?.confirmation === "confirmed",
      () => ({ confirmation: "confirmed" as const }),
    ),
    coverageGap.length > 0,
    () => ({
      confirmation: "partial" as const,
      unconfirmedServerIds: [...coverageGap],
    }),
  );
}

async function serveDiagnostics(req: WarmDiagnosticsRequest): Promise<WarmServeOutcome> {
  if (Date.now() > req.deadlineAt || contentHash(req.content) !== req.contentHash) {
    return { error: "stale request" };
  }
  const fileKey = await normalizeFilePathAsync(req.file);
  const touched = await (await loadLspService()).getLSPService().touchFile(req.file, req.content, {
    diagnostics: "document",
    collectDiagnostics: true,
    clientScope: "with-auxiliary",
    maxClientWaitMs: Math.max(1, req.deadlineAt - Date.now()),
    maxDiagnosticsWaitMs: Math.max(1, req.deadlineAt - Date.now()),
    source: "warm-attach-incumbent",
  });
  const servedAt = Date.now();
  if (servedAt <= req.deadlineAt && touched !== undefined && !touched.inconclusive) {
    state.servedDiagnosticHashes.set(fileKey, req.contentHash);
  }
  return { result: diagnosticsResult(req, touched, servedAt) };
}

async function serveRequest(
  req: WarmDiagnosticsRequest | WarmCodeActionsRequest,
): Promise<WarmServeOutcome> {
  if (req.route === "code-actions") return serveCodeActions(req);
  if (req.route !== "diagnostics" || req.version !== WARM_DIAGNOSTICS_SCHEMA_VERSION) {
    return { error: "schema mismatch" };
  }
  return serveDiagnostics(req);
}

function createWarmServer(cwd: string): net.Server {
  const server = net.createServer((socket) => {
    socket.setEncoding("utf8");
    socket.on(
      "data",
      createWarmIpcLineReader((line) => {
        void (async () => {
          try {
            const req: LspBoundaryValue = JSON.parse(line);
            const reply = isWarmLspRequest(req)
              ? await serveRequest(req)
              : { error: "schema mismatch" };
            socket.end(`${JSON.stringify(reply)}\n`);
          } catch (error) {
            socket.end(`${JSON.stringify({ error: String(error) })}\n`);
          }
        })();
      }),
    );
  });
  server.on("error", (error) => {
    record("listener-error", cwd, String(error));
  });
  return server;
}

async function listenForWarmRequests(cwd: string, generation: number): Promise<void> {
  state.server?.close();
  state.server = undefined;
  const endpoint = diagnosticsIpcEndpoint(cwd, process.pid);
  if (endpoint.privateDirectory !== undefined) {
    const trusted = await preparePrivateSocketDirectory(endpoint.privateDirectory);
    if (generation !== state.generation) return;
    if (!trusted) {
      record("listener-error", cwd, "untrusted-socket-directory");
      return;
    }
  }
  if (process.platform !== "win32") {
    await fs.unlink(endpoint.path).catch(() => undefined);
    if (generation !== state.generation) return;
  }
  const server = createWarmServer(cwd);
  server.listen(endpoint.path);
  server.unref();
  state.server = server;
}

export async function configureWarmAttach(cwd: string): Promise<void> {
  state.generation += 1;
  const generation = state.generation;
  const resolvedCwd = path.resolve(cwd);
  state.cwd = resolvedCwd;
  state.projectRoot = undefined;
  state.incumbentPid = undefined;
  state.local = true;
  if (process.env.CHOCO_PI_LSP_WARM_ATTACH !== "1") {
    record("disabled", resolvedCwd, "opt-in-not-enabled");
    return;
  }
  await listenForWarmRequests(resolvedCwd, generation);
  if (generation !== state.generation) return;
  const [registry, projectRoot] = await Promise.all([
    readInstanceRegistry(),
    normalizeFilePathAsync(resolvedCwd),
  ]);
  if (generation !== state.generation) return;
  state.projectRoot = projectRoot;
  const incumbent = selectWarmAttachIncumbent(registry, projectRoot);
  if (!incumbent) {
    record("local", resolvedCwd, "no-live-incumbent");
    return;
  }
  state.incumbentPid = incumbent.pid;
  state.local = false;
  record("attached", resolvedCwd, undefined, incumbent.pid);
}

export async function tryWarmAttachedDiagnostics(
  file: string,
  content: string,
  timeoutMs: number,
  source: "per-edit" | "sweep" = "per-edit",
): Promise<WarmDiagnosticsResult | undefined> {
  if (!isProjectExecutionAllowed()) return undefined;

  if (state.local || !state.cwd || !state.projectRoot || !state.incumbentPid) return undefined;
  const { projectRoot, generation } = state;
  const entries = await readInstanceRegistry();
  if (generation !== state.generation) return undefined;
  const incumbent = selectWarmAttachIncumbent(entries, projectRoot);
  if (incumbent?.pid !== state.incumbentPid) {
    promoteToLocal("incumbent-stale-or-exited");
    return undefined;
  }
  const result = await requestWarmDiagnostics(
    state.cwd,
    state.incumbentPid,
    file,
    content,
    timeoutMs,
  );
  if (!result.available) {
    promoteToLocal(result.reason);
  } else {
    record("diagnostics-served", file, undefined, state.incumbentPid, source);
  }
  return result;
}

export async function tryWarmAttachedCodeActions(
  file: string,
  expectedContentHash: string,
  ranges: WarmCodeActionRange[],
  timeoutMs: number,
): Promise<WarmCodeActionsResult | undefined> {
  if (!isProjectExecutionAllowed()) return undefined;

  if (state.local || !state.cwd || !state.incumbentPid) return undefined;
  const result = await requestWarmCodeActions(
    state.cwd,
    state.incumbentPid,
    file,
    expectedContentHash,
    ranges,
    timeoutMs,
  );
  if (result.available) {
    record("code-actions-served", file, undefined, state.incumbentPid);
  } else {
    record("code-actions-skipped", file, result.reason, state.incumbentPid);
  }
  return result;
}

export function isWarmAttached(): boolean {
  return !state.local && state.incumbentPid !== undefined;
}

function promoteToLocal(reason: string): void {
  if (state.local) return;
  const pid = state.incumbentPid;
  state.local = true;
  state.incumbentPid = undefined;
  record("takeover", state.cwd ?? process.cwd(), reason, pid);
}

export function _resetWarmAttachForTests(): void {
  state.generation += 1;
  state.server?.close();
  state.server = undefined;
  state.cwd = undefined;
  state.incumbentPid = undefined;
  state.local = true;
  state.servedDiagnosticHashes.clear();
}

export function _setWarmAttachForTests(cwd: string, incumbentPid: number): void {
  state.cwd = path.resolve(cwd);
  state.incumbentPid = incumbentPid;
  state.local = false;
}

export const _serveWarmRequestForTests = serveRequest;
