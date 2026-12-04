import { mkdir, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import {
  hasRuntimeType,
  isRecord,
  type RuntimeRecord,
  type RuntimeValue,
} from "../../../parsing.ts";
import { buildAgentBrowserResultCategoryDetails } from "../../../results/categories.ts";
import {
  formatSessionArtifactRetentionSummary,
  mergeSessionArtifactManifest,
} from "../../../results/artifact-manifest.ts";
import type {
  SessionArtifactManifest,
  SessionArtifactManifestEntry,
} from "../../../results/contracts.ts";
import { redactSensitiveText, type CompatibilityWorkaround } from "../../../runtime.ts";
import { buildSessionDetailFields, runSessionCommandData } from "../session-state.ts";

import type { AgentBrowserToolResult } from "../types.ts";

export interface DirectAnchorDownloadResult {
  artifactManifest?: SessionArtifactManifest;
  result: AgentBrowserToolResult;
}

const DIRECT_ANCHOR_DOWNLOAD_MAX_BYTES = 2 * 1024 * 1024;

function getDirectDownloadRequest(
  commandTokens: string[],
): { path: string; selector: string } | undefined {
  if (commandTokens[0] !== "download" || commandTokens.length !== 3) return undefined;
  const selector = commandTokens[1];
  const path = commandTokens[2];
  if (!selector || !path || selector.startsWith("@")) return undefined;
  return { path, selector };
}

function buildAnchorDownloadProbe(selector: string): string {
  return `(async () => {\n  const selector = ${JSON.stringify(selector)};\n  const maxBytes = ${DIRECT_ANCHOR_DOWNLOAD_MAX_BYTES};\n  const isLoopbackHttpUrl = (url) => (url.protocol === "http:" || url.protocol === "https:") && (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "::1" || url.hostname === "[::1]");\n  const element = document.querySelector(selector);\n  const anchor = element?.closest?.("a[href]");\n  const pageUrl = location.href;\n  const page = new URL(pageUrl);\n  if (!anchor) return { status: "no-anchor", pageUrl };\n  const href = anchor.href;\n  const anchorUrl = new URL(href, pageUrl);\n  if (!isLoopbackHttpUrl(page)) return { download: anchor.getAttribute("download") || "", href, pageUrl, status: "not-loopback-page" };\n  if (anchorUrl.origin !== page.origin) return { download: anchor.getAttribute("download") || "", href, pageUrl, status: "not-same-origin" };\n  if (!isLoopbackHttpUrl(anchorUrl)) return { download: anchor.getAttribute("download") || "", href, pageUrl, status: "not-loopback-href" };\n  const response = await fetch(anchorUrl.href, { credentials: "include", redirect: "manual" });\n  if (!response.ok) return { download: anchor.getAttribute("download") || "", href, pageUrl, responseUrl: response.url, status: "fetch-failed", statusCode: response.status };\n  const responseUrl = new URL(response.url);\n  if (!isLoopbackHttpUrl(responseUrl) || responseUrl.origin !== page.origin) return { download: anchor.getAttribute("download") || "", href, pageUrl, responseUrl: response.url, status: "not-loopback-response" };\n  const buffer = await response.arrayBuffer();\n  if (buffer.byteLength > maxBytes) return { download: anchor.getAttribute("download") || "", href, pageUrl, responseUrl: response.url, sizeBytes: buffer.byteLength, status: "too-large" };\n  const bytes = new Uint8Array(buffer);\n  let binary = "";\n  for (let index = 0; index < bytes.length; index += 32768) binary += String.fromCharCode(...bytes.subarray(index, index + 32768));\n  return { bodyBase64: btoa(binary), contentType: response.headers.get("content-type") || "", download: anchor.getAttribute("download") || "", href, pageUrl, responseUrl: response.url, sizeBytes: buffer.byteLength, status: "fetched-anchor" };\n})()`;
}

function isLoopbackHttpUrl(url: URL): boolean {
  return (
    (url.protocol === "http:" || url.protocol === "https:") &&
    (url.hostname === "localhost" ||
      url.hostname === "127.0.0.1" ||
      url.hostname === "::1" ||
      url.hostname === "[::1]")
  );
}

interface DirectAnchorDownloadOptions {
  artifactManifest?: SessionArtifactManifest;
  commandTokens: string[];
  compatibilityWorkaround?: CompatibilityWorkaround;
  cwd: string;
  effectiveArgs: string[];
  managedSessionRestoreDisabled: () => boolean;
  redactedArgs: string[];
  sessionMode: "auto" | "fresh";
  namespace?: string;
  sessionName?: string;
  signal?: AbortSignal;
  usedImplicitSession: boolean;
}

type SessionDownloadOptions = DirectAnchorDownloadOptions & { sessionName: string };

interface DownloadRequest {
  path: string;
  selector: string;
}

interface VerifiedAnchorFetch {
  body: Buffer;
  href: URL;
  probe: RuntimeRecord<RuntimeValue>;
}

interface SavedDownload {
  absolutePath: string;
  mediaType: string | undefined;
  sizeBytes: number;
}

type FetchedAnchorProbe = RuntimeRecord<RuntimeValue> & {
  bodyBase64: string;
  href: string;
  pageUrl: string;
};

type AnchorProbeData = Awaited<ReturnType<typeof runSessionCommandData>>;

function isFetchedAnchorProbe(probe: AnchorProbeData): probe is FetchedAnchorProbe {
  return (
    isRecord(probe) &&
    probe.status === "fetched-anchor" &&
    hasRuntimeType(probe.href, "string") &&
    hasRuntimeType(probe.pageUrl, "string") &&
    hasRuntimeType(probe.bodyBase64, "string")
  );
}

async function runAnchorDownloadProbe(
  options: SessionDownloadOptions,
  request: DownloadRequest,
): Promise<FetchedAnchorProbe | undefined> {
  const probeData = await runSessionCommandData({
    args: ["eval", "--stdin"],
    cwd: options.cwd,
    namespace: options.namespace,
    sessionName: options.sessionName,
    signal: options.signal,
    stdin: buildAnchorDownloadProbe(request.selector),
  });
  const probe = isRecord(probeData) && isRecord(probeData.result) ? probeData.result : probeData;
  return isFetchedAnchorProbe(probe) ? probe : undefined;
}

function isSameOriginLoopbackFetch(pageUrl: URL, href: URL, responseUrl: URL): boolean {
  return (
    isLoopbackHttpUrl(pageUrl) &&
    isLoopbackHttpUrl(href) &&
    isLoopbackHttpUrl(responseUrl) &&
    href.origin === pageUrl.origin &&
    responseUrl.origin === pageUrl.origin
  );
}

function verifyAnchorFetch(probe: FetchedAnchorProbe): VerifiedAnchorFetch | undefined {
  const href = new URL(probe.href);
  const pageUrl = new URL(probe.pageUrl);
  const responseUrl = hasRuntimeType(probe.responseUrl, "string")
    ? new URL(probe.responseUrl)
    : href;
  if (!isSameOriginLoopbackFetch(pageUrl, href, responseUrl)) return undefined;
  const body = Buffer.from(probe.bodyBase64, "base64");
  if (body.byteLength > DIRECT_ANCHOR_DOWNLOAD_MAX_BYTES) return undefined;
  if (hasRuntimeType(probe.sizeBytes, "number") && probe.sizeBytes !== body.byteLength)
    return undefined;
  return { body, href, probe };
}

async function saveDownload(
  options: SessionDownloadOptions,
  request: DownloadRequest,
  fetched: VerifiedAnchorFetch,
): Promise<SavedDownload> {
  const absolutePath = resolve(options.cwd, request.path);
  await mkdir(dirname(absolutePath), { recursive: true });
  await writeFile(absolutePath, fetched.body);
  const fileStat = await stat(absolutePath);
  const { contentType } = fetched.probe;
  return {
    absolutePath,
    mediaType:
      hasRuntimeType(contentType, "string") && contentType.length > 0 ? contentType : undefined,
    sizeBytes: fileStat.size,
  };
}

function recordDownloadManifest(
  options: SessionDownloadOptions,
  request: DownloadRequest,
  saved: SavedDownload,
): SessionArtifactManifest | undefined {
  const manifestEntry: SessionArtifactManifestEntry = {
    absolutePath: saved.absolutePath,
    command: "download",
    createdAtMs: Date.now(),
    cwd: options.cwd,
    exists: true,
    kind: "download",
    mediaType: saved.mediaType,
    path: saved.absolutePath,
    requestedPath: request.path,
    retentionState: "live",
    session: options.sessionName,
    sizeBytes: saved.sizeBytes,
    storageScope: "explicit-path",
  };
  return mergeSessionArtifactManifest({ base: options.artifactManifest, entries: [manifestEntry] });
}

function buildDownloadArtifact(
  options: SessionDownloadOptions,
  request: DownloadRequest,
  saved: SavedDownload,
) {
  return {
    absolutePath: saved.absolutePath,
    artifactType: "download" as const,
    command: "download",
    cwd: options.cwd,
    exists: true,
    kind: "download" as const,
    mediaType: saved.mediaType,
    path: saved.absolutePath,
    requestedPath: request.path,
    session: options.sessionName,
    sizeBytes: saved.sizeBytes,
    status: "saved" as const,
  };
}

function buildDownloadVerification(request: DownloadRequest, saved: SavedDownload) {
  return {
    artifacts: [
      {
        absolutePath: saved.absolutePath,
        exists: true,
        kind: "download" as const,
        mediaType: saved.mediaType,
        path: saved.absolutePath,
        requestedPath: request.path,
        sizeBytes: saved.sizeBytes,
        state: "verified" as const,
        status: "saved" as const,
      },
    ],
    missingCount: 0,
    pendingCount: 0,
    unverifiedCount: 0,
    verified: true,
    verifiedCount: 1,
  };
}

function buildSavedFile(fetched: VerifiedAnchorFetch, saved: SavedDownload) {
  return {
    command: "download" as const,
    kind: "download" as const,
    metadata: {
      download: fetched.probe.download,
      href: redactSensitiveText(fetched.href.href),
      method: "direct-anchor-fetch",
    },
    path: saved.absolutePath,
  };
}

function buildDownloadText(
  request: DownloadRequest,
  fetched: VerifiedAnchorFetch,
  saved: SavedDownload,
) {
  return [
    `Download completed: ${saved.absolutePath}`,
    `Requested path: ${request.path}`,
    `Source: ${redactSensitiveText(fetched.href.href)}`,
    `Size: ${saved.sizeBytes} bytes`,
    "Method: direct anchor fetch before upstream download fallback.",
  ].join("\n");
}

function buildDirectDownloadResult(
  options: SessionDownloadOptions,
  request: DownloadRequest,
  fetched: VerifiedAnchorFetch,
  saved: SavedDownload,
): DirectAnchorDownloadResult {
  const artifactManifest = recordDownloadManifest(options, request, saved);
  const artifactRetentionSummary = artifactManifest
    ? formatSessionArtifactRetentionSummary(artifactManifest)
    : undefined;
  const artifact = buildDownloadArtifact(options, request, saved);
  const savedFile = buildSavedFile(fetched, saved);
  const sourceHref = redactSensitiveText(fetched.href.href);
  return {
    artifactManifest,
    result: {
      content: [{ type: "text", text: buildDownloadText(request, fetched, saved) }],
      details: {
        args: options.redactedArgs,
        artifactManifest,
        artifactRetentionSummary,
        artifacts: [artifact],
        artifactVerification: buildDownloadVerification(request, saved),
        command: "download",
        compatibilityWorkaround: options.compatibilityWorkaround,
        downloadRecovery: {
          href: sourceHref,
          method: "direct-anchor-fetch",
          selector: request.selector,
        },
        effectiveArgs: options.effectiveArgs,
        savedFile,
        savedFilePath: saved.absolutePath,
        sessionMode: options.sessionMode,
        ...buildAgentBrowserResultCategoryDetails({
          artifacts: [artifact],
          args: options.effectiveArgs,
          command: "download",
          savedFile,
          succeeded: true,
        }),
        ...buildSessionDetailFields(
          options.sessionName,
          options.usedImplicitSession,
          options.namespace,
          options.managedSessionRestoreDisabled(),
        ),
        summary: `Download completed: ${saved.absolutePath}`,
      },
      isError: false,
    },
  };
}

async function downloadAnchorDirectly(
  options: SessionDownloadOptions,
  request: DownloadRequest,
): Promise<DirectAnchorDownloadResult | undefined> {
  const probe = await runAnchorDownloadProbe(options, request);
  const fetched = probe ? verifyAnchorFetch(probe) : undefined;
  if (!fetched) return undefined;
  const saved = await saveDownload(options, request, fetched);
  return buildDirectDownloadResult(options, request, fetched, saved);
}

export async function tryDirectAnchorDownload(
  options: DirectAnchorDownloadOptions,
): Promise<DirectAnchorDownloadResult | undefined> {
  const request = getDirectDownloadRequest(options.commandTokens);
  const { sessionName } = options;
  if (!request || !sessionName) return undefined;
  try {
    return await downloadAnchorDirectly({ ...options, sessionName }, request);
  } catch {
    return undefined;
  }
}
